pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 代码块卡（P2 tree-sitter 主路线，方案 §3.2）：语言标签 + 复制 + 换行切换 +
// 行号 gutter + 分段彩色 RichText 正文。TsHighlighter 整块一次 parse，按 120 行/段
// 堆叠 delegate（Column+Repeater），消 >120 行单块 RichText 的排版尖峰（实验
// 250 行 112ms/块）；复制动作始终取整卡原文。白名单外语种回退 P1 词法器。
// 着色 HTML 按 (hash, lang, theme) 缓存于 TsHighlighter 内（U1 缓存键同构）——
// 流式尾块反复 set 文本只重着色内容真变的块，其余命中缓存直接返回。
// 代码正文 / 行号 / 语言标签统一 uiSm 12（单字号规则的代码块例外）；卡片
// 1px 边框 + radiusControl 8 圆角、无底纹；gutter 行号不进选区；最多显示 10 行，
// 超出上下滚动且不挂滚动条。高亮色相取 Theme.code*（GitHub Light/Dark palette）。
Rectangle {
    id: root

    required property string code
    required property string lang
    property string rowId: ""
    property string blockId: ""
    property SelectionController controller: null
    property bool streaming: false
    property bool wrap: false

    // 单段行数（方案 §3.1 之四：>120 行代码块分块 delegate）
    readonly property int segmentLines: 120
    // 可视行数帽：视口恰好显示 10 行（上、下各 6 内衬在视口外），超出走 Flickable
    // 上下滚动；不挂滚动条。
    readonly property int maxVisibleLines: 10
    // 代码正文去尾换行（markdown fence 内容自带结束换行；不裁会多出空白行）
    readonly property string bodyCode: root.code.replace(/\r\n/g, "\n").replace(/\n$/, "")
    readonly property int lineCount: root.bodyCode === "" ? 0 : root.bodyCode.split("\n").length
    // Geist Mono 12px 在 QML RichText 的行盒高（FontMetrics ≈ 15.58 → 行盒 16）
    readonly property real rowHeight: Math.ceil(codeFontMetrics.height)
    readonly property real gutterWidth: root.lineCount === 0 ? 0
        : Math.max(Theme.space8, Math.ceil(gutterMeasure.implicitWidth))
    readonly property real gutterGap: root.gutterWidth > 0 ? Theme.space6 : 0
    readonly property real codeWidth: bodyFlick.width
    // 行号文本：wrap 开启时按每条逻辑行的折行数插空行，保持与正文行盒对齐；
    // 非 wrap 由 lineCount 直接派生（流式 chunk 不重建行号文本）。
    property string wrappedGutterText: ""
    readonly property string gutterText: root.wrap ? root.wrappedGutterText
                                                   : root.gutterLabels(root.lineCount)

    // capture→槽位→Theme token 色相单一事实源；槽位映射（含无粗斜体语义）在
    // C++ 侧：GitHub 主题 keyword/operator/preproc 红、string 蓝、comment 灰、
    // entity 紫、constant/escape/key/builtin 蓝；default/variable/punctuation 走正文色。
    // 色表在 segments 绑定求值时现取 Theme.code*（不走 property var 缓存），深浅切换可重算。
    function tokenColors() {
        return {
            keyword: Theme.codeKeyword, string: Theme.codeString, comment: Theme.codeComment,
            entity: Theme.codeEntity, constant: Theme.codeConstant, regex: Theme.codeRegex,
            text: Theme.mdCodeBlock
        }
    }

    function codeTokens() {
        const t = root.tokenColors()
        return {
            keyword: t.keyword, string: t.string, comment: t.comment, function: t.entity,
            number: t.constant, type: t.entity, operator: t.keyword, property: t.text,
            constant: t.constant, variable: t.text, punctuation: t.text, escape: t.constant,
            preproc: t.keyword, key: t.constant, builtin: t.constant, regex: t.regex,
            label: t.entity
        }
    }

    function lexTokens() {
        return {
            keyword: Theme.codeKeyword, string: Theme.codeString, number: Theme.codeConstant,
            comment: Theme.codeComment, func: Theme.codeEntity
        }
    }

    // typeof 守卫供 qml 工具台架（ts_shots 等无 C++ 类型注册的入口）回退词法器。
    // segments 只是计算源（I-706）：委托模型走稳定 ListModel——数组身份
    // 每 flush 都换，直接挂 Repeater 会全量重建段 delegate
    readonly property var segments: {
        if (root.bodyCode === "")
            return []
        if (root.streaming)
            return [root.escapeCode(root.bodyCode)]
        const ts = typeof TsHighlighter !== "undefined"
            ? TsHighlighter.highlightSegments(root.bodyCode, root.lang, Theme.dark,
                                              root.codeTokens(), root.segmentLines)
            : []
        if (ts.length > 0)
            return ts
        return [Highlight.highlight(root.bodyCode, root.lang, root.lexTokens(),
                                    Theme.dark ? "dark" : "light")]
    }

    // 稳定段模型：前缀段零接触，尾段
    // setProperty——delegate 实例跨流式 flush 存活；内容相同的段直接跳过
    ListModel { id: segmentModel }

    // wrap 宽度变化去抖：拖动窗口宽度时避免每个像素步进全量测行
    Timer {
        id: wrapGutterTimer
        interval: 60
        onTriggered: root.refreshGutter()
    }

    onSegmentsChanged: syncSegments()
    onBodyCodeChanged: {
        if (root.wrap) refreshGutter()
        root._notifyGeometry()
    }
    onWrapChanged: {
        if (root.wrap) refreshGutter()
        root._notifyGeometry()
    }
    onCodeWidthChanged: {
        if (root.wrap) wrapGutterTimer.restart()
        root._notifyGeometry()
    }
    Component.onCompleted: {
        syncSegments()
        refreshGutter()
    }

    function _notifyGeometry() {
        if (root.controller !== null) root.controller.noteGeometryChanged()
    }

    function syncSegments() {
        const segs = root.segments
        for (let i = 0; i < segs.length; i++) {
            const html = segs[i]
            if (i < segmentModel.count) {
                if (segmentModel.get(i).sHtml !== html)
                    segmentModel.setProperty(i, "sHtml", html)
            } else {
                segmentModel.append({ sHtml: html })
            }
        }
        while (segmentModel.count > segs.length)
            segmentModel.remove(segmentModel.count - 1)
    }

    // 流式素代码转 RichText 用 HTML：与 TsHighlighter 同一空白实体化（<br/> + nbsp），
    // 避免 <pre> 自带行高与分段正文不一致导致 gutter 错行。
    function escapeCode(text) {
        return text.replace(/&/g, "&amp;").replace(/</g, "&lt;")
            .replace(/>/g, "&gt;").replace(/\t/g, "&nbsp;&nbsp;&nbsp;&nbsp;")
            .replace(/ /g, "&nbsp;").replace(/\n/g, "<br/>")
    }

    function displaySegment(html, index) {
        if (index >= segmentModel.count - 1) return html
        if (html.endsWith("<br/></span>")) return html.slice(0, -12) + "</span>"
        return html.endsWith("<br/>") ? html.slice(0, -5) : html
    }

    function gutterLabels(count) {
        const rows = []
        for (let i = 1; i <= count; i++) rows.push(String(i))
        return rows.join("\n")
    }

    function wrappedGutterLabels(lines) {
        const rows = []
        for (let i = 0; i < lines.length; i++) {
            rows.push(String(i + 1))
            const extra = root.wrappedRows(lines[i]) - 1
            for (let j = 0; j < extra; j++) rows.push("")
        }
        return rows.join("\n")
    }

    function wrappedRows(line) {
        wrapMeasure.text = line.replace(/\t/g, "    ")
        return Math.max(1, wrapMeasure.lineCount)
    }

    function refreshGutter() {
        if (!root.wrap) return
        wrapMeasure.width = bodyFlick.width
        root.wrappedGutterText = root.lineCount === 0 ? ""
            : root.wrappedGutterLabels(root.bodyCode.split("\n"))
    }

    function clampBodyScroll() {
        const maxY = Math.max(0, bodyFlick.contentHeight - bodyFlick.height)
        bodyFlick.contentY = Math.max(0, Math.min(bodyFlick.contentY, maxY))
    }

    implicitWidth: 400
    implicitHeight: header.height + Theme.space3 + bodyFlick.height + Theme.space3
    radius: Theme.radiusControl
    color: "transparent"
    border.width: 1
    border.color: Theme.line
    clip: true

    Row {
        id: header
        x: 12
        y: 0
        width: parent.width - 24
        height: 28
        spacing: 8

        Text {
            id: langLabel
            objectName: "codeLangLabel"
            // 语言标签让位给换行/复制两个 24px icon（含两侧 8px 间距共 64px），
            // 超长语言名 elide，避免把 icon 挤出可点击区域。
            width: Math.min(implicitWidth, Math.max(0, header.width - 64))
            text: root.lang
            color: Theme.mutedForeground
            font.family: PianoTokens.mono
            font.pixelSize: Theme.uiSm
            font.weight: Theme.weightRegular
            elide: Text.ElideRight
            maximumLineCount: 1
            anchors.verticalCenter: parent.verticalCenter
        }
        // 换行开关（icon）：开 = 上 chevron、收拢为一行；关 = 下 chevron、可展开
        //（无障碍名称仍是「换行 / 不换行」，只是不再显示文字标签——原型定稿）
        IconButton {
            objectName: "codeWrapIcon"
            name: root.wrap ? "chevrons-up" : "chevrons-down"
            anchors.verticalCenter: parent.verticalCenter
            Accessible.role: Accessible.Button
            Accessible.name: root.wrap ? qsTr("不换行") : qsTr("换行")
            onActivated: root.wrap = !root.wrap
        }
        IconButton {
            objectName: "codeCopyIcon"
            name: "copy"
            anchors.verticalCenter: parent.verticalCenter
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("复制")
            onActivated: {
                clipEdit.text = root.code
                clipEdit.selectAll()
                clipEdit.copy()
            }
        }
    }

    Flickable {
        id: bodyFlick
        objectName: "codeBodyFlick"
        x: 12 + root.gutterWidth + root.gutterGap
        y: header.height + Theme.space3
        width: Math.max(0, parent.width - 24 - root.gutterWidth - root.gutterGap)
        height: Math.min(bodyCol.implicitHeight, root.maxVisibleLines * root.rowHeight)
        contentWidth: root.wrap ? width : bodyCol.implicitWidth
        contentHeight: bodyCol.implicitHeight
        interactive: contentHeight > height || contentWidth > width
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        onContentHeightChanged: {
            root.clampBodyScroll()
            root._notifyGeometry()
        }
        onContentXChanged: root._notifyGeometry()
        onContentYChanged: root._notifyGeometry()
        onWidthChanged: root._notifyGeometry()
        onHeightChanged: {
            root.clampBodyScroll()
            root._notifyGeometry()
        }

        // 段宽沿用 P1 单 Text 同款自引用（implicitWidth），不在 Column 上写
        // width 绑定——RichText 的 implicitWidth 依赖排版宽度，经 Column 中转
        // 会形成绑定环把宽度链打断（探针实证：段 Text w=0、卡塌成 44px）
        Column {
            id: bodyCol
            spacing: 0

            Repeater {
                model: segmentModel

                Item {
                    id: seg
                    required property int index
                    required property string sHtml
                    // TsHighlighter 非尾段把段尾 \n emit 成 <br/>（可能落在 span 内，
                    // 呈 <br/></span>），QTextDocument 会多排一个空行；显示前裁掉。
                    readonly property string displayHtml: root.displaySegment(seg.sHtml, seg.index)

                    width: root.wrap ? bodyFlick.width : Math.ceil(measure.implicitWidth)
                    height: edit.implicitHeight

                    // 量宽（不可见）：与代码体同字体同 HTML，仅用来量 NoWrap 宽度
                    Text {
                        id: measure
                        visible: false
                        text: seg.displayHtml
                        textFormat: Text.RichText
                        font.family: PianoTokens.mono
                        font.pixelSize: Theme.uiSm
                        font.weight: Theme.weightRegular
                        wrapMode: Text.NoWrap
                    }

                    // 代码体：只读可选（鼠标拖选 + ⌘C 拷贝走 TextEdit 原生键道）；
                    // 着色 HTML 分段渲染（与 Text 同源 ts/html 段）
                    StreamSelectableTextEdit {
                        id: edit
                        objectName: "codeSegmentEdit"
                        width: seg.width
                        rowId: root.rowId
                        blockId: root.blockId + ":s" + seg.index
                        controller: root.controller
                        richHtml: seg.displayHtml
                        foreground: Theme.mdCodeBlock
                        fontFamily: PianoTokens.mono
                        pixelSize: Theme.uiSm
                        wrapMode: root.wrap ? TextEdit.WrapAnywhere : TextEdit.NoWrap
                    }
                }
            }
        }
    }

    // 行号 gutter：固定左侧、不参与横向滚动与选区；竖直偏移镜像 bodyFlick.contentY。
    // 宽度随最大行号位数增长，最小 Theme.space8（24px）；空白行由 wrap 折行数补齐。
    Item {
        id: gutter
        objectName: "codeGutter"
        x: 12
        y: bodyFlick.y
        width: root.gutterWidth
        height: bodyFlick.height
        visible: root.lineCount > 0
        clip: true

        Text {
            id: gutterLabelsText
            objectName: "codeGutterLabels"
            y: -bodyFlick.contentY
            width: root.gutterWidth
            text: root.gutterText
            textFormat: Text.PlainText
            color: Theme.mutedForeground
            font.family: PianoTokens.mono
            font.pixelSize: Theme.uiSm
            horizontalAlignment: Text.AlignRight
        }

        WheelHandler {
            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
            onWheel: (ev) => {
                const maxY = Math.max(0, bodyFlick.contentHeight - bodyFlick.height)
                if (maxY <= 0) { ev.accepted = false; return }
                const dy = ev.pixelDelta.y || ev.angleDelta.y * 0.6
                bodyFlick.contentY = Math.max(0, Math.min(maxY, bodyFlick.contentY - dy))
                ev.accepted = true
            }
        }
    }

    FontMetrics {
        id: codeFontMetrics
        font.family: PianoTokens.mono
        font.pixelSize: Theme.uiSm
    }

    // 行号宽度量尺（不可见）：与 gutter 同字体同字号
    Text {
        id: gutterMeasure
        visible: false
        text: String(Math.max(1, root.lineCount))
        textFormat: Text.PlainText
        font.family: PianoTokens.mono
        font.pixelSize: Theme.uiSm
    }

    // 折行数测高尺（不可见）：wrap 开启时按每条逻辑行量出视觉行数
    Text {
        id: wrapMeasure
        visible: false
        textFormat: Text.PlainText
        font.family: PianoTokens.mono
        font.pixelSize: Theme.uiSm
        wrapMode: Text.WrapAnywhere
    }

    // 剪贴板桥（隐藏）：QML 侧无独立剪贴板 API，借用 TextEdit 的复制通道
    TextEdit {
        id: clipEdit
        visible: false
        width: 0
        height: 0
    }
}

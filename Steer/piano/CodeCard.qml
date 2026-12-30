pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 代码块卡（P2 tree-sitter 主路线，方案 §3.2）：语言标签 + 复制 + 换行切换 +
// 分段彩色 RichText 正文。TsHighlighter 整块一次 parse，按 120 行/段堆叠
// delegate（Column+Repeater），消 >120 行单块 RichText 的排版尖峰（实验
// 250 行 112ms/块）；复制动作始终取整卡原文。白名单外语种回退 P1 词法器。
// 着色 HTML 按 (hash, lang, theme) 缓存于 TsHighlighter 内（U1 缓存键同构）——
// 流式尾块反复 set 文本只重着色内容真变的块，其余命中缓存直接返回。
Rectangle {
    id: root

    required property string code
    required property string lang
    property string rowId: ""
    property string blockId: ""
    property SelectionController controller: null
    property bool streaming: false

    // 单段行数（方案 §3.1 之四：>120 行代码块分块 delegate）
    readonly property int segmentLines: 120

    // capture→槽位→Theme token 色相单一事实源；槽位粗斜体语义在 C++ 侧
    readonly property var hlTokens: ({
        keyword: Theme.primary,
        string: Theme.up,
        comment: Theme.faint,
        function: Theme.info,
        number: Theme.warn,
        type: Theme.warn,
        operator: Theme.info,
        property: Theme.destructive,
        constant: Theme.warn,
        variable: Theme.code,
        punctuation: Theme.mutedForeground,
        escape: Theme.warn,
        preproc: Theme.destructive,
        key: Theme.info,
        builtin: Theme.warn,
        regex: Theme.up,
        label: Theme.info
    })
    // 词法器回退（白名单外语种）沿用 P1 五槽位调色板
    readonly property var hlPalette: ({
        keyword: Theme.primary,
        string: Theme.up,
        number: Theme.warn,
        comment: Theme.faint,
        func: Theme.info
    })
    // 主题轴入缓存键：双套主题各自的着色结果互不污染。
    // typeof 守卫供 qml 工具台架（ts_shots 等无 C++ 类型注册的入口）回退词法器。
    // segments 只是计算源（I-706）：委托模型走稳定 ListModel——数组身份
    // 每 flush 都换，直接挂 Repeater 会全量重建段 delegate
    readonly property var segments: {
        if (root.code === "")
            return []
        if (root.streaming)
            return ["<pre>" + root.code.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") + "</pre>"]
        const ts = typeof TsHighlighter !== "undefined"
            ? TsHighlighter.highlightSegments(root.code, root.lang, Theme.dark,
                                              root.hlTokens, root.segmentLines)
            : []
        if (ts.length > 0)
            return ts
        return [Highlight.highlight(root.code, root.lang, root.hlPalette,
                                    Theme.dark ? "dark" : "light")]
    }
    property bool wrap: false

    // 稳定段模型：前缀段零接触，尾段
    // setProperty——delegate 实例跨流式 flush 存活；内容相同的段直接跳过
    ListModel { id: segmentModel }

    onSegmentsChanged: syncSegments()
    Component.onCompleted: syncSegments()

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

    implicitWidth: 400
    implicitHeight: header.height + bodyFlick.height + 16
    radius: 0
    color: Theme.inset
    border.width: 0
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
            // 语言标签让位给换行/复制两个 24px icon（含两侧 8px 间距共 64px），
            // 超长语言名 elide，避免把 icon 挤出可点击区域。
            width: Math.min(implicitWidth, Math.max(0, header.width - 64))
            text: root.lang
            color: Theme.mutedForeground
            font.family: PianoTokens.mono
            font.pixelSize: Theme.uiLg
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
        x: 12
        y: header.height
        width: parent.width - 24
        height: Math.min(bodyCol.implicitHeight + 12, 480)
        contentWidth: root.wrap ? width : bodyCol.implicitWidth
        contentHeight: bodyCol.implicitHeight
        interactive: contentHeight > height || contentWidth > width
        clip: true
        boundsBehavior: Flickable.StopAtBounds

        // 段宽沿用 P1 单 Text 同款自引用（implicitWidth），不在 Column 上写
        // width 绑定——RichText 的 implicitWidth 依赖排版宽度，经 Column 中转
        // 会形成绑定环把宽度链打断（探针实证：段 Text w=0、卡塌成 44px）
        Column {
            id: bodyCol
            y: 6
            spacing: 0

            Repeater {
                model: segmentModel

                Item {
                    id: seg
                    required property int index
                    required property string sHtml

                    width: root.wrap ? bodyFlick.width : Math.ceil(measure.implicitWidth)
                    height: edit.implicitHeight

                    // 量宽（不可见）：与代码体同字体同 HTML，仅用来量 NoWrap 宽度
                    Text {
                        id: measure
                        visible: false
                        text: seg.sHtml
                        textFormat: Text.RichText
                        font.family: PianoTokens.mono
                        font.pixelSize: Theme.uiLg
                        font.weight: Theme.weightRegular
                        wrapMode: Text.NoWrap
                    }

                    // 代码体：只读可选（鼠标拖选 + ⌘C 拷贝走 TextEdit 原生键道）；
                    // 着色 HTML 分段渲染（与 Text 同源 ts/html 段）
                    StreamSelectableTextEdit {
                        id: edit
                        width: seg.width
                        rowId: root.rowId
                        blockId: root.blockId + ":s" + seg.index
                        controller: root.controller
                        richHtml: seg.sHtml
                        foreground: Theme.mdCodeBlock
                        fontFamily: PianoTokens.mono
                        pixelSize: Theme.uiLg
                        wrapMode: root.wrap ? TextEdit.WrapAnywhere : TextEdit.NoWrap
                    }
                }
            }
        }
    }

    // 剪贴板桥（隐藏）：QML 侧无独立剪贴板 API，借用 TextEdit 的复制通道
    TextEdit {
        id: clipEdit
        visible: false
        width: 0
        height: 0
    }
}

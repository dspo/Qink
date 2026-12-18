pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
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
    // typeof 守卫供 qml 工具台架（thinking-shots 无 C++ 类型注册）回退词法器。
    // segments 只是计算源（I-706）：委托模型走稳定 ListModel——数组身份
    // 每 flush 都换，直接挂 Repeater 会全量重建段 delegate
    readonly property var segments: {
        if (root.code === "")
            return []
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

    // 稳定段模型（同 MarkdownBlocks 四件套范式）：前缀段零接触，尾段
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
    radius: Theme.radiusControl
    color: Theme.inset
    border.width: 1
    border.color: Theme.line
    clip: true

    Row {
        id: header
        x: 12
        y: 0
        height: 28
        spacing: 8

        Text {
            text: root.lang
            color: Theme.mutedForeground
            font.family: ThinkTokens.mono
            font.pixelSize: ThinkTokens.xsSize
            font.weight: ThinkTokens.regular
            lineHeightMode: Text.FixedHeight
            lineHeight: ThinkTokens.xsLeading
            anchors.verticalCenter: parent.verticalCenter
        }
        Button {
            id: wrapBtn
            text: root.wrap ? qsTr("不换行") : qsTr("换行")
            flat: true
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.xsSize
            anchors.verticalCenter: parent.verticalCenter
            hoverEnabled: true
            background: Rectangle {
                radius: Theme.radiusSmall
                color: wrapBtn.down ? Theme.muted : wrapBtn.hovered ? Theme.hover : "transparent"
                border.width: wrapBtn.visualFocus ? 2 : 0
                border.color: Theme.ring
            }
            onClicked: root.wrap = !root.wrap
        }
        Button {
            id: copyBtn
            text: qsTr("复制")
            flat: true
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.xsSize
            anchors.verticalCenter: parent.verticalCenter
            hoverEnabled: true
            background: Rectangle {
                radius: Theme.radiusSmall
                color: copyBtn.down ? Theme.muted : copyBtn.hovered ? Theme.hover : "transparent"
                border.width: copyBtn.visualFocus ? 2 : 0
                border.color: Theme.ring
            }
            onClicked: {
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
        interactive: !root.wrap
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

                Text {
                    required property string sHtml

                    width: root.wrap ? bodyFlick.width : implicitWidth
                    text: sHtml
                    textFormat: Text.RichText
                    color: Theme.foreground
                    font.family: ThinkTokens.mono
                    font.pixelSize: ThinkTokens.monoSize
                    font.weight: ThinkTokens.regular
                    wrapMode: root.wrap ? Text.WrapAnywhere : Text.NoWrap
                    lineHeightMode: Text.FixedHeight
                    lineHeight: ThinkTokens.monoLeading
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

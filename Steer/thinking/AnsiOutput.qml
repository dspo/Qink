pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 工具输出泳道（P2 生产化，方案 §3.5 AnsiGrid 语义）：ANSI 序列经
// AnsiHighlighter（vendored ghostty-vt SGR 解析器，MIT）→ 彩色 span HTML。
// 覆盖 8/16/256 色、truecolor、粗斜体/下划线/删除线/暗淡/反显/背景色；非 SGR
// 控制序列剔除。超 5 行默认折叠（展开/收起保留）。只读网格复用终端字形链
// 留作后续；本组件仍是富文本最小正确面。
//
// 行级增量缓存（I-707）：流式全量 split/重着色是 O(n²)——改为逐行缓存
// {raw, html, state}，output 追加时复用未变前缀（通常只尾行重跑）；
// SGR 跨行样式经 toHtmlSegment 的 state 串接保真。tokens 随主题变化时
// 整表重着色（低频）。
Item {
    id: root

    required property string output
    required property bool streaming

    property bool expanded: false
    readonly property int foldLines: 5
    readonly property var ansiTokens: ({
        defaultFg: Theme.code,
        defaultBg: Theme.inset
    })
    // 行缓存（I-707）：[{ raw, html, state }]，state 为该行出口 SGR 态
    property var lineCache: []
    readonly property int lineCount: lineCache.length
    readonly property string html: {
        const cache = lineCache
        if (cache.length === 0)
            return ""
        const shownCount = expanded ? cache.length : Math.min(foldLines, cache.length)
        const parts = []
        for (let i = 0; i < shownCount; i++)
            parts.push(cache[i].html)
        return parts.join("<br/>")
    }

    onOutputChanged: recolor()
    onAnsiTokensChanged: {
        lineCache = []
        recolor()
    }

    // 前缀复用重着色：找到首个与缓存不一致的行，其后（流式尾部，通常 1 行）
    // 逐行重着色，SGR 入态取上一行出口态（跨行样式保真）
    function recolor() {
        const lines = root.output.split("\n")
        const cache = root.lineCache
        let unchanged = 0
        const limit = Math.min(lines.length, cache.length)
        while (unchanged < limit && cache[unchanged].raw === lines[unchanged])
            unchanged++
        let state = unchanged > 0 ? cache[unchanged - 1].state : null
        const result = cache.slice(0, unchanged)
        for (let i = unchanged; i < lines.length; i++) {
            const seg = AnsiHighlighter.toHtmlSegment(
                lines[i], state === null ? ({}) : state, root.ansiTokens)
            result.push({ raw: lines[i], html: seg.html, state: seg.state })
            state = seg.state
        }
        root.lineCache = result
    }

    implicitWidth: 400
    implicitHeight: body.height + (foldRow.visible ? foldRow.height + 4 : 0)

    Text {
        id: body
        width: parent.width
        height: implicitHeight
        text: root.html
        textFormat: Text.RichText
        color: Theme.foreground
        font.family: ThinkTokens.mono
        font.pixelSize: ThinkTokens.monoSize
        font.weight: ThinkTokens.regular
        wrapMode: Text.Wrap
        lineHeightMode: Text.FixedHeight
        lineHeight: ThinkTokens.monoLeading
    }

    Row {
        id: foldRow
        y: body.height + 4
        spacing: Theme.space3
        visible: root.lineCount > root.foldLines || root.streaming

        Text {
            anchors.verticalCenter: parent.verticalCenter
            text: root.streaming ? qsTr("输出中…") : ""
            color: Theme.info
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.xsSize
            visible: root.streaming
        }
        Button {
            id: foldBtn
            text: root.expanded ? qsTr("收起") : qsTr("展开全部 %1 行").arg(root.lineCount)
            flat: true
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.xsSize
            anchors.verticalCenter: parent.verticalCenter
            visible: root.lineCount > root.foldLines
            hoverEnabled: true
            background: Rectangle {
                radius: Theme.radiusSmall
                color: foldBtn.down ? Theme.muted : foldBtn.hovered ? Theme.hover : "transparent"
                border.width: foldBtn.visualFocus ? 2 : 0
                border.color: Theme.ring
            }
            // 展开态自持（组件内自由态）；跨复用池的复位由宿主卡面
            //（ToolCard.resetForReuse）在换行重挂时兜底，见 D-703
            onClicked: root.expanded = !root.expanded
        }
    }
}

pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 工具输出泳道（P2 生产化，方案 §3.5 AnsiGrid 语义）：ANSI 序列经
// AnsiHighlighter（vendored ghostty-vt SGR 解析器，MIT）→ 彩色 span HTML。
// 覆盖 8/16/256 色、truecolor、粗斜体/下划线/删除线/暗淡/反显/背景色；非 SGR
// 控制序列剔除。超 5 行默认折叠（展开/收起保留）。只读网格复用终端字形链
// 留作后续；本组件仍是富文本最小正确面。
Item {
    id: root

    required property string output
    required property bool streaming

    property bool expanded: false
    readonly property int foldLines: 5
    readonly property var lines: output.split("\n")
    readonly property int lineCount: lines.length
    readonly property string shown: expanded ? output : lines.slice(0, foldLines).join("\n")
    readonly property var ansiTokens: ({
        defaultFg: Theme.code,
        defaultBg: Theme.inset
    })
    readonly property string html: shown === "" ? "" : AnsiHighlighter.toHtml(shown, Theme.dark, ansiTokens)

    implicitWidth: 400
    implicitHeight: body.height + (foldRow.visible ? foldRow.height + 4 : 0)

    Text {
        id: body
        width: parent.width
        height: implicitHeight
        text: root.html
        textFormat: Text.RichText
        color: Theme.code
        font.family: Theme.monoFont
        font.pixelSize: 12
        wrapMode: Text.Wrap
        lineHeight: 1.35
        lineHeightMode: Text.ProportionalHeight
    }

    Row {
        id: foldRow
        y: body.height + 4
        spacing: 6
        visible: root.lineCount > root.foldLines || root.streaming

        Text {
            anchors.verticalCenter: parent.verticalCenter
            text: root.streaming ? qsTr("输出中…") : ""
            color: Theme.info
            font.pixelSize: 11
            visible: root.streaming
        }
        Button {
            text: root.expanded ? qsTr("收起") : qsTr("展开全部 %1 行").arg(root.lineCount)
            flat: true
            font.pixelSize: 11
            anchors.verticalCenter: parent.verticalCenter
            visible: root.lineCount > root.foldLines
            onClicked: root.expanded = !root.expanded
        }
    }
}

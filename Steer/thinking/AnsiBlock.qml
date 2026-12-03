pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 工具输出泳道（P1 过渡实现）：SGR 子集 ANSI → 彩色 span HTML。
// P2 换 ghostty-vt 只读网格（仓内 MIT，复用终端字形链）；本组件只交接子集：
// 颜色 31/32/33/34/35/36 + 加粗 + 复位。超 8 行默认折叠。
Item {
    id: root

    required property string output
    required property bool streaming

    property bool expanded: false
    readonly property var lines: output.split("\n")
    readonly property int lineCount: lines.length
    readonly property string shown: expanded ? output : lines.slice(0, 8).join("\n")
    readonly property string html: parseAnsi(shown)

    implicitWidth: 400
    implicitHeight: body.height + (foldRow.visible ? foldRow.height + 4 : 0)

    function escapeHtml(s) {
        return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    }

    function parseAnsi(text) {
        const colors = {
            "31": Theme.destructive, "32": Theme.up, "33": Theme.warn,
            "34": Theme.info, "36": Theme.info, "35": Theme.primary
        }
        const escCh = String.fromCharCode(27)
        const re = new RegExp(escCh + "\\[([0-9;]*)m", "g")
        let current = ""
        let bold = false
        let html = ""
        const emit = (chunk) => {
            if (!chunk)
                return
            const safe = escapeHtml(chunk).replace(/ /g, "&nbsp;").replace(/\n/g, "<br/>")
            if (current || bold) {
                let style = ""
                if (current)
                    style += "color:" + current + ";"
                if (bold)
                    style += "font-weight:bold;"
                html += '<span style="' + style + '">' + safe + "</span>"
            } else {
                html += safe
            }
        }
        let last = 0
        let m = re.exec(text)
        while (m !== null) {
            emit(text.slice(last, m.index))
            const codes = m[1].split(";")
            for (let i = 0; i < codes.length; i++) {
                const c = codes[i]
                if (c === "0" || c === "") {
                    current = ""
                    bold = false
                } else if (c === "1") {
                    bold = true
                } else if (colors[c]) {
                    current = colors[c]
                }
            }
            last = re.lastIndex
            m = re.exec(text)
        }
        emit(text.slice(last))
        return html
    }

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
        visible: root.lineCount > 8 || root.streaming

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
            visible: root.lineCount > 8
            onClicked: root.expanded = !root.expanded
        }
    }
}

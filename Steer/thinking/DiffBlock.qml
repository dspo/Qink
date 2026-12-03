pragma ComponentBehavior: Bound
import QtQuick
import Steer

// unified diff 红绿块（P2 生产化，方案 §3.5）：clean-room unified 解析行为
// 移植（自 codespace-app diff 泳道），旧/新双行号 gutter + hunk 头 + 逐行
// 着色。增删底色 token 化：up / destructive 语义色加透明底，不引第三方 diff
// 主题。tree-sitter-diff 不引（行类型着色无需语法库）。
Rectangle {
    id: root

    required property string diffText

    readonly property var lines: {
        const out = [];
        let oldNo = 0;
        let newNo = 0;
        const src = diffText.split("\n");
        for (let i = 0; i < src.length; i++) {
            const line = src[i];
            if (line.startsWith("@@")) {
                const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
                if (m) {
                    oldNo = parseInt(m[1], 10);
                    newNo = parseInt(m[2], 10);
                }
                out.push({ type: "hunk", oldNo: "", newNo: "", text: line });
            } else if (line.startsWith("+++") || line.startsWith("---")) {
                out.push({ type: "meta", oldNo: "", newNo: "", text: line });
            } else if (line.startsWith("+")) {
                out.push({ type: "add", oldNo: "", newNo: String(newNo++), text: line.slice(1) });
            } else if (line.startsWith("-")) {
                out.push({ type: "del", oldNo: String(oldNo++), newNo: "", text: line.slice(1) });
            } else if (line.length > 0) {
                out.push({ type: "ctx", oldNo: String(oldNo++), newNo: String(newNo++), text: line.slice(1) });
            }
        }
        return out;
    }

    // 增删底色 token 化：语义色 + 10% alpha 底，深浅两套主题各自成立
    readonly property color addBg: Qt.alpha(Theme.up, 0.10)
    readonly property color delBg: Qt.alpha(Theme.destructive, 0.10)

    implicitWidth: 400
    implicitHeight: col.implicitHeight + 12
    radius: Theme.radiusControl
    color: Theme.inset
    border.width: 1
    border.color: Theme.borderColor

    Column {
        id: col
        x: 6
        y: 6
        width: parent.width - 12
        spacing: 0

        Repeater {
            model: root.lines

            Rectangle {
                id: rowDel
                required property var modelData

                width: col.width
                height: 20
                radius: 3
                color: rowDel.modelData.type === "add" ? root.addBg
                    : rowDel.modelData.type === "del" ? root.delBg
                    : "transparent"

                Row {
                    anchors.fill: parent
                    anchors.leftMargin: 4
                    spacing: 6

                    Text {
                        width: 34
                        text: rowDel.modelData.oldNo
                        color: Theme.faint
                        font.family: Theme.monoFont
                        font.pixelSize: 11
                        horizontalAlignment: Text.AlignRight
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Text {
                        width: 34
                        text: rowDel.modelData.newNo
                        color: Theme.faint
                        font.family: Theme.monoFont
                        font.pixelSize: 11
                        horizontalAlignment: Text.AlignRight
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Text {
                        width: parent.width - 86
                        text: rowDel.modelData.text
                        color: rowDel.modelData.type === "add" ? Theme.up
                            : rowDel.modelData.type === "del" ? Theme.destructive
                            : rowDel.modelData.type === "ctx" ? Theme.mutedForeground
                            : Theme.faint
                        font.family: Theme.monoFont
                        font.pixelSize: 12
                        elide: Text.ElideRight
                        anchors.verticalCenter: parent.verticalCenter
                    }
                }
            }
        }
    }
}

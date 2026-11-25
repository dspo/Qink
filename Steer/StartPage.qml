pragma ComponentBehavior: Bound
import QtQuick

// 起始页（home sheet）：三行可实例化对象，每次按下都新建一个 sheet
Item {
    id: root

    property int groupIndex: 0
    property int sheetIndex: 0

    component TileRow: Row {
        id: tileRow
        property var tiles: []
        anchors.horizontalCenter: parent.horizontalCenter
        spacing: 8

        Repeater {
            model: tileRow.tiles

            delegate: Rectangle {
                id: tile
                required property var modelData
                width: label.implicitWidth + 46
                height: 40
                radius: 8
                color: tileMouse.containsMouse ? Theme.hover : Theme.card
                border.width: 1
                border.color: Theme.line
                Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                Row {
                    anchors.centerIn: parent
                    spacing: 8

                    Glyph {
                        anchors.verticalCenter: parent.verticalCenter
                        name: tile.modelData.glyph
                        size: 14
                        tint: Theme.mutedForeground
                    }
                    Text {
                        id: label
                        anchors.verticalCenter: parent.verticalCenter
                        text: tile.modelData.label
                        font.pixelSize: 13
                        font.weight: Font.Medium
                        color: Theme.foreground
                    }
                }

                MouseArea {
                    id: tileMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    opacity: pressed ? 0.7 : 1
                    onClicked: ShellStore.instantiate(tile.modelData.kind, root.groupIndex)
                }
            }
        }
    }

    Column {
        anchors.centerIn: parent
        spacing: 18
        width: Math.min(parent.width - 64, 560)

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: qsTr("新建")
            font.pixelSize: 15
            font.weight: Font.Bold
            color: Theme.foreground
        }

        Column {
            width: parent.width
            spacing: 10

            TileRow {
                tiles: [
                    { kind: "session", label: "Zu", glyph: "chat" },
                    { kind: "", label: "", glyph: "chat" }
                ]
            }
            TileRow {
                tiles: [
                    { kind: "terminal", label: qsTr("终端"), glyph: "terminal" },
                    { kind: "browser", label: qsTr("浏览器"), glyph: "globe" }
                ]
            }
            TileRow {
                tiles: [
                    { kind: "claude", label: "Claude Code", glyph: "claude" },
                    { kind: "codex", label: "Codex", glyph: "codex" },
                    { kind: "copilot", label: "GitHub Copilot", glyph: "copilot" },
                    { kind: "pi", label: "Pi", glyph: "pi" }
                ]
            }
        }
    }
}

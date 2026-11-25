pragma ComponentBehavior: Bound
import QtQuick

// 搜索过滤行：仅当侧栏搜索展开时显示；query 经 text 别名上抛
Rectangle {
    id: searchRow

    property alias text: searchInput.text

    implicitHeight: 28
    radius: 8
    color: Theme.card
    border.width: 1
    border.color: Theme.borderColor

    Row {
        anchors.fill: parent
        anchors.leftMargin: 8
        anchors.rightMargin: 4
        spacing: 6

        Glyph {
            anchors.verticalCenter: parent.verticalCenter
            name: "search"
            size: 12
            tint: Theme.faint
        }

        TextInput {
            id: searchInput
            width: parent.width - 40
            anchors.verticalCenter: parent.verticalCenter
            font.pixelSize: 12
            color: Theme.foreground
            clip: true

            Text {
                visible: searchInput.text === ""
                anchors.verticalCenter: parent.verticalCenter
                text: qsTr("搜索容器、会话或项目")
                font.pixelSize: 12
                color: Theme.faint
            }
        }
    }

    IconButton {
        visible: searchRow.text !== ""
        anchors.right: parent.right
        anchors.rightMargin: 2
        anchors.verticalCenter: parent.verticalCenter
        baseSize: 20
        iconSize: 10
        name: "close"
        onActivated: searchInput.text = ""
    }
}

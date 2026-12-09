pragma ComponentBehavior: Bound
import QtQuick

// 搜索过滤行：仅当侧栏搜索展开时显示；query 经 text 别名上抛
Rectangle {
    id: searchRow

    property alias text: searchInput.text

    implicitHeight: 28
    radius: Theme.radiusControl
    color: Theme.card
    border.width: 1
    border.color: Theme.borderColor

    Row {
        anchors.fill: parent
        anchors.leftMargin: Theme.space4
        anchors.rightMargin: Theme.space2
        spacing: Theme.space3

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
            font.pixelSize: Theme.uiSm
            color: Theme.foreground
            clip: true

            Text {
                visible: searchInput.text === ""
                anchors.verticalCenter: parent.verticalCenter
                text: qsTr("搜索容器、会话或项目")
                font.pixelSize: Theme.uiSm
                color: Theme.faint
            }
        }
    }

    IconButton {
        visible: searchRow.text !== ""
        anchors.right: parent.right
        anchors.rightMargin: Theme.space1
        anchors.verticalCenter: parent.verticalCenter
        baseSize: 20
        iconSize: 10
        name: "close"
        onActivated: searchInput.text = ""
    }
}

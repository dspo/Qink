pragma ComponentBehavior: Bound
import QtQuick

// 项目分组头：caret 折叠 + folder/chat 图标 + 名称 + 计数徽标
Rectangle {
    id: headerRoot

    required property string name
    required property int count
    required property bool open
    required property string path
    required property bool isChats
    signal toggled(string path, bool wasOpen)

    width: ListView.view ? ListView.view.width : 0
    height: 30
    radius: 8
    color: headMouse.containsMouse ? Theme.hover : "transparent"
    Behavior on color { ColorAnimation { duration: Theme.motionFast } }

    MouseArea {
        id: headMouse
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        onClicked: headerRoot.toggled(headerRoot.path, headerRoot.open)
    }

    Row {
        anchors.verticalCenter: parent.verticalCenter
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.leftMargin: 12
        anchors.rightMargin: 4
        spacing: 5

        Glyph {
            anchors.verticalCenter: parent.verticalCenter
            name: headerRoot.open ? "caret-down" : "caret-right"
            size: 10
            tint: Theme.faint
        }
        Glyph {
            anchors.verticalCenter: parent.verticalCenter
            name: headerRoot.isChats ? "chat" : "folder"
            size: 13
            tint: Theme.mutedForeground
        }
        Text {
            anchors.verticalCenter: parent.verticalCenter
            width: parent.width - 90
            text: headerRoot.name
            font.pixelSize: 13
            font.weight: Font.DemiBold
            color: Theme.foreground
            elide: Text.ElideRight
        }
        CountBadge {
            anchors.verticalCenter: parent.verticalCenter
            count: headerRoot.count
        }
    }
}

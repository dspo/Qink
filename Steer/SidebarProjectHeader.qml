pragma ComponentBehavior: Bound
import QtQuick

// 项目分组头：caret 折叠 + folder/chat 图标 + 名称 + 计数徽标 + 「+」新建容器入口
Rectangle {
    id: headerRoot

    required property string name
    required property int count
    required property bool open
    required property string path
    required property bool isChats
    signal toggled(string path, bool wasOpen)
    signal menuRequested(Item anchor, string path)
    signal actionsRequested(Item anchor, string path)

    // HoverHandler 与子项 MouseArea 不抢 hover：悬浮整行时「+」保持可见可点
    HoverHandler { id: headerHover }

    width: ListView.view ? ListView.view.width - 16 : 0
    x: 8
    height: 30
    radius: 8
    color: headMouse.containsMouse ? Theme.hover : Theme.hoverOff
    Behavior on color { ColorAnimation { duration: Theme.motionFast } }

    MouseArea {
        id: headMouse
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        acceptedButtons: Qt.LeftButton | Qt.RightButton
        onClicked: function(mouse) {
            if (mouse.button === Qt.RightButton)
                headerRoot.actionsRequested(headerRoot, headerRoot.path)
            else
                headerRoot.toggled(headerRoot.path, headerRoot.open)
        }
    }

    Row {
        anchors.verticalCenter: parent.verticalCenter
        anchors.left: parent.left
        anchors.leftMargin: 4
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
            width: headerRoot.width - 118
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

    // 「+」：为该项目实例化页面的菜单（先创建 SessionContainer）
    IconButton {
        anchors.right: parent.right
        anchors.rightMargin: 4
        anchors.verticalCenter: parent.verticalCenter
        width: 20
        baseSize: 24
        name: "plus"
        iconSize: 11
        opacity: headerHover.hovered ? 1 : 0
        Behavior on opacity { NumberAnimation { duration: Theme.motionFast } }
        onActivated: headerRoot.menuRequested(headerRoot, headerRoot.path)
    }


}

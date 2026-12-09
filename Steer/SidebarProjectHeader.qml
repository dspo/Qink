pragma ComponentBehavior: Bound
import QtQuick

// 项目分组头：caret 折叠 + folder/chat 图标 + 名称 + 「+」新建容器入口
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
    radius: Theme.radiusControl
    color: headMouse.containsMouse ? Theme.hover : Theme.hoverOff
    // 按压反馈（issue_3）：整行降透明度，只影响渲染不碰布局
    opacity: headMouse.pressed ? 0.85 : 1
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
        anchors.leftMargin: Theme.space2
        spacing: Theme.space2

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
            width: headerRoot.width - 94
            text: headerRoot.name
            font.pixelSize: Theme.uiBase
            font.weight: Theme.weightSemibold
            color: Theme.foreground
            elide: Text.ElideRight
        }
    }

    // 「+」：为该项目实例化页面的菜单（先创建 SessionContainer）
    IconButton {
        anchors.right: parent.right
        anchors.rightMargin: Theme.space2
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

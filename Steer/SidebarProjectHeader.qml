pragma ComponentBehavior: Bound
import QtQuick

// 项目分组头：caret 折叠 + 名称 + 容器计数（hover 换成「+」新建容器入口）。
// 层级方案 A：项目头退为分组标题（uiSm/600 mutedForeground），与容器行
// 主墨色标题拉开字阶；宽度随外层项目包裹 Item 走（width - 16，x = 8）。
Rectangle {
    id: headerRoot

    required property string name
    required property int count
    required property bool open
    required property string path
    signal toggled(string path, bool wasOpen)
    signal menuRequested(Item anchor, string path)
    signal actionsRequested(Item anchor, string path)

    // HoverHandler 与子项 MouseArea 不抢 hover：悬浮整行时「+」保持可见可点
    HoverHandler { id: headerHover }

    width: parent ? parent.width - 16 : 0
    x: 8
    height: 28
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
        spacing: Theme.space3

        Glyph {
            anchors.verticalCenter: parent.verticalCenter
            name: headerRoot.open ? "caret-down" : "caret-right"
            size: 10
            tint: headerHover.hovered ? Theme.foreground : Theme.faint
        }
        Text {
            anchors.verticalCenter: parent.verticalCenter
            width: headerRoot.width - 48
            text: headerRoot.name
            font.pixelSize: Theme.uiSm
            font.weight: Theme.weightSemibold
            color: Theme.mutedForeground
            elide: Text.ElideRight
        }
    }

    // 容器计数：常态右对齐给出组规模，hover 时让位给「+」
    Text {
        anchors.right: parent.right
        anchors.rightMargin: Theme.space4
        anchors.verticalCenter: parent.verticalCenter
        text: String(headerRoot.count)
        font.pixelSize: Theme.uiXs
        font.weight: Theme.weightMedium
        color: Theme.faint
        opacity: headerHover.hovered ? 0 : 1
        Behavior on opacity { NumberAnimation { duration: Theme.motionFast } }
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

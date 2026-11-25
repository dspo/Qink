pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic

// 通用菜单表面：popover 底、radius 12、1pt border、行 radius 8 hover bg-hover
// （定制了 background/contentItem，按规范使用 style 专属导入）
Menu {
    id: menu

    padding: 4
    leftPadding: 4
    rightPadding: 4
    topPadding: 4
    bottomPadding: 4

    background: Rectangle {
        radius: 12
        color: Theme.popover
        border.color: Theme.borderColor
        border.width: 1
    }

    delegate: MenuItem {
        id: mi
        height: 28
        leftPadding: 10
        rightPadding: 10

        contentItem: Text {
            text: mi.text
            font.pixelSize: 12
            color: Theme.foreground
            verticalAlignment: Text.AlignVCenter
            elide: Text.ElideRight
        }

        background: Rectangle {
            radius: 8
            color: mi.hovered ? Theme.hover : (mi.pressed ? Theme.accent : "transparent")
        }
    }
}

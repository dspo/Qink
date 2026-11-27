pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic

// 菜单条目：26pt 紧凑行高、12pt 字号、圆角 hover，随 Theme 配色。
// （定制了 background/contentItem，按规范使用 style 专属导入。
//   内联声明的条目不走 Menu.delegate——delegate 只对 Action 派生的条目生效，
//   所以各调用点要显式用本组件，而不是裸 MenuItem）
MenuItem {
    id: item

    implicitWidth: Math.max(implicitBackgroundWidth + leftInset + rightInset,
                            implicitContentWidth + leftPadding + rightPadding)
    implicitHeight: 26
    leftPadding: 10
    rightPadding: 10

    contentItem: Text {
        text: item.text
        font.pixelSize: 12
        color: item.enabled ? Theme.foreground : Theme.mutedForeground
        verticalAlignment: Text.AlignVCenter
        elide: Text.ElideRight
    }

    background: Rectangle {
        radius: 6
        color: item.pressed ? Theme.accent
             : (item.hovered || item.highlighted) ? Theme.hover
             : "transparent"
    }
}

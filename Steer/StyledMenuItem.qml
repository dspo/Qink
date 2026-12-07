pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic

// 菜单条目：26pt 紧凑行高、12pt 字号、圆角 hover，随 Theme 配色。
// （定制了 background/contentItem，按规范使用 style 专属导入。
//   内联声明的条目不走 Menu.delegate——delegate 只对 Action 派生的条目生效，
//   所以各调用点要显式用本组件，而不是裸 MenuItem）
// fix6：可选前导字形（glyph，空串不占位）与尾随对钩（checked 时显示）——
// 状态菜单「仅 [icon] label [对钩]」面；两属性缺省时视觉与既有用法逐位一致。
MenuItem {
    id: root

    // 前导 icon 字形（文本字形，随 muted 字色；空 = 不渲染不占宽）
    property string glyph: ""

    // 读屏听当前档位（N-8）：非 checkable 菜单的 checked 只是视觉对钩，
    // Controls 缺省不把它带进 Accessible 状态——显式补上
    Accessible.checked: root.checked

    // 程序化触发面（评审三轮 qmltest 驱动；Controls MenuItem 无 trigger()
    // 方法——trigger/toggle 属 Action）：最小转发，与 Controls trigger 语义
    // 一致——enabled 守卫 + checkable 时 checked 翻转 + triggered 发射。
    // 非 checkable 项不动 checked（视觉对钩绑真源，由宿主选择逻辑回写）
    function trigger() {
        if (!root.enabled)
            return
        if (root.checkable)
            root.checked = !root.checked
        root.triggered()
    }

    implicitWidth: Math.max(implicitBackgroundWidth + leftInset + rightInset,
                            implicitContentWidth + leftPadding + rightPadding)
    implicitHeight: 26
    leftPadding: 10
    rightPadding: 10

    contentItem: Row {
        spacing: 6

        Text {
            // 可见性即让位（Row 定位器跳过不可见子项；width 绑定在
            // checked/glyph 联动时成环——RowLayout 外的 Row 无需 width 桥）
            text: root.glyph
            font.pixelSize: 12
            color: root.enabled ? Theme.mutedForeground : Theme.faint
            visible: root.glyph !== ""
        }
        Text {
            text: root.text
            font.pixelSize: 12
            color: root.enabled ? Theme.foreground : Theme.mutedForeground
            verticalAlignment: Text.AlignVCenter
            elide: Text.ElideRight
        }
        Text {
            // 同上：width 绑定冗余且成环，删
            text: "✓"
            font.pixelSize: 12
            font.weight: Font.DemiBold
            color: Theme.primary
            visible: root.checked
        }
    }

    background: Rectangle {
        radius: 6
        color: root.pressed ? Theme.accent
             : (root.hovered || root.highlighted) ? Theme.hover
             : "#00000000"
    }
}

pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic

// 菜单条目：26pt 紧凑行高、12pt 字号、圆角 hover，随 Theme 配色。
// （定制了 background/contentItem，按规范使用 style 专属导入。
//   内联声明的条目不走 Menu.delegate——delegate 只对 Action 派生的条目生效，
//   所以各调用点要显式用本组件，而不是裸 MenuItem）
// fix6：可选前导字形（glyphName 注册名优先 / glyph 文本，空串不占位）与尾随对钩（checked 时显示）——
// 状态菜单「仅 [icon] label [对钩]」面；两属性缺省时视觉与既有用法逐位一致。
MenuItem {
    id: root

    // 前导 icon 字形（文本字形，随 muted 字色；空 = 不渲染不占宽）
    property string glyph: ""
    // 前导注册字形（@steer/icons 语义名；优先于 glyph 文本槽。
    // 不叫 icon——AbstractButton.icon 是 final 组属性，不可遮蔽）
    property string glyphName: ""

    // 尾随快捷键标注（动作菜单；空串不占位不渲染）
    property string shortcutText: ""
    // 条目字号（缺省 uiSm 维持外壳菜单既有档位；Piano Composer 菜单传 uiLg 对齐单字号）
    property int fontSize: Theme.uiSm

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

    // 行高由 TextMetrics 实测字号行高 + 上下内衬推导（默认 uiSm 保持 26；Piano 菜单
    // 传 uiLg 时随 14px 字号增高，不裁字）
    TextMetrics {
        id: labelRuler
        font.pixelSize: root.fontSize
        text: "Ag"
    }
    implicitWidth: Math.max(implicitBackgroundWidth + leftInset + rightInset,
                            implicitContentWidth + leftPadding + rightPadding)
    implicitHeight: Math.max(26, Math.ceil(labelRuler.height) + 8)
    leftPadding: 10
    rightPadding: 10

    contentItem: Item {
        implicitWidth: labelRow.implicitWidth + (shortcutLabel.visible
            ? 16 + shortcutLabel.implicitWidth : 0)
        implicitHeight: labelRow.implicitHeight

        Row {
            id: labelRow
            anchors.verticalCenter: parent.verticalCenter
            spacing: Theme.space3

            Glyph {
                // 可见性即让位（Row 定位器跳过不可见子项）
                anchors.verticalCenter: parent.verticalCenter
                name: root.glyphName
                size: 12
                tint: root.enabled ? Theme.mutedForeground : Theme.faint
                visible: root.glyphName !== ""
            }
            Text {
                text: root.glyph
                font.pixelSize: root.fontSize
                color: root.enabled ? Theme.mutedForeground : Theme.faint
                visible: root.glyph !== "" && root.glyphName === ""
            }
            Text {
                text: root.text
                font.pixelSize: root.fontSize
                color: root.enabled ? Theme.foreground : Theme.mutedForeground
                verticalAlignment: Text.AlignVCenter
                elide: Text.ElideRight
            }
            Glyph {
                anchors.verticalCenter: parent.verticalCenter
                name: "check"
                size: 12
                tint: Theme.primary
                visible: root.checked
            }
        }
        Text {
            id: shortcutLabel
            visible: root.shortcutText !== ""
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            text: root.shortcutText
            font.family: Theme.monoFont
            font.pixelSize: Theme.uiXs
            color: Theme.faint
            textFormat: Text.PlainText
        }
    }

    background: Rectangle {
        radius: Theme.radiusSmall
        border.width: 0
        // hover / 键盘焦点统一用底色反馈；不画蓝色描边（菜单行描边过重且丑）。
        color: root.pressed ? Theme.accent
             : (root.hovered || root.highlighted || root.activeFocus) ? Theme.hover
             : Theme.hoverOff
    }
}

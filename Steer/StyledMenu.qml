pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Effects

// 通用菜单表面：popover 底、radius 12、1pt border、内衬 4、柔和投影，宽度自适应内容。
// 条目请用 StyledMenuItem / StyledMenuSeparator（内联声明的条目不走 delegate——
// delegate 只对 Action 派生的条目生效，这里两者都覆盖）
Menu {
    id: root

    padding: 4
    leftPadding: 4
    rightPadding: 4
    topPadding: 4
    bottomPadding: 4
    // 点击菜单外的任意位置即收起（Esc 同样关闭）。
    closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside

    // 菜单宽随内容收放：最宽条目 + 自身衬距（条目行高由 StyledMenuItem 自管）
    implicitWidth: {
        let w = 0
        for (let i = 0; i < count; i++) {
            let it = root.itemAt(i)
            if (it)
                w = Math.max(w, it.implicitWidth)
        }
        return w + root.leftPadding + root.rightPadding
    }

    // 用 Action 动态加项时也走同一套条目样式
    delegate: StyledMenuItem {}

    enter: Transition {
        NumberAnimation {
            property: "opacity"
            from: 0.85
            to: 1
            duration: Theme.motionFast
            easing.type: Easing.OutQuad
        }
    }

    background: Rectangle {
        anchors.fill: parent
        radius: Theme.radiusCard
        color: Theme.popover
        border.color: Theme.borderColor
        border.width: 1
        // 投影 FBO 仅开态生效（Popup 隐时零成本，PRF 纪律）
        layer.enabled: root.visible
        // 投影：layer.effect 让 MultiEffect 就地接管底板渲染（1:1，无第二份拷贝），
        // autoPadding 把阴影外溢画到逻辑边界之外
        layer.effect: MultiEffect {
            autoPaddingEnabled: true
            shadowEnabled: true
            shadowColor: Theme.shadowStrong
            shadowBlur: 0.32
            shadowVerticalOffset: 2
        }
    }

    // 右对齐弹出：菜单右缘贴 anchor 右缘，anchor 底下 gap 处（用于「+」号菜单）
    function popupBelowRightEdgeOf(anchor, gap) {
        popup(anchor, anchor.width - root.width, anchor.height + gap)
    }
}

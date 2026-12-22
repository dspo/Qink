pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic

// 通用菜单表面：popover 底板（PopoverPlate：radius 12、1pt 边、柔和投影）、内衬 4，
// 宽度自适应内容。条目请用 StyledMenuItem / StyledMenuSeparator（内联声明的条目
// 不走 delegate——delegate 只对 Action 派生的条目生效，这里两者都覆盖）
Menu {
    id: root

    padding: 4
    leftPadding: 4
    rightPadding: 4
    topPadding: 4
    bottomPadding: 4
    // 点击菜单外的任意位置即收起（Esc 同样关闭）。触发钮锚定的下拉菜单改用
    // CloseOnPressOutsideParent（见 popupAttachedTo）：钮内按压留给 clicked 做开关切换。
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

    background: PopoverPlate {
        open: root.visible
    }

    // 右对齐弹出：菜单右缘贴 anchor 右缘，anchor 底下 gap 处（用于「+」号菜单）
    function popupBelowRightEdgeOf(anchor, gap) {
        popup(anchor, anchor.width - root.width, anchor.height + gap)
    }

    function _anchorAbove(anchor, gap) {
        const top = anchor.mapToItem(null, 0, 0).y
        return PopupAnchor.opensAbove(root.implicitHeight, top, anchor.height, gap,
                                      anchor.Window.height)
    }

    // 右缘对齐用持久绑定：Menu 打开后自然宽才最终化（一次性 popup(anchor,x,y)
    // 的 x 会按开前宽度算死，右缘对齐漂移）。
    function _openRightAligned(anchor, gap) {
        root.parent = anchor
        root.x = Qt.binding(function() { return anchor.width - root.width })
        root.y = Qt.binding(function() {
            return root._anchorAbove(anchor, gap) ? -gap - root.height : anchor.height + gap
        })
        root.open()
    }

    // 触发钮锚定下拉：默认左缘对齐 anchor；alignRight 时右缘对齐 anchor。下方放得下
    // 贴其底缘，否则翻到其上方（选边见 PopupAnchor——Popup 自带的边界重定位只平移
    // 不换边，贴窗口底的触发钮若只平移会被菜单盖住）。越窗余量仍由边界重定位兜底。
    function popupAttachedTo(anchor: Item, gap: real, alignRight) {
        if (alignRight === true) {
            root._openRightAligned(anchor, gap)
            return
        }
        const above = root._anchorAbove(anchor, gap)
        popup(anchor, 0, above ? -gap - root.implicitHeight : anchor.height + gap)
    }
}

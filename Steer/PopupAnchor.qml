pragma ComponentBehavior: Bound
pragma Singleton
import QtQuick

// 弹层锚定算术（StyledMenu.popupAttachedTo / Popover 共用的选边规则）。
// Popup 自带的边界重定位（margins ≥ 0）只会把弹层平移回窗口内、不会换边：贴窗口
// 底部的触发钮若只靠平移，菜单会上移盖住触发钮本身。「下方放得下贴其底缘，否则
// 翻到上方」在这里判定。纯几何入参、不持 Item 引用，qmltest 直接断言。
QtObject {
    id: root

    // 选边：下方放得下取下方；否则上方放得下取上方；两侧都放不下取余量大的一侧
    //（剩余越界量交 Popup 边界重定位兜底）。popupHeight 为弹层自然高。
    function opensAbove(popupHeight: real, anchorTop: real, anchorHeight: real,
                        gap: real, windowHeight: real): bool {
        if (anchorTop + anchorHeight + gap + popupHeight <= windowHeight)
            return false
        if (anchorTop - gap - popupHeight >= 0)
            return true
        return anchorTop >= windowHeight - (anchorTop + anchorHeight)
    }

    // 上方净空：anchor 顶缘到窗口顶缘（已扣 gap，下限 0）
    function roomAbove(anchorTop: real, gap: real): real {
        return Math.max(0, anchorTop - gap)
    }

    // 下方净空：anchor 底缘到窗口底缘（已扣 gap，下限 0）
    function roomBelow(anchorTop: real, anchorHeight: real, gap: real,
                       windowHeight: real): real {
        return Math.max(0, windowHeight - (anchorTop + anchorHeight + gap))
    }
}

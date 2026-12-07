// M-2 回归：turns 同长度整体替换后悬停态——上游 _refreshTurns 浅比较不等即
// 全量重赋，Repeater 销毁重建 delegate 而 count 不变；hover 生命周期须随模型
// 替换复位（气泡不残留、滚动不对已销毁 tick mapToItem 抛 TypeError）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 240
    height: 420

    function makeTurns(suffix) {
        const out = []
        for (let i = 0; i < 30; i++)
            out.push({ rowIndex: i * 2, turnId: String(i + 1),
                label: "轮 " + (i + 1) + suffix, durationMs: 100 + i,
                open: i % 2 === 0, latest: i === 29 })
        return out
    }

    TurnNavigator {
        id: nav
        x: 120
        y: 10
        height: 300
        turns: root.makeTurns("")
    }

    TestCase {
        name: "TurnNavigatorHover"
        when: windowShown

        function test_hover_bubble_shows_and_exits() {
            const bubble = findChild(nav, "turnNavBubble")
            verify(bubble !== null, "Object exists")
            compare(nav.hoverIndex, -1)
            compare(bubble.visible, false)
            // 真鼠标进入首枚刻度（MouseArea margins -4 命中区）
            mouseMove(nav, 7, 7)
            tryVerify(function() { return nav.hoverIndex === 0 })
            verify(nav.hoverTick !== null)
            verify(bubble.visible)
            compare(bubble.hoverLabel, "轮 1")
            // 移出刻度区（右侧空白）→ 悬停结束
            mouseMove(nav, 60, 7)
            tryVerify(function() { return nav.hoverIndex === -1 })
            compare(bubble.visible, false)
        }

        function test_same_length_replace_resets_hover_and_scroll_safe() {
            const rail = findChild(nav, "turnNavRail")
            const bubble = findChild(nav, "turnNavBubble")
            verify(rail !== null, "Object exists")
            verify(bubble !== null, "Object exists")
            // 建立悬停（首枚刻度）
            mouseMove(nav, 7, 7)
            tryVerify(function() { return nav.hoverIndex === 0 })
            verify(bubble.visible)
            const staleTick = nav.hoverTick
            verify(staleTick !== null)
            // 同长度整体替换（label/duration 变化 → 上游浅比较不等全量重赋）
            nav.turns = root.makeTurns(" 改")
            // 悬停生命周期随模型替换结束：不持已销毁 tick
            compare(nav.hoverIndex, -1)
            compare(nav.hoverTick, null)
            compare(bubble.visible, false, "气泡不残留")
            // 滚动：onContentYChanged 读 hoverTick——复位后守卫跳过，
            // 不得对已销毁对象 mapToItem（TypeError 中断处理器）
            const midY = nav.hoverTickMidY
            rail.contentY = 60
            tryVerify(function() { return rail.contentY === 60 })
            compare(nav.hoverTick, null)
            compare(nav.hoverTickMidY, midY)
            compare(bubble.visible, false)
            // 替换后悬停可重新建立（新 delegate 生命周期正常）
            rail.contentY = 0
            tryVerify(function() { return rail.contentY === 0 })
            mouseMove(nav, 60, 7) // 先移出再进入，确保合成 enter 事件
            mouseMove(nav, 7, 7)
            tryVerify(function() { return nav.hoverIndex === 0 })
            compare(bubble.hoverLabel, "轮 1 改")
            mouseMove(nav, 60, 7)
            tryVerify(function() { return nav.hoverIndex === -1 })
        }
    }
}
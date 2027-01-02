// 左侧 user message rail：hover 山形/气泡延迟与收起、点击跳转、items 整体替换
// 后无残留气泡（params 形状同 TranscriptView.railItems 快照）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 360
    height: 420

    function findAll(obj, pred, acc) {
        const out = acc || []
        if (pred(obj))
            out.push(obj)
        for (let i = 0; i < obj.children.length; i++)
            findAll(obj.children[i], pred, out)
        return out
    }

    function makeItems(suffix) {
        const out = []
        for (let i = 0; i < 12; i++)
            out.push({
                rowIndex: i * 2, rowId: "u" + i + suffix,
                userText: "第 " + (i + 1) + " 问" + suffix,
                assistantText: "第 " + (i + 1) + " 答", running: i === 11
            })
        return out
    }

    UserMessageRail {
        id: rail
        x: 20
        y: 20
        width: 24
        height: 300
        activeIndex: 0
        items: root.makeItems("")
    }

    SignalSpy {
        id: jumpSpy
        target: rail
        signalName: "jumpRequested"
    }

    TestCase {
        name: "UserMessageRail"
        when: windowShown

        function init() {
            rail.activeIndex = 0
            rail.items = root.makeItems("")
            mouseMove(rail, 12, 280)
            wait(100)
        }

        // 等气泡收起：leave 后的 80ms 定时器要靠 hover leave 起步，固定 wait 赌的是
        // leave 同步送达。按状态等，超时把内部索引一并带进失败信息。
        function verifyCollapsed(pop, what) {
            const deadline = Date.now() + 1000
            while (pop.visible && Date.now() < deadline)
                wait(20)
            verify(!pop.visible, what + "（hover=" + rail._hoverIndex + " focus=" + rail._focusIndex
                        + " open=" + rail._openIndex + "）")
        }

        function test_hover_preview_and_click() {
            const pop = findChild(rail, "railPopover")
            verify(pop !== null, "popover exists")
            compare(pop.visible, false)
            // 12 ticks × 10px = 120px，居中于 300px → 首枚中心 y = (300-120)/2+5 = 95
            mouseMove(rail, 12, 95)
            wait(60)
            compare(pop.visible, false, "120ms 前不弹")
            tryVerify(function() { return pop.visible }, 600)
            jumpSpy.clear()
            mouseClick(rail, 12, 95)
            tryCompare(jumpSpy, "count", 1)
            compare(jumpSpy.signalArguments[0][0], 0)
            mouseMove(rail, 12, 280)
            verifyCollapsed(pop, "leave 后 80ms 收起")
        }

        function test_same_length_replace_resets_hover() {
            const pop = findChild(rail, "railPopover")
            mouseMove(rail, 12, 95)
            tryVerify(function() { return pop.visible }, 600)
            rail.items = root.makeItems(" 改")
            compare(rail._openIndex, -1)
            compare(pop.visible, false, "替换后气泡不残留")
            mouseMove(rail, 12, 280)
            wait(20)
            mouseMove(rail, 12, 95)
            tryVerify(function() { return pop.visible }, 600)
            mouseMove(rail, 12, 280)
            verifyCollapsed(pop, "替换后离开收起")
        }

        function test_keyboard_focus_and_activation() {
            const pop = findChild(rail, "railPopover")
            jumpSpy.clear()
            rail.items = [
                { rowIndex: 3, rowId: "a", userText: "q1", assistantText: "a1", running: false },
                { rowIndex: 7, rowId: "b", userText: "q2", assistantText: "a2", running: false }
            ]
            wait(30)
            const ticks = root.findAll(rail, function(o) {
                return o.objectName === "railTick"
            })
            compare(ticks.length, 2)
            ticks[1].forceActiveFocus()
            tryVerify(function() { return rail._focusIndex === 1 && ticks[1].activeFocus }, 500)
            tryVerify(function() { return pop.visible }, 600)
            keyClick(Qt.Key_Return)
            compare(jumpSpy.count, 1)
            compare(jumpSpy.signalArguments[0][0], 7)
            // 焦点移出刻度（模拟 Tab 离开）后气泡应收起
            root.forceActiveFocus()
            verifyCollapsed(pop, "焦点移出后收起")
            // 鼠标路径保留：点击第 2 枚也 jump
            mouseMove(rail, 12, 155)
            wait(30)
            mouseClick(rail, 12, 155)
            tryCompare(jumpSpy, "count", 2)
            mouseMove(rail, 12, 280)
            verifyCollapsed(pop, "点击后离开收起")
        }

        function test_overflow_scrolls_active_tick_into_view() {
            const items = []
            for (let i = 0; i < 40; i++)
                items.push({ rowIndex: i * 2, rowId: "ux" + i, userText: "问 " + i,
                    assistantText: "答 " + i, running: false })
            rail.items = items
            rail.activeIndex = 39
            wait(60)
            const flick = findChild(rail, "railFlick")
            verify(flick !== null)
            compare(flick.height, 300, "rail viewport constrained to host height")
            compare(flick.contentHeight, 400)
            verify(flick.contentY > 0, "active tick scrolled into viewport: " + flick.contentY)
            const ticks = root.findAll(rail, function(o) {
                return o.objectName === "railTick"
            })
            compare(ticks.length, 40)
            const tickY = ticks[39].mapToItem(rail, 0, 0).y
            verify(tickY >= 0 && tickY + 10 <= rail.height,
                "last tick within rail bounds: y=" + tickY)
            rail.activeIndex = 0
            tryVerify(function() { return flick.contentY === 0 }, 500)
        }
    }
}

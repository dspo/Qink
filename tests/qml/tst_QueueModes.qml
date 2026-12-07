// QueuePanel 行内模式菜单档位用例（评审 M-4 回归）：菜单只留业务
// queue_set_mode 接受的两档（引导/排队）——「打断」是 Composer 发送模式
//（sendWithMode），不是队列改写档位，业务会以 invalid_mode 拒绝并回退。
// 断言面：菜单条目数 = 2、无「打断」文案、条目触发只发 steer|queue。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 480
    height: 360

    QueuePanel {
        id: panel
        width: 400
        expanded: true
        items: [
            { id: "q1", lane: "steering", text: "先跑 lint", mode: "steer" },
            { id: "q2", lane: "follow_up", text: "补充用例", mode: "queue" }
        ]
    }

    SignalSpy {
        id: modeSpy
        target: panel
        signalName: "modeChangeRequested"
    }

    TestCase {
        name: "QueueModeMenu"

        function test_menu_offers_only_steer_and_queue() {
            const menu = findChild(panel, "queueModeMenu")
            verify(menu !== null, "模式菜单在位")
            // 仅两档：引导 / 排队
            compare(menu.count, 2)
            const texts = []
            for (let i = 0; i < menu.count; i++)
                texts.push(menu.itemAt(i).text)
            verify(texts[0].indexOf("引导") >= 0, "第一档 = 引导")
            verify(texts[1].indexOf("排队") >= 0, "第二档 = 排队")
            for (let j = 0; j < texts.length; j++)
                verify(texts[j].indexOf("打断") < 0, "无「打断」死选项")
        }

        function test_row_triggers_emit_valid_modes_only() {
            const menu = findChild(panel, "queueModeMenu")
            verify(menu !== null)
            // 徽标点击开菜单并带上行身份（rowId/rowMode 随开随带）
            const badge = findChild(panel, "queueModeBadge_0")
            verify(badge !== null)
            mouseClick(badge, 5, 5)
            tryVerify(function() { return menu.opened })
            compare(menu.rowId, "q1")
            compare(menu.rowMode, "steer")
            // 当前档位对钩：第一行是 steer → 第一条 checked
            verify(menu.itemAt(0).checked, "当前档位条目带对钩")
            // 触发两档：modeChangeRequested 只发 steer|queue
            modeSpy.clear()
            menu.itemAt(0).triggered()
            compare(modeSpy.count, 1)
            compare(modeSpy.signalArguments[0][0], "q1")
            compare(modeSpy.signalArguments[0][1], "steer")
            menu.itemAt(1).triggered()
            compare(modeSpy.count, 2)
            compare(modeSpy.signalArguments[1][0], "q1")
            compare(modeSpy.signalArguments[1][1], "queue")
        }

        function test_badge_second_row_defaults_queue() {
            const menu = findChild(panel, "queueModeMenu")
            verify(menu !== null)
            const badge = findChild(panel, "queueModeBadge_1")
            verify(badge !== null)
            mouseClick(badge, 5, 5)
            tryVerify(function() { return menu.opened })
            // I-10：行身份同断言——popupModeMenu 取错行时 rowMode 也可能偶合
            compare(menu.rowId, "q2")
            compare(menu.rowMode, "queue")
            verify(menu.itemAt(1).checked, "queue 档对钩在第二档")
            menu.close()
        }
    }

    Component {
        id: budgetPanelComp

        QueuePanel {
            width: 400
        }
    }

    // I-401 芯片预算锚（ThinkingBench queue_chips_contained 断言转 qmltest）：
    // 收起态芯片行不溢面板内宽；长文本多条收折 +N，宽面板全量容纳
    TestCase {
        name: "QueueChipBudget"

        function test_chip_row_contained_and_folds() {
            const p = budgetPanelComp.createObject(root)
            verify(p !== null, "Component exists")
            const long = []
            for (let i = 0; i < 8; i++)
                long.push({ id: "b" + i, lane: "follow_up",
                    text: "这是一条比较长的待发消息文本用于芯片预算断言 " + i })
            p.items = long
            // 窄面板：容不下的收折为 +N（预算实测 glyph/量宽件，非魔数）
            tryVerify(function() { return p.maxChips > 0 && p.maxChips < long.length })
            const row = findChild(p, "queueChipRow")
            verify(row !== null, "Object exists")
            verify(row.width <= p.width - 24 + 1,
                "芯片行不溢面板内宽: rowW=" + row.width + " innerW=" + (p.width - 24))
            const plus = findChild(p, "queuePlusLabel")
            verify(plus !== null, "Object exists")
            verify(plus.visible, "收折尾款 +N 可见")
            // 宽面板：全量容纳，+N 隐没，行宽仍不溢内宽
            p.width = 2400
            tryVerify(function() { return p.maxChips === long.length })
            verify(!plus.visible)
            verify(row.width <= p.width - 24 + 1)
            p.destroy()
        }
    }
}

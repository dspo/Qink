// QueuePanel（pi-app StagingRows 同款）qmltest：
//   行尾动作（引导切换/编辑/立即发送/移除/清空）信号面、暂停徽标、批注摘要、
//   泳道分隔线、拖拽重排（同泳道、钳制、松手 commit 视觉/快照回流复位/400ms 超时、
//   A1 拖拽中快照回流 cancelDrag 无信号）、单条抓柄禁用。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 520
    height: 480

    QueuePanel {
        id: panel
        x: 0
        y: 0
        width: 480
        paused: true
        items: [
            { id: "q1", lane: "steering", text: "先跑 lint", mode: "steer",
              quotes: [{ text: "引用段", comment: "批注一" }] },
            { id: "q2", lane: "follow_up", text: "补充用例", mode: "queue", quotes: [] },
            { id: "q3", lane: "follow_up", text: "再补一条", mode: "queue", quotes: [] }
        ]
    }

    SignalSpy { id: modeSpy; target: panel; signalName: "modeChangeRequested" }
    SignalSpy { id: editSpy; target: panel; signalName: "editRequested" }
    SignalSpy { id: removeSpy; target: panel; signalName: "removeRequested" }
    SignalSpy { id: reorderSpy; target: panel; signalName: "reorderRequested" }
    SignalSpy { id: sendNowSpy; target: panel; signalName: "sendNowRequested" }
    SignalSpy { id: clearSpy; target: panel; signalName: "clearRequested" }

    // 拖拽坐标辅助：rowsColumn 局部 y → 场景 y（updateDrag 走 mapFromItem 反查）
    // Quick Test 的 findChild 是 TestCase 方法：经 tc 传入（root Item 无此方法）。
    function sceneYForRowOffset(tc, yInRows) {
        const rows = tc.findChild(panel, "queueRowsColumn")
        tc.verify(rows !== null)
        return rows.mapToItem(null, 0, yInRows).y
    }

    TestCase {
        name: "QueuePanelFace"
        when: windowShown

        function init() {
            panel.items = [
                { id: "q1", lane: "steering", text: "先跑 lint", mode: "steer",
                  quotes: [{ text: "引用段", comment: "批注一" }] },
                { id: "q2", lane: "follow_up", text: "补充用例", mode: "queue", quotes: [] },
                { id: "q3", lane: "follow_up", text: "再补一条", mode: "queue", quotes: [] }
            ]
            panel.paused = true
            panel.flashIdsJson = "[]"
            panel.cancelDrag()
            modeSpy.clear()
            editSpy.clear()
            removeSpy.clear()
            reorderSpy.clear()
            sendNowSpy.clear()
            clearSpy.clear()
            wait(20)
        }

        function test_paused_first_snapshot_registers_without_flash() {
            panel.paused = true
            panel.items = [{ id: "p1", lane: "follow_up", text: "暂停态条目", mode: "queue", quotes: [] }]
            wait(30)
            compare(panel.flashIdsJson, "[]", "暂停态首帧只登记不闪光")
            panel.paused = false
            panel.items = [
                { id: "p1", lane: "follow_up", text: "暂停态条目", mode: "queue", quotes: [] },
                { id: "p2", lane: "follow_up", text: "新入列条目", mode: "queue", quotes: [] }
            ]
            wait(20)
            verify(QueueReorderLogic.isFlashing(panel.flashIdsJson, "p2"), "运行态新入列闪光")
        }

        function test_clear_and_row_actions_tab_and_keys() {
            const clear = findChild(panel, "queueClearButton")
            verify(clear.activeFocusOnTab, "清空可 Tab 聚焦")
            clear.forceActiveFocus()
            tryVerify(function() { return clear.activeFocus })
            clearSpy.clear()
            keyClick(Qt.Key_Return)
            compare(clearSpy.count, 1, "清空 Enter 触发")

            const toggle = findChild(panel, "queueSteerToggle_0")
            verify(toggle.activeFocusOnTab, "引导开关可 Tab 聚焦")
            toggle.forceActiveFocus()
            tryVerify(function() { return toggle.activeFocus })
            modeSpy.clear()
            keyClick(Qt.Key_Space)
            compare(modeSpy.count, 1, "引导开关 Space 触发")

            const edit = findChild(panel, "queueEditBtn")
            verify(edit.activeFocusOnTab, "编辑可 Tab 聚焦")
            const zap = findChild(panel, "queueSendNowBtn_1")
            verify(zap.activeFocusOnTab, "立即发送可 Tab 聚焦")
            const del = findChild(panel, "queueDeleteBtn")
            verify(del.activeFocusOnTab, "移除可 Tab 聚焦")
        }

        function test_header_badge_and_lane_separator() {
            const badge = findChild(panel, "queuePausedBadge")
            verify(badge !== null && badge.visible, "已暂停徽标可见（!busy && items 非空）")
            panel.paused = false
            compare(badge.visible, false, "paused=false 徽标收起")
            const sep = findChild(panel, "queueLaneSeparator")
            verify(sep !== null && sep.visible, "双泳道非空 → 分隔线可见")
            verify(sep.height <= 2, "分隔线落在 2px 行距内，不占步长")
            compare(panel.rowStride, 34, "行步长仍 32+2")
        }

        function test_quotes_summary_and_rows() {
            const q0 = findChild(panel, "queueQuotes_0")
            verify(q0 !== null && q0.visible, "冻结批注摘要可见")
            verify(q0.text.indexOf("引用段") >= 0 && q0.text.indexOf("批注一") >= 0)
            const q1 = findChild(panel, "queueQuotes_1")
            verify(q1 !== null && !q1.visible, "无批注不显示摘要")
            verify(findChild(panel, "queueRow_0") !== null)
            verify(findChild(panel, "queueRow_2") !== null)
        }

        function test_mode_toggle_emits_only_steer_queue() {
            const t0 = findChild(panel, "queueSteerToggle_0")
            verify(t0 !== null)
            mouseClick(t0, 11, 11)
            compare(modeSpy.count, 1)
            compare(modeSpy.signalArguments[0][0], "q1")
            compare(modeSpy.signalArguments[0][1], "queue")
            const t1 = findChild(panel, "queueSteerToggle_1")
            mouseClick(t1, 11, 11)
            compare(modeSpy.count, 2)
            compare(modeSpy.signalArguments[1][0], "q2")
            compare(modeSpy.signalArguments[1][1], "steer")
        }

        function test_row_actions_emit_signals() {
            const editBtn = findChild(panel, "queueEditBtn")
            verify(editBtn !== null)
            mouseClick(editBtn, 11, 11)
            compare(editSpy.count, 1)
            compare(editSpy.signalArguments[0][0], "q1")
            compare(editSpy.signalArguments[0].length, 1, "编辑移回只带 id（不再带 text）")

            const delBtn = findChild(panel, "queueDeleteBtn")
            verify(delBtn !== null)
            mouseClick(delBtn, 11, 11)
            compare(removeSpy.count, 1)
            compare(removeSpy.signalArguments[0][0], "q1")

            const zap = findChild(panel, "queueSendNowBtn_1")
            verify(zap !== null)
            mouseClick(zap, 11, 11)
            compare(sendNowSpy.count, 1)
            compare(sendNowSpy.signalArguments[0][0], "q2")

            const clear = findChild(panel, "queueClearButton")
            verify(clear !== null)
            mouseClick(clear, 5, 5)
            compare(clearSpy.count, 1)
        }

        function test_drag_reorder_flow_and_snapshot_return() {
            reorderSpy.clear()
            panel.beginDrag("q3", 2)
            compare(panel.dragPhase, "drag")
            // 指针落在第 1 行中心（y=20 附近）→ 目标槽在 q2 之前（同 follow_up 泳道）
            panel.updateDrag(sceneYForRowOffset(this, 20))
            verify(panel.dropChanged, "同泳道前移 = 有效落点")
            compare(panel.dropBeforeId, "q2")
            compare(panel.indicatorIndex, 1)
            const indicator = findChild(panel, "queueDropIndicator")
            verify(indicator !== null && indicator.visible)
            panel.endDrag()
            compare(reorderSpy.count, 1)
            compare(reorderSpy.signalArguments[0][0], "q3")
            compare(reorderSpy.signalArguments[0][1], "q2")
            compare(panel.dragPhase, "commit", "松手保留拖拽视觉至快照回流")
            // 快照回流（items 整表替换）→ 视觉复位
            panel.items = [
                { id: "q1", lane: "steering", text: "先跑 lint", mode: "steer", quotes: [] },
                { id: "q3", lane: "follow_up", text: "再补一条", mode: "queue", quotes: [] },
                { id: "q2", lane: "follow_up", text: "补充用例", mode: "queue", quotes: [] }
            ]
            compare(panel.dragPhase, "idle", "快照回流后拖拽态复位")
            compare(panel.dragging, false)
        }

        function test_drag_commit_timeout_resets() {
            panel.beginDrag("q3", 2)
            panel.updateDrag(sceneYForRowOffset(this, 20))
            panel.endDrag()
            compare(panel.dragPhase, "commit")
            tryVerify(function() { return panel.dragPhase === "idle" }, 900)
            verify(findChild(panel, "queueDropIndicator").visible === false)
        }

        function test_drag_noop_emits_nothing() {
            reorderSpy.clear()
            panel.beginDrag("q2", 1)
            // 原位槽（follow_up 泳道首条与下一条之间；q2 已是首条 → beforeId 指向自身之后无位移）
            panel.updateDrag(sceneYForRowOffset(this, 60))
            panel.endDrag()
            compare(reorderSpy.count, 0, "原位落点不得发 reorderRequested")
            compare(panel.dragPhase, "idle")
        }

        function test_drag_snapshot_change_cancels_without_signal() {
            // A1：拖拽中快照回流 → 一律 cancelDrag，态复位且不发 reorderRequested
            reorderSpy.clear()
            panel.beginDrag("q1", 0)
            panel.updateDrag(sceneYForRowOffset(this, 60))
            compare(panel.dragPhase, "drag")
            panel.items = [
                { id: "q2", lane: "follow_up", text: "补充用例", mode: "queue", quotes: [] },
                { id: "q3", lane: "follow_up", text: "再补一条", mode: "queue", quotes: [] }
            ]
            compare(panel.dragPhase, "idle", "items 替换 → cancelDrag")
            compare(reorderSpy.count, 0, "拖拽中止不发 reorderRequested")
        }

        function test_drag_cross_lane_clamped() {
            panel.items = [
                { id: "q1", lane: "steering", text: "引导一", mode: "steer", quotes: [] },
                { id: "q2", lane: "steering", text: "引导二", mode: "steer", quotes: [] },
                { id: "q3", lane: "follow_up", text: "排队一", mode: "queue", quotes: [] }
            ]
            wait(20)
            reorderSpy.clear()
            panel.beginDrag("q1", 0)
            // 指针拖到 follow_up 区域（y=100）：钳制在 steering 泳道尾（在两泳道边界前）
            panel.updateDrag(sceneYForRowOffset(this, 100))
            verify(panel.dropChanged)
            compare(panel.dropBeforeId, "")
            compare(panel.indicatorIndex, 2, "steering 泳道尾（下一泳道首行前）")
            panel.endDrag()
            compare(reorderSpy.count, 1)
            compare(reorderSpy.signalArguments[0][1], "")
        }
    }

    Component {
        id: oneItemPanelComp

        QueuePanel {
            width: 400
            items: [{ id: "solo", lane: "follow_up", text: "单条", mode: "queue", quotes: [] }]
        }
    }

    TestCase {
        name: "QueueSingleItem"
        when: windowShown

        function test_grip_disabled_for_single_item() {
            const p = oneItemPanelComp.createObject(root)
            verify(p !== null)
            wait(20)
            const grip = findChild(p, "queueGrip_0")
            verify(grip !== null)
            compare(grip.enabled, false, "单条队列抓柄禁用")
            p.destroy()
        }
    }
}

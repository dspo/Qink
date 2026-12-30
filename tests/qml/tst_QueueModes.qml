// QueuePanel（pi-app StagingRows 同款）qmltest：数据面直绑 PianoInboxModel
//（piano-harness/mock/queue.json 录制回放，无 sidecar 进程）。
//   行投影（submissionId/mode/text/hasImages）、引导开关信号面（steer↔followUp）、
//   编辑/立即发送/移除/清空信号、暂停徽标、泳道分隔线、拖拽重排（同泳道、钳制、
//   松手 commit 视觉/模型回流复位/400ms 超时、拖拽中模型回流 cancelDrag 无信号）、
//   单条抓柄禁用、入列闪光（paused 不闪）。
// 收件箱行源：queue 录制事件 0–4（busy + steer/steer/followUp/followUp 四行，
// id 12–15）；drain 事件未回放，行集确定性成立。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 520
    height: 480

    readonly property url queueRecording: Qt.resolvedUrl("../../piano-harness/mock/queue.json")

    // 回放会话：事件 0–4 后 busy 在场、收件箱 4 行（12/13 steer；14/15 followUp）
    function queuedConversation() {
        const conv = PianoReplay.load(root.queueRecording, root)
        for (let i = 0; i < 5; i++)
            conv.replayStep()
        return conv
    }

    property PianoConversation conversation: null

    QueuePanel {
        id: panel
        x: 0
        y: 0
        width: 480
        inbox: root.conversation !== null ? root.conversation.inbox : null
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
            // 先复位面板态再装填会话：装填触发的入列闪光不被 init 覆写
            panel.paused = false
            panel.flashIdsJson = "[]"
            panel.cancelDrag()
            modeSpy.clear()
            editSpy.clear()
            removeSpy.clear()
            reorderSpy.clear()
            sendNowSpy.clear()
            clearSpy.clear()
            root.conversation = queuedConversation()
            verify(root.conversation !== null, "回放会话装配")
            compare(root.conversation.inbox.count, 4, "收件箱 4 行")
            wait(20)
        }

        function cleanup() {
            root.conversation = null
        }

        function test_rows_bound_to_inbox_model() {
            verify(findChild(panel, "queueRow_0") !== null)
            verify(findChild(panel, "queueRow_3") !== null)
            const text0 = findChild(panel, "queueRow_0")
            verify(text0.height > 0)
            compare(panel.items.length, 4, "面板行数 = inbox 行数")
            compare(String(panel.items[0].id), "12", "submissionId 原样为行 id")
            compare(String(panel.items[0].mode), "steer")
            compare(String(panel.items[2].mode), "followUp")
        }

        // 多行暂存消息的行面是单行预览（换行折成空格）：回归——原样绑定时 NoWrap
        // 不压显式换行，第二行会画到相邻行上
        function test_multiline_row_text_is_single_line_preview() {
            root.conversation.handleFrame({ event: "view", ops: [
                ["p", ["docs", "pi.inbox", "items"], 1, 0,
                    [{ id: 99, mode: "steer", content: "第一行\n第二行" }]]] })
            wait(20)
            compare(String(panel.items[1].id), "99", "暂存行换成多行条目")
            const face = findChild(panel, "queueRowText_1")
            verify(face !== null, "行面 Text 在场")
            compare(face.text, "第一行 第二行", "换行折成空格的单行预览")
            compare(face.lineCount, 1)
            verify(face.height <= panel.rowStride, "行面高度不超行步长")
        }

        function test_paused_badge_and_lane_separator() {
            panel.paused = true
            const badge = findChild(panel, "queuePausedBadge")
            verify(badge !== null && badge.visible, "已暂停徽标可见（paused 入参）")
            panel.paused = false
            compare(badge.visible, false, "paused=false 徽标收起")
            const sep = findChild(panel, "queueLaneSeparator")
            verify(sep !== null && sep.visible, "两泳道非空 → 分隔线可见")
            verify(sep.height <= 2, "分隔线落在 2px 行距内，不占步长")
            compare(panel.rowStride, 34, "行步长仍 32+2")
            compare(panel.laneBoundary, 2, "steer 两行在前，followUp 从 index 2 起")
        }

        function test_paused_binding_suppresses_flash() {
            root.conversation = null
            wait(20)
            panel.paused = true
            panel.flashIdsJson = "[]" // 清上一拍闪光残态，观察本拍装填
            root.conversation = queuedConversation()
            wait(30)
            compare(panel.flashIdsJson, "[]", "暂停态首次装填只登记不闪光")
            panel.paused = false
            wait(20)
            compare(panel.flashIdsJson, "[]", "无新入列不闪光")
        }

        function test_fresh_rows_flash_when_running() {
            tryVerify(function() { return panel.flashIdsJson !== "[]" }, 500,
                      "运行态新装填行入列闪光")
            verify(QueueReorderLogic.isFlashing(panel.flashIdsJson, "12"))
            tryVerify(function() { return panel.flashIdsJson === "[]" }, 2000,
                      "600ms 后闪光集清空")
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

        function test_mode_toggle_emits_durable_words() {
            const t0 = findChild(panel, "queueSteerToggle_0")
            verify(t0 !== null)
            mouseClick(t0, 11, 11)
            compare(modeSpy.count, 1)
            compare(modeSpy.signalArguments[0][0], "12", "行 id = submissionId")
            compare(modeSpy.signalArguments[0][1], "followUp", "steer 行开关 → followUp")
            const t2 = findChild(panel, "queueSteerToggle_2")
            mouseClick(t2, 11, 11)
            compare(modeSpy.count, 2)
            compare(modeSpy.signalArguments[1][0], "14")
            compare(modeSpy.signalArguments[1][1], "steer", "followUp 行开关 → steer")
        }

        function test_mode_toggle_updates_bound_rows_after_view() {
            const t2 = findChild(panel, "queueSteerToggle_2")
            verify(t2 !== null && !t2.active)
            mouseClick(t2, 11, 11)
            compare(modeSpy.signalArguments[0][1], "steer")
            root.conversation.handleFrame({ event: "view", ops: [
                ["s", ["docs", "pi.inbox", "items", 2, "mode"], "steer"]
            ] })
            tryVerify(function() { return String(panel.items[2].mode) === "steer" })
            const updated = findChild(panel, "queueSteerToggle_2")
            tryVerify(function() { return updated !== null && updated.active })
            verify(updated.active, "点击后服务端模式回流更新绑定行与高亮")
        }

        function test_row_return_confirms_send() {
            panel.focusHead("12")
            tryVerify(function() { return findChild(panel, "queueRow_0").activeFocus })
            sendNowSpy.clear()
            modeSpy.clear()
            keyClick(Qt.Key_Return)
            compare(sendNowSpy.count, 1, "行焦点 Enter 保留确认发送/引导语义")
            compare(sendNowSpy.signalArguments[0][0], "12")
            compare(modeSpy.count, 0, "行焦点 Enter 不改模式开关")
        }

        function test_row_actions_emit_signals() {
            const editBtn = findChild(panel, "queueEditBtn")
            verify(editBtn !== null)
            mouseClick(editBtn, 11, 11)
            compare(editSpy.count, 1)
            compare(editSpy.signalArguments[0][0], "12", "编辑移回只带 id")

            const delBtn = findChild(panel, "queueDeleteBtn")
            verify(delBtn !== null)
            mouseClick(delBtn, 11, 11)
            compare(removeSpy.count, 1)
            compare(removeSpy.signalArguments[0][0], "12")

            const zap = findChild(panel, "queueSendNowBtn_1")
            verify(zap !== null)
            mouseClick(zap, 11, 11)
            compare(sendNowSpy.count, 1)
            compare(sendNowSpy.signalArguments[0][0], "13")

            const clear = findChild(panel, "queueClearButton")
            verify(clear !== null)
            mouseClick(clear, 5, 5)
            compare(clearSpy.count, 1)
        }

        function test_drag_reorder_flow_and_model_return() {
            reorderSpy.clear()
            panel.beginDrag("15", 3)
            compare(panel.dragPhase, "drag")
            // 指针落在第 1 行中心（y=20 附近）→ 目标槽钳制在 followUp 泳道首（14 之前）
            panel.updateDrag(sceneYForRowOffset(this, 20))
            verify(panel.dropChanged, "同泳道前移 = 有效落点")
            compare(panel.dropBeforeId, "14")
            compare(panel.indicatorIndex, 2)
            const indicator = findChild(panel, "queueDropIndicator")
            verify(indicator !== null && indicator.visible)
            panel.endDrag()
            compare(reorderSpy.count, 1)
            compare(reorderSpy.signalArguments[0][0], "15")
            compare(reorderSpy.signalArguments[0][1], "14")
            compare(panel.dragPhase, "commit", "松手保留拖拽视觉至模型回流")
            // 模型回流（回放一条 drain 事件使行集变化）→ 视觉复位
            root.conversation.replayStep()
            compare(panel.dragPhase, "idle", "模型回流后拖拽态复位")
            compare(panel.dragging, false)
        }

        function test_drag_commit_timeout_resets() {
            panel.beginDrag("15", 3)
            panel.updateDrag(sceneYForRowOffset(this, 20))
            panel.endDrag()
            compare(panel.dragPhase, "commit")
            tryVerify(function() { return panel.dragPhase === "idle" }, 900)
            verify(findChild(panel, "queueDropIndicator").visible === false)
        }

        function test_drag_noop_emits_nothing() {
            reorderSpy.clear()
            panel.beginDrag("15", 3)
            // 原位槽（自身槽位）：beforeId 指向自身 → 无位移
            panel.updateDrag(sceneYForRowOffset(this, 20 + 3 * 34))
            panel.endDrag()
            compare(reorderSpy.count, 0, "原位落点不得发 reorderRequested")
            compare(panel.dragPhase, "idle")
        }

        function test_drag_snapshot_change_cancels_without_signal() {
            // A1：拖拽中模型回流 → 一律 cancelDrag，态复位且不发 reorderRequested
            reorderSpy.clear()
            panel.beginDrag("12", 0)
            panel.updateDrag(sceneYForRowOffset(this, 60))
            compare(panel.dragPhase, "drag")
            root.conversation.replayStep() // drain 事件：行集变化
            compare(panel.dragPhase, "idle", "模型回流 → cancelDrag")
            compare(reorderSpy.count, 0, "拖拽中止不发 reorderRequested")
        }

        function test_drag_cross_lane_clamped() {
            reorderSpy.clear()
            panel.beginDrag("12", 0)
            // 指针拖到 followUp 区域（第 4 行中心）：钳制在 steering 泳道尾（13 之后）。
            // 泳道尾锚到下一泳道首行（move 协议的空 beforeId = 追加队尾，会越过泳道）
            panel.updateDrag(sceneYForRowOffset(this, 20 + 3 * 34))
            verify(panel.dropChanged)
            compare(panel.dropBeforeId, "14", "steering 泳道尾锚到 followUp 首行")
            compare(panel.indicatorIndex, 2, "指示线在 followUp 首行前")
            panel.endDrag()
            compare(reorderSpy.count, 1)
            compare(reorderSpy.signalArguments[0][0], "12")
            compare(reorderSpy.signalArguments[0][1], "14")
        }

        function test_keyboard_step_move() {
            reorderSpy.clear()
            panel.stepMove("12", 1)
            compare(reorderSpy.count, 1, "键盘下移上抛 reorderRequested")
            compare(reorderSpy.signalArguments[0][0], "12")
            compare(reorderSpy.signalArguments[0][1], "14", "下移到泳道尾 = 锚到 followUp 首行")
            reorderSpy.clear()
            panel.stepMove("12", -1)
            compare(reorderSpy.count, 0, "队首上移不可动（beforeId 等自身）")
        }
    }

    Component {
        id: emptyPanelComp

        QueuePanel {
            width: 400
        }
    }

    TestCase {
        name: "QueueEmptyPanel"
        when: windowShown

        function test_empty_panel_has_no_rows() {
            const p = emptyPanelComp.createObject(root)
            verify(p !== null)
            wait(20)
            compare(p.items.length, 0, "无 inbox → 无行")
            compare(p.implicitHeight, p.headerHeight + Theme.space1 * 2, "空面板只剩头部")
            verify(findChild(p, "queuePausedBadge") !== null)
            compare(findChild(p, "queuePausedBadge").visible, false)
            p.destroy()
        }
    }

    Component {
        id: singleRowPanelComp

        QueuePanel {
            width: 400
            paused: false
        }
    }

    TestCase {
        name: "QueueSingleItem"
        when: windowShown

        function test_grip_disabled_for_single_item() {
            const conv = PianoReplay.load(root.queueRecording, root)
            conv.replayStep() // busy
            conv.replayStep() // 收件箱 1 行（12）
            compare(conv.inbox.count, 1)
            const p = singleRowPanelComp.createObject(root, { inbox: conv.inbox })
            verify(p !== null)
            wait(20)
            const grip = findChild(p, "queueGrip_0")
            verify(grip !== null)
            compare(grip.enabled, false, "单条队列抓柄禁用")
            p.destroy()
        }
    }
}

// QueuePanel write 泳道（A4）qmltest：mode "write"（上下文写入：排队的 pi.reset /
// 压缩摘要等 entry 写入）入第三泳道——行文 = 摘要否则 kind 标签、仅「移除」钮、
// 不可拖拽/不可点击编辑、泳道分隔线、泳道尾锚到下一泳道首行（不越过 write 行）、
// 仅 write 行的队列、计数含 write 行。
// 收件箱行源：queue 录制事件 0–4（busy + 12/13 steer、14/15 followUp），write 行
// 经 handleFrame 视图 op 追加（id 99，裸 write 项无 content/entry）。
// 裸 write 项（无 entry）的 entryKind / summary 角色为空，行文回落泳道标签「写入」；
// 带 entry 的 write 项（排队的 pi.reset）经 EntryKindRole / SummaryRole 出 kind 与
// handoff 摘要（C++ PianoInboxModel 落地，见下方 test_write_row_with_reset_entry）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 520
    height: 480

    readonly property url queueRecording: Qt.resolvedUrl("../../piano-harness/mock/queue.json")

    // 回放会话：事件 0–4 后 busy 在场、收件箱 4 行（12/13 steer；14/15 followUp），
    // 再追加 write 行 99 → 平面序 [12, 13, 14, 15, 99]
    function queuedConversation() {
        const conv = PianoReplay.load(root.queueRecording, root)
        for (let i = 0; i < 5; i++)
            conv.replayStep()
        conv.handleFrame({ event: "view", ops: [
            ["p", ["docs", "pi.inbox", "items"], 4, 0,
                [{ id: 99, mode: "write" }]]] })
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

    // 拖拽坐标辅助：rowsColumn 局部 y → 场景 y（updateDrag 走 mapFromItem 反查）
    function sceneYForRowOffset(tc, yInRows) {
        const rows = tc.findChild(panel, "queueRowsColumn")
        tc.verify(rows !== null)
        return rows.mapToItem(null, 0, yInRows).y
    }

    TestCase {
        name: "QueueWriteLane"
        when: windowShown

        function init() {
            panel.paused = false
            panel.flashIdsJson = "[]"
            panel.cancelDrag()
            modeSpy.clear()
            editSpy.clear()
            removeSpy.clear()
            reorderSpy.clear()
            root.conversation = queuedConversation()
            verify(root.conversation !== null, "回放会话装配")
            compare(root.conversation.inbox.count, 5, "收件箱 5 行（4 文本 + 1 write）")
            wait(20)
        }

        function cleanup() {
            root.conversation = null
        }

        function test_write_row_joins_third_lane() {
            compare(panel.items.length, 5, "计数含 write 行")
            compare(String(panel.items[4].id), "99", "write 行 id 原样")
            compare(String(panel.items[4].lane), "write", "write 行独立泳道")
            compare(String(panel.items[0].lane), "steering", "steer 泳道不变")
            compare(String(panel.items[2].lane), "follow_up", "followUp 泳道不变")
            compare(panel.writeLaneStart, 4, "write 泳道首行平面 index")
            const writeSep = findChild(panel, "queueWriteLaneSeparator")
            verify(writeSep !== null && writeSep.visible, "write 泳道分隔线可见")
            compare(writeSep.y, 4 * 34 - 1, "分隔线画在 write 首行之前")
            const steerSep = findChild(panel, "queueLaneSeparator")
            verify(steerSep !== null && steerSep.visible, "steer|followUp 分隔线仍可见")
            compare(steerSep.y, 2 * 34 - 1, "steer|followUp 分隔线位置不变")
            verify(findChild(panel, "queueRow_4") !== null, "write 行已渲染")
        }

        // 当前构建无 entryKind/summary 角色与 Q_INVOKABLE：守卫路径行文回落「写入」
        function test_write_row_text_falls_back_to_lane_label() {
            compare(String(panel.items[4].entryKind), "", "裸 write 项无 entry → kind 空")
            compare(String(panel.items[4].summary), "", "summary 空")
            const face = findChild(panel, "queueRowText_4")
            verify(face !== null, "write 行面 Text 在场")
            compare(face.text, "写入", "行文回落泳道标签")
            compare(face.lineCount, 1)
        }

        // 带真实 pi.reset 条目的 write 行：kind 标签 + handoff 摘要（角色与 Q_INVOKABLE 两路）
        function test_write_row_with_reset_entry() {
            const conv = root.conversation
            conv.handleFrame({ event: "view", ops: [
                ["p", ["docs", "pi.inbox", "items"], 4, 1,
                    [{ id: 100, mode: "write", entry: { kind: "pi.reset", head: "self",
                        model: [{ role: "user", content: "收尾便签：接下来做 B" }] } }]]] })
            wait(20)
            compare(panel.items.length, 5, "write 行替换")
            compare(String(panel.items[4].id), "100")
            compare(String(panel.items[4].entryKind), "pi.reset", "entryKind 角色")
            compare(String(panel.items[4].summary), "收尾便签：接下来做 B", "summary 角色")
            compare(conv.inbox.entryKindOf("100"), "pi.reset", "entryKindOf")
            compare(conv.inbox.summaryOf("100"), "收尾便签：接下来做 B", "summaryOf")
            compare(findChild(panel, "queueRowText_4").text, "收尾便签：接下来做 B", "行文 = 摘要")
        }

        function test_write_row_only_remove_action() {
            const row4 = findChild(panel, "queueRow_4")
            verify(row4 !== null)
            const toggle = findChild(row4, "queueSteerToggle_4")
            verify(toggle !== null && !toggle.visible, "write 行引导开关隐藏")
            const zap = findChild(row4, "queueSendNowBtn_4")
            verify(zap !== null && !zap.visible, "write 行立即发送隐藏")
            const edit = findChild(row4, "queueEditBtn")
            verify(edit !== null && !edit.visible, "write 行编辑隐藏")
            const del = findChild(row4, "queueDeleteBtn")
            verify(del !== null && del.visible, "write 行仅移除在场")
            // 文本行照旧有全动作（write 泳道不影响前两泳道）
            verify(findChild(panel, "queueSteerToggle_0").visible, "steer 行引导开关仍在")
            verify(findChild(panel, "queueSendNowBtn_1").visible, "followUp 行立即发送仍在")
        }

        function test_write_row_no_drag_no_edit_click() {
            const row4 = findChild(panel, "queueRow_4")
            verify(row4 !== null)
            const grip = findChild(row4, "queueGrip_4")
            verify(grip !== null && !grip.enabled, "write 行抓柄禁用（不可拖拽）")
            mouseClick(row4, 60, 16, Qt.LeftButton)  // 正文区
            mouseClick(row4, 440, 16, Qt.LeftButton) // 行尾钮区（引导开关位）
            wait(20)
            compare(editSpy.count, 0, "write 行正文点击不发编辑")
            compare(modeSpy.count, 0, "write 行行尾点击不发引导开关")
            const del = findChild(row4, "queueDeleteBtn")
            verify(del !== null)
            mouseClick(del, 11, 11)
            compare(removeSpy.count, 1, "write 行移除可用")
            compare(removeSpy.signalArguments[0][0], "99")
        }

        // 泳道尾一律锚到首个更高秩泳道行之前（move 协议的空 beforeId = 追加队尾）：
        // follow_up 尾 → 首条 write 行；steering 尾 → follow_up 首行；列表真尾才是空
        function test_reorder_lane_tail_anchors_next_lane() {
            reorderSpy.clear()
            // 拖 15（follow_up 尾行）到 write 行之后：锚到首条 write 行
            panel.beginDrag("15", 3)
            panel.updateDrag(sceneYForRowOffset(this, 5 * 34))
            compare(panel.dropBeforeId, "99", "follow_up 泳道尾落点锚到首条 write 行")
            compare(panel.indicatorIndex, 4, "指示线画在 write 行前")
            panel.endDrag()
            compare(reorderSpy.count, 0, "15 本就在 follow_up 尾（write 前）：锚点与原位一致，不发命令")
            // 键盘下移同理 no-op
            panel.stepMove("15", 1)
            compare(reorderSpy.count, 0, "键盘下移已在泳道尾：no-op")
            // 14 下移一格 = 落到 15 之前 = write 之前
            panel.stepMove("14", 1)
            compare(reorderSpy.count, 1)
            compare(reorderSpy.signalArguments[0][1], "99", "follow_up 内下移到尾锚到首条 write 行")
            // 12（steering 首行）下移 = steering 泳道尾 → 锚到 follow_up 首行（14）
            panel.stepMove("12", 1)
            compare(reorderSpy.count, 2)
            compare(reorderSpy.signalArguments[1][1], "14", "steering 泳道尾锚到 follow_up 首行")
            // 无 write 行时 follow_up 尾 = 列表真尾 → 空 beforeId
            root.conversation.handleFrame({ event: "view", ops: [
                ["p", ["docs", "pi.inbox", "items"], 4, 1, []] ] })
            wait(20)
            compare(panel.items.length, 4, "write 行移除")
            // 14 现为 follow_up 尾 = 列表真尾 → 空 beforeId
            panel.stepMove("14", 1)
            compare(reorderSpy.count, 3)
            compare(reorderSpy.signalArguments[2][1], "", "无 write 行 → follow_up 尾即列表尾（空）")
        }

        function test_write_only_queue() {
            root.conversation.handleFrame({ event: "view", ops: [
                ["p", ["docs", "pi.inbox", "items"], 0, 5,
                    [{ id: 99, mode: "write" }]]] })
            wait(20)
            compare(panel.items.length, 1, "仅 write 行的队列")
            compare(panel.writeLaneStart, -1, "write 行顶队首（前面无更低秩泳道，不画分隔线）")
            compare(findChild(panel, "queueWriteLaneSeparator").visible, false,
                    "write 行顶队首 → write 分隔线收起")
            compare(findChild(panel, "queueLaneSeparator").visible, false,
                    "无 steer|followUp 交界 → 分隔线收起")
            compare(findChild(panel, "queueRowText_0").text, "写入", "行文回落泳道标签")
            compare(findChild(panel, "queueGrip_0").enabled, false, "write 行抓柄禁用")
            const del = findChild(findChild(panel, "queueRow_0"), "queueDeleteBtn")
            verify(del !== null && del.visible)
            mouseClick(del, 11, 11)
            compare(removeSpy.count, 1)
            compare(removeSpy.signalArguments[0][0], "99")
        }
    }
}

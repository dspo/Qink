// ToolCard 子代理泳道回归（Piano 二期 #2）：details.kind === "subagent"（无
// details 按工具名兜底）走紧凑摘要行「子代理 · 标题 · 状态」——整行是动作入口
//（点击 / Enter / Space 同义，直开子会话只读页签），不渲染通用输入/输出展开体
//（子代理 prompt 不整段铺开）。状态由 ref.status 与 details.status 合成
//（运行中 / 完成 / 失败 / 中止，unanswered 并入中止）；数值 conversationId
// 出十进制串。直开意图在 TranscriptView 冒泡（forkRequested 同款管道）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 760
    height: 620

    function loadMock(name) {
        return PianoReplay.load(Qt.resolvedUrl("../../piano-harness/mock/" + name + ".json"),
            root)
    }

    // 手工会话：assistant 挂 subagent toolCall 块，tool-result 携 details 契约面
    //（status: done）。注意 conversationId 是数值（线契约 number → 十进制串）
    function pushSubagentDone(conv) {
        conv.handleFrame({ event: "view", value: {
            conversation: {}, docs: {},
            entries: [
                { id: 1, kind: "pi.user", model: [{ role: "user", content: "派子代理探一下工程结构" }] },
                { id: 2, kind: "pi.assistant", model: [{ role: "assistant",
                    content: [
                        { type: "toolCall", id: "s1", name: "subagent",
                          arguments: { title: "探索工程结构", prompt: "把 src/backend 的分层摸清楚" } }
                    ],
                    stopReason: "toolUse" }] },
                { id: 3, kind: "pi.tool-result", model: [{ role: "toolResult",
                    toolCallId: "s1", toolName: "subagent", content: [], isError: false,
                    details: { kind: "subagent", conversationId: 425201,
                        title: "探索工程结构", status: "done", durationMs: 4211, usage: {} } }] }
            ] } })
    }

    // 手工会话：运行中槽位（pi.live.tools）先推 running details，结果未到
    function pushSubagentRunning(conv) {
        conv.handleFrame({ event: "view", value: {
            conversation: {},
            docs: { "pi.live": { tools: [
                { callId: "s2", status: "running",
                  details: { kind: "subagent", conversationId: 425202,
                      title: "分析依赖", status: "running" } }
            ] } },
            entries: [
                { id: 4, kind: "pi.assistant", model: [{ role: "assistant",
                    content: [
                        { type: "toolCall", id: "s2", name: "subagent",
                          arguments: { title: "分析依赖", prompt: "列出第三方依赖" } }
                    ],
                    stopReason: "toolUse" }] }
            ] } })
    }

    // 手工会话：四个终态（done / error+isError / aborted / unanswered）
    function pushSubagentMatrix(conv) {
        conv.handleFrame({ event: "view", value: {
            conversation: {}, docs: {},
            entries: [
                { id: 5, kind: "pi.assistant", model: [{ role: "assistant",
                    content: [
                        { type: "toolCall", id: "m1", name: "subagent", arguments: { title: "甲" } },
                        { type: "toolCall", id: "m2", name: "subagent", arguments: { title: "乙" } },
                        { type: "toolCall", id: "m3", name: "subagent", arguments: { title: "丙" } },
                        { type: "toolCall", id: "m4", name: "subagent", arguments: { title: "丁" } }
                    ],
                    stopReason: "toolUse" }] },
                { id: 6, kind: "pi.tool-result", model: [{ role: "toolResult",
                    toolCallId: "m1", content: [], isError: false,
                    details: { kind: "subagent", conversationId: 1, title: "甲", status: "done" } }] },
                { id: 7, kind: "pi.tool-result", model: [{ role: "toolResult",
                    toolCallId: "m2", content: [], isError: true,
                    details: { kind: "subagent", conversationId: 2, title: "乙", status: "error" } }] },
                { id: 8, kind: "pi.tool-result", model: [{ role: "toolResult",
                    toolCallId: "m3", content: [], isError: false,
                    details: { kind: "subagent", conversationId: 3, title: "丙", status: "aborted" } }] },
                { id: 9, kind: "pi.tool-result", model: [{ role: "toolResult",
                    toolCallId: "m4", content: [], isError: false,
                    details: { kind: "subagent", conversationId: 4, title: "丁", status: "unanswered" } }] }
            ] } })
    }

    Component {
        id: cardComp

        ToolCard { width: 400 }
    }

    // 每用例自建卡（直连手工 conversation.toolCalls），用毕销毁
    function makeCard(conv, callId) {
        const c = cardComp.createObject(root, { toolModel: conv.toolCalls, callId: callId })
        if (c === null)
            throw new Error("card create failed")
        return c
    }

    // 深度子件扫描（qmltest findChild 只认 objectName；摘要 MouseArea 无名）
    function findAll(obj, pred, acc) {
        const out = acc || []
        if (pred(obj))
            out.push(obj)
        for (let i = 0; i < obj.children.length; i++)
            findAll(obj.children[i], pred, out)
        return out
    }

    function textIn(item, needle) {
        const texts = findAll(item, function(o) { return o instanceof Text })
        for (let i = 0; i < texts.length; i++) {
            if (String(texts[i].text).indexOf(needle) >= 0)
                return true
        }
        return false
    }

    // 手工会话：三条工具调用分别处于运行中（槽位 running）/ 成功 / 失败，
    // 用于状态图标与右侧状态文案回归。
    function pushToolStates(conv) {
        conv.handleFrame({ event: "view", value: {
            conversation: {},
            docs: { "pi.live": { tools: [{ callId: "run1", status: "running" }] } },
            entries: [
                { id: 1, kind: "pi.assistant", model: [{ role: "assistant",
                    content: [
                        { type: "toolCall", id: "run1", name: "bash",
                          arguments: { command: "sleep 1" } },
                        { type: "toolCall", id: "ok1", name: "read",
                          arguments: { path: "/tmp/a.txt" } },
                        { type: "toolCall", id: "bad1", name: "bash",
                          arguments: { command: "false" } },
                        { type: "toolCall", id: "argerr1", name: "write",
                          arguments: {},
                          argumentsError: "JSON Parse error: Unterminated string\n\nReceived arguments:\n{\"path\": \"/tmp/a.html\"" }
                    ],
                    stopReason: "toolUse" }] },
                { id: 2, kind: "pi.tool-result", model: [{ role: "toolResult",
                    toolCallId: "ok1", toolName: "read", content: [], isError: false }] },
                { id: 3, kind: "pi.tool-result", model: [{ role: "toolResult",
                    toolCallId: "bad1", toolName: "bash", content: [], isError: true }] }
            ] } })
    }

    Component {
        id: viewComp

        TranscriptView {
            width: 760
            height: 620
        }
    }

    function makeView(conv) {
        const v = viewComp.createObject(root, { conversation: conv })
        if (v === null)
            throw new Error("view create failed")
        v.listView.forceLayout()
        return v
    }

    TestCase {
        name: "SubagentCardDone"
        when: windowShown

        property var conv: null
        property var card: null

        SignalSpy { id: openSpy; signalName: "subagentOpenRequested" }

        function init() {
            conv = root.loadMock("chat")
            verify(conv !== null)
            root.pushSubagentDone(conv)
            compare(conv.toolCalls.count, 1, "subagent 调用成行")
            card = root.makeCard(conv, "s1")
        }

        function cleanup() {
            openSpy.target = null
            if (card !== null) card.destroy()
            card = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_lane_summary_and_id_string() {
            verify(card.subagentLane, "details.kind === subagent 进泳道")
            compare(card.subagentConversationId, "425201", "数值 id 出十进制串")
            compare(card.subagentSummary, "子代理 · 探索工程结构 · 完成")
            const face = findChild(card, "toolCardSummary")
            verify(face !== null, "摘要 Text 在场")
            compare(face.text, "子代理 · 探索工程结构 · 完成")
            verify(card.kindIcon === "bot", "子代理种类 icon")
        }

        function test_no_expand_body_no_prompt() {
            compare(card.expanded, false, "泳道卡不进展开态")
            compare(card.height, 24, "紧凑摘要行：无页脚无展开体")
            verify(!root.textIn(card, "把 src/backend 的分层摸清楚"),
                "prompt 不整段铺开")
            const bodyLoader = findChild(card, "toolCardBody")
            verify(bodyLoader !== null)
            compare(bodyLoader.active, false, "通用输入/输出展开体不激活")
        }

        function test_click_emits_open_intent() {
            openSpy.target = card
            openSpy.clear()
            mouseClick(card, card.width / 2, 12)
            compare(openSpy.count, 1, "整行点击上抛直开意图")
            compare(openSpy.signalArguments[0][0], "425201", "意图携带 conversationId 十进制串")
            compare(card.expanded, false, "点击不翻展开态")
        }

        function test_keyboard_activation() {
            openSpy.target = card
            openSpy.clear()
            const row = root.findAll(card, function(o) { return o instanceof MouseArea })[0]
            verify(row !== null, "摘要行 MouseArea 在场")
            row.forceActiveFocus()
            keyClick(Qt.Key_Return)
            compare(openSpy.count, 1, "Enter 直开（键道与点击同义）")
            keyClick(Qt.Key_Space)
            compare(openSpy.count, 2, "Space 直开")
        }
    }

    TestCase {
        name: "SubagentCardRunning"
        when: windowShown

        property var conv: null
        property var card: null

        function init() {
            conv = root.loadMock("chat")
            verify(conv !== null)
            root.pushSubagentRunning(conv)
            card = root.makeCard(conv, "s2")
        }

        function cleanup() {
            if (card !== null) card.destroy()
            card = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_running_label_from_live_slot() {
            compare(conv.toolCalls.count, 1, "运行中槽位在已有调用行上增强")
            verify(card.subagentLane)
            compare(card.subagentStatusLabel, "运行中", "槽位 running details → 运行中")
            compare(card.subagentSummary, "子代理 · 分析依赖 · 运行中")
            compare(card.subagentConversationId, "425202")
        }
    }

    TestCase {
        name: "SubagentCardStatusMatrix"
        when: windowShown

        property var conv: null

        function init() {
            conv = root.loadMock("chat")
            verify(conv !== null)
            root.pushSubagentMatrix(conv)
        }

        function cleanup() {
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_terminal_status_labels() {
            compare(conv.toolCalls.count, 4)
            const done = root.makeCard(conv, "m1")
            const failed = root.makeCard(conv, "m2")
            const aborted = root.makeCard(conv, "m3")
            const unanswered = root.makeCard(conv, "m4")
            compare(done.subagentStatusLabel, "完成", "details.status done → 完成")
            compare(failed.subagentStatusLabel, "失败", "details.status error → 失败")
            compare(aborted.subagentStatusLabel, "中止", "details.status aborted → 中止")
            compare(unanswered.subagentStatusLabel, "中止", "unanswered 并入中止")
            verify(failed.ref.isError, "error 结果 isError 位随行")
            done.destroy()
            failed.destroy()
            aborted.destroy()
            unanswered.destroy()
        }
    }

    TestCase {
        name: "SubagentCardFallback"
        when: windowShown

        property var conv: null
        property var card: null

        SignalSpy { id: fallbackSpy; signalName: "subagentOpenRequested" }

        function init() {
            conv = root.loadMock("chat")
            verify(conv !== null)
            // 只有 toolCall 块（details 未推：slot/result 都不在）——工具名兜底进泳道，
            // 状态落「等待」，无 conversationId 时直开意图不发射
            conv.handleFrame({ event: "view", value: {
                conversation: {}, docs: {},
                entries: [
                    { id: 10, kind: "pi.assistant", model: [{ role: "assistant",
                        content: [
                            { type: "toolCall", id: "s9", name: "subagent",
                              arguments: { title: "兜底", prompt: "…" } }
                        ],
                        stopReason: "toolUse" }] }
                ] } })
            compare(conv.toolCalls.count, 1)
            card = root.makeCard(conv, "s9")
        }

        function cleanup() {
            fallbackSpy.target = null
            if (card !== null) card.destroy()
            card = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_no_details_falls_back_to_name_lane() {
            verify(card.subagentLane, "工具名 subagent 兜底进泳道")
            compare(card.subagentStatusLabel, "等待")
            compare(card.subagentConversationId, "")
            fallbackSpy.target = card
            fallbackSpy.clear()
            mouseClick(card, card.width / 2, 12)
            compare(fallbackSpy.count, 0, "无 conversationId 不上抛直开意图")
        }
    }

    TestCase {
        name: "ToolCardStatusGlyphs"
        when: windowShown

        property var conv: null

        function init() {
            conv = root.loadMock("chat")
            verify(conv !== null)
            root.pushToolStates(conv)
            compare(conv.toolCalls.count, 4, "四条工具调用成行")
        }

        function cleanup() {
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_running_uses_blue_loader_circle() {
            const card = root.makeCard(conv, "run1")
            verify(card.running, "槽位 running 且无结果 → 运行中")
            const icon = findChild(card, "toolCardStatusIcon")
            const spinner = findChild(card, "toolCardSpinner")
            verify(icon !== null && spinner !== null, "状态图标/spinner 探针在场")
            compare(icon.visible, false, "运行中不显终态图标")
            compare(spinner.visible, true, "运行中显示 loader-circle")
            compare(spinner.name, "loader-circle")
            compare(spinner.tint, Theme.info, "loader-circle 蓝色")
            card.destroy()
        }

        function test_done_uses_green_check() {
            const card = root.makeCard(conv, "ok1")
            verify(!card.running && !card.errored, "成功终态")
            const icon = findChild(card, "toolCardStatusIcon")
            const spinner = findChild(card, "toolCardSpinner")
            compare(icon.visible, true)
            compare(icon.name, "check", "成功图标 check")
            compare(icon.tint, Theme.up, "成功绿色")
            compare(spinner.visible, false)
            card.destroy()
        }

        function test_arguments_error_is_terminal_error_not_running() {
            const card = root.makeCard(conv, "argerr1")
            verify(card.invalidArguments, "argumentsError 被识别")
            verify(!card.running, "参数解析失败不能显示为运行中")
            verify(card.errored, "参数解析失败进失败终态")
            compare(card.icon, "exclamation-mark", "参数失败复用 exclamation-mark")
            compare(card.statusColor, Theme.warn, "参数失败黄色")
            const icon = findChild(card, "toolCardStatusIcon")
            const spinner = findChild(card, "toolCardSpinner")
            compare(icon.visible, true, "无 spinner，显示终态图标")
            compare(icon.name, "exclamation-mark")
            compare(spinner.visible, false, "不再旋转 loader-circle")
            card.expanded = true
            verify(root.textIn(card, "工具参数不完整"), "展开说明调用未执行")
            card.destroy()
        }

        function test_failed_uses_yellow_exclamation_mark_without_right_status_text() {
            const card = root.makeCard(conv, "bad1")
            verify(card.errored, "结果 isError → 失败终态")
            compare(card.icon, "exclamation-mark", "失败图标 exclamation-mark")
            compare(card.statusColor, Theme.warn, "失败黄色")
            const icon = findChild(card, "toolCardStatusIcon")
            compare(icon.visible, true)
            compare(icon.name, "exclamation-mark")
            compare(icon.tint, Theme.warn)
            verify(!root.textIn(card, "出错"), "失败不在右侧显示「出错」")
            verify(!root.textIn(card, "失败"), "失败不在右侧显示状态文案")
            card.destroy()
        }
    }

    TestCase {
        name: "SubagentBubbleThroughView"
        when: windowShown

        property var conv: null
        property var view: null

        SignalSpy { id: bubbleSpy; signalName: "subagentOpenRequested" }

        function init() {
            conv = root.loadMock("chat")
            verify(conv !== null)
            root.pushSubagentDone(conv)
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
        }

        function cleanup() {
            bubbleSpy.target = null
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_open_intent_bubbles_from_row_card() {
            const gate = view.listView.itemAtIndex(1)
            verify(gate !== null, "assistant 行已实例化")
            const card = findChild(gate, "toolCard")
            verify(card !== null)
            bubbleSpy.target = view
            bubbleSpy.clear()
            mouseClick(card, card.width / 2, 12)
            compare(bubbleSpy.count, 1, "直开意图经 TranscriptView 冒泡")
            compare(bubbleSpy.signalArguments[0][0], "425201")
        }
    }
}

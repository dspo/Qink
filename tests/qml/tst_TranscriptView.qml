// TranscriptView（durable 原生数据面）行为回归：录制回放（PianoReplay.load →
// replayAll/replayStep）驱动 conversation.timeline/toolCalls——
//   1. chat.json 到底：行数按 kind、user 气泡文本、assistant markdown、system 紧凑行、
//      busy/streaming 落 false；
//   2. chat.json 中途回放：流式正文原位提交，文档实例保持；
//   3. tools.json：ToolCard 数 == toolCalls.count，Ref 状态/结果文本接线，流式在飞
//      卡原位提交；
//   4. failure.json：stopReason error 的行内错误尾注（errorMessage）；
//   5. images.json：user 气泡缩略图（image 块 data URL）；
//   6. 历史游标不显示手动翻页按钮；
//   7. follow/贴底与「回到底部」夺权归还；
//   8. 查找（runFind 命中/导航 + openFind 防抖检索 + Ctrl+F 呼出）；
//   9. rail 快照归约（user 行 + 其后首条 assistant 文本）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer
import SteerTest

Item {
    id: root

    width: 760
    height: 620

    function loadMock(name) {
        return PianoReplay.load(Qt.resolvedUrl("../../piano-harness/mock/" + name + ".json"),
            root)
    }

    Component {
        id: viewComp

        TranscriptView {
            width: 760
            height: 620
        }
    }

    QuoteComposer {
        id: annotationProbe
        x: 2000
        width: 600
        showInput: false
    }

    Component {
        id: thoughtProbeComp

        PianoThought {
            width: 400
            rowId: "probe"
            text: "第一行 **原样**\n第二行"
            controller: null
            presenting: true
        }
    }

    // ⌘C 守卫回归夹具（按需创建，用毕销毁——常驻会让 Composer 在装配时夺走
    // 初始焦点，污染同文件其他用例的焦点前提）：
    // 1) 生产 Composer——焦点入口同生产（inputArea.forceActiveFocus 落引擎）；
    // 2) 模拟生产形态的引擎件：Composer 的焦点持有者 QuickMirror EditorView 是
    //    C++ QQuickItem（非 TextInput/TextEdit），标记 editableTextSurface 声明在
    //    其包装面 EditorInput 根上；垫片台架下引擎焦点落在内层 TextEdit，测不到
    //    父链分支，故以「带标记宿主 + 普通子 Item 持焦点」同构模拟
    Component {
        id: guardCompComp

        Composer {
            x: 2000
            y: 0
            width: 680
            height: 200
        }
    }

    Component {
        id: engineHostComp

        Item {
            x: 2000
            y: 300
            width: 100
            height: 100
            readonly property bool editableTextSurface: true

            Item {
                anchors.fill: parent
                objectName: "fakeEngine"
                // 不自动持焦点：夹具在选区提交后才创建，由用例显式 forceActiveFocus
                focus: false
            }
        }
    }

    Component {
        id: focusHostComp

        Item {
            x: 2000
            y: 300
            width: 40
            height: 40
            focus: false
        }
    }

    // 每用例自建实例（复用池/流式边界互不污染），用毕销毁。
    // 注：根级 helper 不在 TestCase 作用域内（verify/wait 不可用），失败显式抛错
    function makeView(conv, source) {
        const v = viewComp.createObject(root, {
            conversation: conv,
            annotationSource: source !== undefined ? source : null
        })
        if (v === null)
            throw new Error("view create failed")
        v.listView.forceLayout()
        return v
    }

    // 深度子件扫描（qmltest findChild 只认 objectName，文本断言走类型+内容）
    function findAll(obj, pred, acc) {
        const out = acc || []
        if (pred(obj))
            out.push(obj)
        for (let i = 0; i < obj.children.length; i++)
            findAll(obj.children[i], pred, out)
        return out
    }

    // 正文块经 StreamSelectableTextEdit（TextEdit 派生）渲染，一并扫描
    function textIn(item, needle) {
        const texts = findAll(item, function(o) {
            return o instanceof Text || o instanceof TextEdit
        })
        for (let i = 0; i < texts.length; i++) {
            if (String(texts[i].text).indexOf(needle) >= 0)
                return true
        }
        return false
    }

    // 首个可选文本块（mdEdit）：行序扫描（各 mock 的 assistant 行块构成不同）
    function firstSelectableEdit(view) {
        for (let i = 0; i < view.listView.count; i++) {
            const gate = view.listView.itemAtIndex(i)
            if (gate === null) continue
            const edits = findAll(gate, function(o) {
                return o.objectName === "mdEdit"
            })
            if (edits.length > 0) return edits[0]
        }
        return null
    }

    function selectableEdits(view) {
        const out = []
        for (let i = 0; i < view.listView.count; i++) {
            const gate = view.listView.itemAtIndex(i)
            if (gate === null) continue
            const edits = findAll(gate, function(o) { return o.objectName === "mdEdit" })
            for (let j = 0; j < edits.length; j++) out.push(edits[j])
        }
        return out
    }

    // 长内容手工会话（follow/回底用）：600 段文本撑高内容
    function pushLongView(conv) {
        let text = ""
        for (let i = 0; i < 120; i++)
            text += "段落 " + i + "，用来撑起转录高度。\n\n"
        conv.handleFrame({ event: "view", value: {
            conversation: {}, docs: {},
            entries: [
                { id: 1, kind: "pi.user", model: [{ role: "user", content: "长内容" }] },
                { id: 2, kind: "pi.assistant", model: [{ role: "assistant",
                    content: [{ type: "text", text: text }], stopReason: "stop" }] }
            ] } })
    }

    TestCase {
        name: "ChatReplay"
        when: windowShown

        property var conv: null
        property var view: null

        function init() {
            conv = root.loadMock("chat")
            verify(conv !== null, "recording loaded")
            conv.replayAll()
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
        }

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_row_kinds_and_end_state() {
            compare(conv.entries.count, 3, "收尾转录 3 条")
            verify(!conv.busy, "busy 落 false")
            verify(!conv.streaming, "streaming 落 false")
            tryVerify(function() { return view.listView.count === 3 })
            // 行 0 = user 气泡（文本原样）
            const userGate = view.listView.itemAtIndex(0)
            verify(userGate !== null, "user 行已实例化")
            const bubble = findChild(userGate, "userBubble")
            verify(bubble !== null)
            compare(bubble.text, "帮我排一下这周的清理窗口，给个简短结论。")
            // 行 1 = system 紧凑行（4 个 section）
            const systemGate = view.listView.itemAtIndex(1)
            verify(systemGate !== null)
            tryVerify(function() { return root.textIn(systemGate, "上下文已更新") })
            // 行 2 = assistant：markdown 正文（标题 + 代码块）与行级动作都在
            const aGate = view.listView.itemAtIndex(2)
            verify(aGate !== null, "assistant 行已实例化")
            tryVerify(function() { return root.textIn(aGate, "排程结论") })
            verify(findChild(aGate, "assistantActionsHost") !== null,
                "assistant 行挂 RowActions")
        }

        function test_single_answer_after_settle() {
            compare(view.listView.count, conv.entries.count)
            verify(!view.listView.itemAtIndex(2).live)
        }

        function test_find_hits_and_navigation() {
            view.runFind("清理")
            const fb = findChild(view, "findBar")
            verify(fb !== null)
            // 「清理」在 user 行与 assistant 正文各出现一次
            compare(fb.total, 2, "user 行 + assistant 正文各一命中")
            compare(view.hitCursorRow, 0)
            view.findNext()
            compare(view.hitCursorRow, 2, "下一处命中跳 assistant 行")
            view.runFind("排程")
            compare(fb.total, 1)
            compare(view.hitCursorRow, 2, "assistant 行文本命中")
            view.findNext()
            compare(view.hitCursorRow, 2, "单命中循环不动")
            view.runFind("")
            compare(fb.total, 0, "空查询清命中")
            compare(view.hitCursorRow, -1)
            view.closeFind()
            compare(view.findOpen, false)
        }

        function test_open_find_debounce_and_hotkey() {
            const fb = findChild(view, "findBar")
            verify(fb !== null)
            view.listView.forceActiveFocus()
            keyClick(Qt.Key_F, Qt.ControlModifier)
            tryCompare(view, "findOpen", true, 2000)
            fb.inputText = "清理"
            tryVerify(function() { return fb.total === 2 }, 2000,
                "防抖检索到点后命中计数落位")
            keyClick(Qt.Key_Escape)
            tryCompare(view, "findOpen", false)
            wait(400)
            compare(fb.total, 0, "关闭后防抖不再发行检索")
        }

        function test_rail_items_reduced_from_entries() {
            tryVerify(function() { return view.railItems.length === 1 })
            compare(view.railItems[0].rowIndex, 0)
            compare(view.railItems[0].rowId, "9")
            verify(view.railItems[0].userText.indexOf("清理窗口") >= 0)
            verify(view.railItems[0].assistantText.indexOf("排程结论") >= 0,
                "rail 摘要取其后首条 assistant 文本")
            verify(!view.railItems[0].running, "收尾后 running 落 false")
        }
    }

    TestCase {
        name: "StreamingTail"
        when: windowShown

        property var conv: null
        property var view: null

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_mid_replay_promotes_same_document() {
            conv = root.loadMock("chat")
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
            let guard = 0
            while (!conv.streaming && guard < 20) {
                conv.replayStep()
                guard++
            }
            verify(conv.streaming, "步进到 generation 在场")
            while (conv.streamingText === "" && guard < 30) {
                conv.replayStep()
                guard++
            }
            verify(conv.streamingText !== "", "流式正文非空")
            const row = view.listView.itemAtIndex(2)
            verify(row !== null && row.live)
            const md = findChild(row, "answerMarkdown")
            verify(md !== null)
            tryVerify(function() { return md.document.source().length > 0 }, 2000)
            const doc = md.document
            conv.replayAll()
            compare(conv.streaming, false)
            compare(view.listView.itemAtIndex(2), row)
            compare(findChild(row, "answerMarkdown").document, doc)
            tryCompare(md, "pending", false)
            tryVerify(function() { return doc.source() === row.text })
            compare(conv.entries.count, 3)
            tryVerify(function() { return view.listView.count === 3 })
        }

        function test_completed_work_and_detail_memory() {
            conv = root.loadMock("chat")
            conv.replayAll()
            view = root.makeView(conv)
            const gate = view.listView.itemAtIndex(2)
            verify(gate !== null && gate.folded, "正常完成默认收起中间工作")
            tryVerify(() => gate.folded)
            const header = findChild(gate, "workHeader")
            verify(header.visible)
            verify(header.text.indexOf("已工作") >= 0)
            const answer = findChild(gate, "answerMarkdown")
            verify(answer !== null && answer.visible, "结论保持可见")
            compare(findChild(gate, "thoughtRow"), null, "折叠时不创建思考正文")
            header.toggle()
            tryCompare(gate, "folded", false)
            tryVerify(() => findChild(gate, "thoughtRow") !== null)
            findChild(gate, "thoughtRow").expanded = true
            conv.timeline.toggle(2)
            tryCompare(gate, "folded", true)
            conv.timeline.toggle(2)
            tryCompare(gate, "folded", false)
            const thought = findChild(gate, "thoughtRow")
            verify(thought !== null && thought.expanded, "手工展开详情在收起/展开后保留")
            view.jumpToRow(2)
            compare(findChild(gate, "thoughtRow").expanded, true)
        }

        function test_live_selection_survives_delta_and_commit() {
            conv = root.loadMock("chat")
            view = root.makeView(conv)
            let guard = 0
            while (conv.streamingText.length < 12 && guard < 40) { conv.replayStep(); guard++ }
            wait(100)
            const row = view.listView.itemAtIndex(2)
            verify(row !== null && row.live)
            let edit = null
            tryVerify(() => {
                const md = findChild(row, "answerMarkdown")
                edit = md !== null ? findChild(md, "mdEdit") : null
                return edit !== null && edit.length >= 4
            }, 3000)
            edit.select(0, 2)
            const selected = edit.selectedText
            compare(selected.length, 2)
            conv.replayAll()
            wait(150)
            compare(view.listView.itemAtIndex(2), row)
            verify(conv.streaming === false)
            const answerMd = findChild(row, "answerMarkdown")
            verify(answerMd !== null && findChild(answerMd, "mdEdit") === edit,
                   "提交后保留同一可编辑块")
            compare(edit.selectedText, selected, "流式增量与提交不丢选区")
            verify(edit.selectionStart === 0 && edit.selectionEnd === 2)
        }

        function test_thought_plain_text_and_auto_collapse() {
            const probe = thoughtProbeComp.createObject(root, { live: true })
            verify(probe !== null)
            verify(!probe.expanded, "播放时仍保持单行")
            compare(probe.height, 24)
            tryVerify(function() { return probe.revealCount === probe.text.length }, 2000)
            verify(probe.previewLine.indexOf("正在思考") < 0 && probe.previewLine !== "")
            compare(probe.previewLine, "第二行", "播放单行直接显示当前思考文本")
            probe.toggle()
            verify(probe.expanded)
            tryVerify(function() { return findChild(probe, "mdEdit") !== null })
            const edit = findChild(probe, "mdEdit")
            verify(String(edit.text).indexOf("第一行 **原样**\n第二行") >= 0,
                   "展开思考只按纯文本保留换行，不渲染 Markdown")
            probe.live = false
            verify(!probe.expanded, "输出完毕后自动折叠")
            compare(probe.height, 24)
            compare(probe.previewLine, "第一行 **原样**", "完成后折叠显示行首")
            probe.toggle()
            verify(probe.expanded, "点击/回车仍能展开")
            probe.destroy()
        }

        function test_aborted_work_stays_expanded() {
            conv = root.loadMock("chat")
            conv.handleFrame({event: "view", value: {conversation: {}, docs: {}, entries: [
                {id: 1, kind: "pi.user", model: [{role: "user", content: "执行", timestamp: 1000}]},
                {id: 2, kind: "pi.assistant", model: [{role: "assistant", stopReason: "aborted",
                    timestamp: 3000, content: [{type: "thinking", thinking: "检查"},
                        {type: "text", text: "未完成"}]}]}
            ]}})
            view = root.makeView(conv)
            wait(100)
            wait(100)
            tryVerify(() => view.listView.itemAtIndex(1) !== null)
            const gate = view.listView.itemAtIndex(1)
            verify(!gate.live && !gate.folded)
            verify(!findChild(gate, "workHeader").visible)
            verify(findChild(gate, "thoughtRow") !== null, "中止步骤不折叠")
        }

        function test_live_tool_card_swaps_into_row() {
            conv = root.loadMock("tools")
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
            let guard = 0
            while (conv.toolCalls.count === 0 && guard < 30) {
                conv.replayStep()
                guard++
            }
            compare(conv.toolCalls.count, 1, "流式半成品造行")
            const row = view.listView.itemAtIndex(2)
            verify(row !== null && row.live)
            let liveRef = null
            tryVerify(function() {
                const card = findChild(row, "toolCard")
                liveRef = card !== null ? card.ref : null
                return liveRef !== null && liveRef.found
            }, 3000, "在飞工具卡在场")
            verify(!liveRef.hasResult, "在飞行尚无结果（entryId 空语义）")
            // 提交后保持原卡和引用。
            while (conv.entries.count < 3 && guard < 30) {
                conv.replayStep()
                guard++
            }
            compare(conv.entries.count, 3)
            compare(view.listView.itemAtIndex(2), row)
            compare(findChild(row, "toolCard").ref, liveRef)
            let rowRef = null
            tryVerify(function() {
                const card = findChild(view.listView, "toolCard")
                rowRef = card !== null ? card.ref : null
                return rowRef !== null && rowRef.found
            }, 3000, "提交行挂 ToolCard")
            // 槽位推进（running → done + 输出）经 Ref 原位反映到行卡
            while (rowRef.status !== "done" && guard < 30) {
                conv.replayStep()
                guard++
            }
            tryCompare(rowRef, "status", "done")
            tryCompare(rowRef, "output", "")
            // 到底：最终 assistant 行就位、尾巴隐藏
            conv.replayAll()
            compare(conv.streaming, false)
            tryCompare(row, "folded", true)
            verify(findChild(row, "workHeader").visible)
            compare(conv.entries.count, 5)
        }
    }

    TestCase {
        name: "ToolsReplay"
        when: windowShown

        property var conv: null
        property var view: null
        // ⌘C 守卫回归夹具（Composer / 模拟引擎件）：按需创建，cleanup 统一销毁
        property var guardFixtures: []

        SignalSpy {
            id: forkSpy
            signalName: "forkRequested"
        }

        function init() {
            conv = root.loadMock("tools")
            verify(conv !== null)
            conv.replayAll()
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
        }

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
            for (let i = 0; i < guardFixtures.length; i++)
                guardFixtures[i].destroy()
            guardFixtures = []
        }

        function test_tool_card_count_and_result() {
            compare(conv.toolCalls.count, 1, "toolCalls 一行")
            compare(conv.entries.count, 5)
            // 转录里恰一张 ToolCard（tool-result 不自成行）
            const gate = view.listView.itemAtIndex(2)
            verify(gate !== null, "assistant 行已实例化")
            verify(gate.folded)
            verify(findChild(gate, "toolCard") === null)
            conv.timeline.toggle(2)
            const card = findChild(gate, "toolCard")
            verify(card !== null)
            const ref = card.ref
            verify(ref !== null)
            tryCompare(ref, "status", "done")
            tryCompare(ref, "hasResult", true)
            tryCompare(ref, "isError", false)
            tryCompare(ref, "resultText", "hello-from-piano-mock\n")
            // 展开后结果文本渲染（CodeCard 正文）
            card.expanded = true
            tryVerify(function() { return root.textIn(card, "hello-from-piano-mock") },
                3000, "结果文本可见")
            compare(findChild(view.listView, "toolCard") === card, true,
                "转录里只此一张卡（孤立结果不渲染、tool-result 无行）")
        }

        function test_row_actions_contract_on_assistant_rows() {
            // 新契约（原型定稿）：行级动作只挂在轮末已结束的 assistant 行、恒显示。
            // 中间 assistant 行（index 2）不出 RowActions；轮末行（index 4）出、恒显
            const midGate = view.listView.itemAtIndex(2)
            verify(midGate !== null)
            const midHost = findChild(midGate, "assistantActionsHost")
            verify(midHost !== null)
            verify(midHost.item === null || midHost.item === undefined,
                "中间 assistant 行不挂 RowActions（轮末才挂）")
            const lastGate = view.listView.itemAtIndex(4)
            verify(lastGate !== null)
            const lastActions = findChild(lastGate, "assistantActionsHost").item
            verify(lastActions !== null, "轮末 assistant 行 RowActions 已实例化")
            compare(lastActions.isLast, true, "轮末 assistant 行 isLast")
            compare(lastActions.opacity, 1, "RowActions 恒显示（不随 hover 显隐）")
        }

        function test_fork_signal_bubbles_from_row_actions() {
            const gate = view.listView.itemAtIndex(4)
            verify(gate !== null)
            const actions = findChild(gate, "assistantActionsHost").item
            verify(actions !== null)
            forkSpy.target = view
            forkSpy.clear()
            actions.requestFork()
            compare(forkSpy.count, 1)
            compare(forkSpy.signalArguments[0][0], "17")
            forkSpy.target = null
        }

        function test_assistant_row_height_invariant_under_hover() {
            // Piano 二期 #6：assistant 行 hover 进入/离开不改行高——RowActions
            // 恒高 24，行高绑定里不再有 hover 分量（曾随 hover 在 0/24 间跳变，
            // 内容高度抖动 → 滚动位置上下闪烁）
            const gate = view.listView.itemAtIndex(4)
            verify(gate !== null, "assistant 行在场")
            const before = gate.height
            const p = gate.mapToItem(root, gate.width / 2, gate.height / 2)
            mouseMove(root, p.x, p.y)
            waitForRendering(gate, 100)
            const during = gate.height
            mouseMove(root, 2, root.height - 2)
            waitForRendering(gate, 100)
            const after = gate.height
            compare(during, before, "hover 进入行高不变")
            compare(after, before, "hover 离开行高不变")
            const actions = findChild(gate, "assistantActionsHost").item
            verify(actions !== null)
            compare(actions.height, 24, "操作行恒高（两态一致）")
            compare(actions.implicitHeight, 24, "操作行 implicitHeight 恒定")
        }

        function test_copy_shortcut_focus_guard() {
            // Piano 二期 #7：⌘C 快捷键在场；焦点在可编辑文本（查找输入框）
            // 时 focusInEditable 翻真、快捷键禁用（让位原生拷贝）；焦点回到
            // 非可编辑件即恢复守卫语义（关闭查找后由内容面收焦点）
            const sc = findChild(view, "transcriptCopyShortcut")
            verify(sc !== null, "拷贝快捷键在场")
            compare(root.windowActiveFocusEditable(), false, "初始焦点不在可编辑文本")
            view.openFind()
            tryVerify(function() { return view.focusInEditable }, 2000, "查找框聚焦 → 可编辑焦点")
            compare(sc.enabled, false, "可编辑焦点下快捷键禁用")
            view.closeFind()
            view.listView.forceActiveFocus()
            tryVerify(function() { return !view.focusInEditable }, 2000, "焦点让出内容面")
            compare(root.windowActiveFocusEditable(), false, "activeFocusItem 非可编辑件")
        }

        function test_copy_shortcut_focus_guard_composer() {
            // review th_AJCAB2 回归：Composer 的焦点持有者是 QuickMirror
            // EditorView（C++ QQuickItem，非 TextInput/TextEdit），只按类型判定
            // 会让 ⌘C 在 Composer 聚焦时抢走转录的陈旧选区。先按生产入口
            // （inputArea.forceActiveFocus）验 Composer 场景，再以夹具里的
            // 「带标记宿主 + 普通 Item 持焦点」锁定生产形态的父链分支
            const sc = findChild(view, "transcriptCopyShortcut")
            verify(sc !== null, "拷贝快捷键在场")
            const e0 = root.firstSelectableEdit(view)
            verify(e0 !== null, "转录有可选文本块")
            const p0 = e0.mapToItem(view, 6, 6)
            const p1 = e0.mapToItem(view, 40, 6)
            mouseDrag(view, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, Qt.LeftButton)
            tryVerify(function() { return sc.enabled }, 2000, "选区提交 → 快捷键启用")
            // 夹具在选区提交后创建（Composer 装配即可能夺焦点）
            const guardComp = guardCompComp.createObject(root)
            const engineHost = engineHostComp.createObject(root)
            verify(guardComp !== null && engineHost !== null, "守卫夹具装配")
            guardFixtures.push(guardComp, engineHost)
            guardComp.inputArea.forceActiveFocus()
            tryVerify(function() { return view.focusInEditable }, 2000, "Composer 聚焦 → 可编辑焦点")
            compare(sc.enabled, false, "Composer 聚焦时快捷键禁用，让位编辑器原生拷贝")
            view.listView.forceActiveFocus()
            tryVerify(function() { return !view.focusInEditable }, 2000, "焦点让出内容面")
            compare(sc.enabled, true, "选区仍在 → 快捷键恢复")
            findChild(engineHost, "fakeEngine").forceActiveFocus()
            tryVerify(function() { return view.focusInEditable }, 2000, "引擎件持焦点 → 沿父链认标记")
            compare(sc.enabled, false, "引擎件聚焦时快捷键禁用")
        }

        function test_cmd_c_copies_selection_to_clipboard() {
            // Piano 二期 #7：块内部分选区提交后，拷贝键处理链直写剪贴板——
            // text/plain = 块内选区文本，部分块选区无 markdown 面。
            // 键位→activated 的映射（StandardKey.Copy = macOS ⌘C / 其他
            // Ctrl+C）是 Qt 自身保证，合成键事件在 qmltest 管线不保证过
            // QShortcutMap——enabled 门禁 + activated 处理链在此锁定
            const sc = findChild(view, "transcriptCopyShortcut")
            verify(sc !== null, "拷贝快捷键在场")
            compare(sc.enabled, false, "无选区禁用")
            const e0 = root.firstSelectableEdit(view)
            verify(e0 !== null, "转录有可选文本块")
            const p0 = e0.mapToItem(view, 6, 6)
            const p1 = e0.mapToItem(view, 40, 6)
            mouseDrag(view, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, Qt.LeftButton)
            tryVerify(function() { return sc.enabled }, 2000, "选区提交 → 快捷键启用")
            verify(e0.selectedText.length > 0, "块内选区在场")
            ClipboardFixture.clear()
            sc.activated()
            compare(ClipboardFixture.text(), e0.selectedText, "拷贝处理链写剪贴板")
            compare(ClipboardFixture.markdown(), "", "部分块选区无 markdown 面")
        }
    }

    TestCase {
        name: "SelectionMenuFocus"
        when: windowShown

        property var conv: null
        property var view: null

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_menu_dismisses_on_focus_loss() {
            conv = root.loadMock("chat")
            conv.replayAll()
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
            const e0 = root.firstSelectableEdit(view)
            verify(e0 !== null, "转录有可选文本块")
            const p0 = e0.mapToItem(view, 6, 6)
            const p1 = e0.mapToItem(view, 40, 6)
            mouseDrag(view, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, Qt.LeftButton)
            const menu = findChild(view, "selectionMenu")
            verify(menu !== null, "选区菜单在场")
            tryVerify(function() { return menu.visible }, 2000, "选区提交后浮条出现")
            verify(view.listView.activeFocus, "选区提交后转录接管焦点")

            const host = focusHostComp.createObject(root)
            verify(host !== null, "失焦夹具装配")
            host.forceActiveFocus()
            tryVerify(function() { return !menu.visible }, 2000, "焦点移出后浮条收起")
            const sc = findChild(view, "transcriptCopyShortcut")
            compare(sc.enabled, true, "失焦仅收浮条，选区仍保留")

            view.listView.forceActiveFocus()
            tryVerify(function() { return view.listView.activeFocus }, 2000)
            verify(!menu.visible, "焦点回归不自动重弹浮条")
            host.destroy()
        }
    }

    TestCase {
        name: "AnnotationMarks"
        when: windowShown

        property var conv: null
        property var view: null

        function init() {
            annotationProbe.clearQuotes()
            annotationProbe.sentRows = []
            conv = root.loadMock("chat")
            conv.replayAll()
            view = root.makeView(conv, annotationProbe)
            view.listView.forceLayout()
            wait(100)
        }

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
            annotationProbe.clearQuotes()
            annotationProbe.sentRows = []
        }

        function test_cross_message_selection_is_copy_only() {
            const edits = root.selectableEdits(view)
            verify(edits.length >= 2, "转录至少两块可选文本")
            const first = edits[0]
            const last = edits[edits.length - 1]
            const p0 = first.mapToItem(view, 6, 6)
            const p1 = last.mapToItem(view, 30, 6)
            mouseDrag(view, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, Qt.LeftButton)
            const menu = findChild(view, "selectionMenu")
            tryVerify(function() { return menu.visible }, 2000, "跨消息选区菜单出现")
            compare(menu.commentEnabled, false, "跨消息仅拷贝门禁")
            const annotate = findChild(menu, "selectionMenuComment")
            compare(annotate.visible, false, "批注钮不出场")
            verify(findChild(menu, "selectionMenuCopy").visible, "拷贝钮在场")
        }

        function test_editor_shift_enter_inserts_newline() {
            const edit = root.firstSelectableEdit(view)
            verify(edit !== null)
            const p0 = edit.mapToItem(view, 6, 6)
            const p1 = edit.mapToItem(view, 70, 6)
            mouseDrag(view, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, Qt.LeftButton)
            const menu = findChild(view, "selectionMenu")
            tryVerify(function() { return menu.visible }, 2000)
            const annotate = findChild(menu, "selectionMenuComment")
            mouseClick(annotate, annotate.width / 2, annotate.height / 2)
            const card = findChild(view, "annotationEditorCard")
            tryVerify(function() { return card.visible }, 2000)
            const input = findChild(card, "annotationEditorInput")
            input.text = "第一行"
            input.cursorPosition = input.length
            input.forceActiveFocus()
            tryVerify(function() { return input.activeFocus }, 2000)
            keyClick(Qt.Key_Return, Qt.ShiftModifier)
            tryVerify(function() { return card.visible && input.text.indexOf("\n") >= 0 }, 2000,
                "Shift+Enter 换行不保存")
            input.text = "改完保存"
            input.forceActiveFocus()
            tryVerify(function() { return input.activeFocus }, 2000)
            keyClick(Qt.Key_Return)
            tryVerify(function() { return !card.visible }, 2000)
            compare(annotationProbe.rows[0].comment, "改完保存")
        }

        function test_editor_marks_edit_cancel_and_sent() {
            const edit = root.firstSelectableEdit(view)
            verify(edit !== null, "转录有可选文本块")
            const p0 = edit.mapToItem(view, 6, 6)
            const p1 = edit.mapToItem(view, 70, 6)
            mouseDrag(view, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, Qt.LeftButton)
            const menu = findChild(view, "selectionMenu")
            tryVerify(function() { return menu.visible }, 2000, "选区菜单出现")
            const annotate = findChild(menu, "selectionMenuComment")
            verify(annotate !== null && annotate.visible, "同消息内批注按钮可见")
            mouseClick(annotate, annotate.width / 2, annotate.height / 2)
            const card = findChild(view, "annotationEditorCard")
            tryVerify(function() { return card.visible }, 2000, "编辑卡出现")
            const input = findChild(card, "annotationEditorInput")
            verify(input !== null, "编辑卡输入框在场")
            input.text = "第一版批注"
            input.forceActiveFocus()
            tryVerify(function() { return input.activeFocus }, 2000, "输入框持焦")
            keyClick(Qt.Key_Return)
            tryVerify(function() { return !card.visible }, 2000, "Enter 保存并收起编辑卡")
            compare(annotationProbe.count, 1, "批注进入 Composer 作用域")
            const id = String(annotationProbe.rows[0].id)
            compare(annotationProbe.rows[0].comment, "第一版批注")
            compare(annotationProbe.markItems[0].variant, "comment")
            const mark = findChild(view, "annotationMark_" + id)
            verify(mark !== null, "正文标记出现")
            tryVerify(function() { return mark.children.length >= 2 }, 2000,
                "标记几何已算（下划线 + 编号气泡）")
            view.openEditEditor(id)
            tryVerify(function() { return card.visible && input.text === "第一版批注" }, 2000,
                "编辑卡回填已提交批注")
            input.text = ""
            input.forceActiveFocus()
            tryVerify(function() { return input.activeFocus }, 2000)
            keyClick(Qt.Key_Return)
            tryVerify(function() { return !card.visible }, 2000)
            compare(annotationProbe.rows[0].comment, "", "清空评论保存为纯引用")
            compare(annotationProbe.markItems[0].variant, "quote")

            view.openEditEditor(id)
            tryVerify(function() { return card.visible }, 2000)
            input.text = "不应落盘"
            input.forceActiveFocus()
            tryVerify(function() { return input.activeFocus }, 2000)
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !card.visible }, 2000, "Esc 取消编辑")
            compare(annotationProbe.rows[0].comment, "", "取消不写回缓存")

            annotationProbe.markSent()
            compare(annotationProbe.count, 0, "发送后现批注清空")
            compare(annotationProbe.markItems.length, 1)
            compare(annotationProbe.markItems[0].sent, true)
            const sentMark = findChild(view, "annotationMarkSent_" + id)
            verify(sentMark !== null, "已发送灰标出现")
            tryVerify(function() { return sentMark.children.length >= 2 }, 2000,
                "灰标几何已算（下划线 + 编号气泡）")
        }

        function test_editor_click_inside_keeps_draft_and_focus_loss_cancels() {
            const edit = root.firstSelectableEdit(view)
            verify(edit !== null)
            const p0 = edit.mapToItem(view, 6, 6)
            const p1 = edit.mapToItem(view, 70, 6)
            mouseDrag(view, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, Qt.LeftButton)
            const menu = findChild(view, "selectionMenu")
            tryVerify(function() { return menu.visible }, 2000)
            const annotate = findChild(menu, "selectionMenuComment")
            mouseClick(annotate, annotate.width / 2, annotate.height / 2)
            const card = findChild(view, "annotationEditorCard")
            tryVerify(function() { return card.visible }, 2000)
            const input = findChild(card, "annotationEditorInput")
            input.text = "保留草稿"
            mouseClick(card, 4, 4)
            wait(20)
            verify(card.visible, "点击编辑卡空白不误取消")
            compare(input.text, "保留草稿", "草稿不丢")
            const host = focusHostComp.createObject(root)
            verify(host !== null)
            host.forceActiveFocus()
            tryVerify(function() { return !card.visible }, 2000, "焦点移出编辑卡后取消")
            compare(annotationProbe.count, 0)
            host.destroy()
        }
    }

    // windowActiveFocusItem 是否 TextInput/TextEdit（测试探针：与
    // TranscriptView.focusInEditable 的判定同形，供初始态对照）
    function windowActiveFocusEditable() {
        const focused = root.Window.window !== null ? root.Window.window.activeFocusItem : null
        return focused !== null
            && (focused instanceof TextInput || focused instanceof TextEdit)
    }

    // 折叠工具卡摘要行（手工会话：多行 bash 命令 + 读文件调用）：回归——摘要 Text
    // 曾整段绑定多行命令，NoWrap 不压显式换行，16 行命令以 24px 摘要行为中心上下
    // 外溢，压到相邻行正文上（用户实跑截图的「转录区糊掉」）
    TestCase {
        name: "ToolCardSummary"
        when: windowShown

        property var conv: null
        property var view: null

        function init() {
            conv = root.loadMock("tools")
            verify(conv !== null)
            conv.handleFrame({ event: "view", value: {
                conversation: {}, docs: {},
                entries: [
                    { id: 1, kind: "pi.user", model: [{ role: "user", content: "跑脚本" }] },
                    { id: 2, kind: "pi.assistant", model: [{ role: "assistant",
                        content: [
                            { type: "text", text: "先看环境。" },
                            { type: "toolCall", id: "c1", name: "bash",
                              arguments: { command: "echo one\necho two\necho three" } },
                            { type: "toolCall", id: "c2", name: "read",
                              arguments: { path: "/tmp/a.txt" } }
                        ],
                        stopReason: "toolUse" }] }
                ] } })
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
        }

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_multiline_command_summary_stays_in_header_row() {
            compare(conv.toolCalls.count, 2, "两条工具调用各成一行")
            const gate = view.listView.itemAtIndex(1)
            verify(gate !== null, "assistant 行已实例化")
            const cards = root.findAll(gate, function(o) {
                return o.objectName === "toolCard"
            })
            compare(cards.length, 2, "两张工具卡")
            compare(cards[0].summaryText, "echo one …", "bash 摘要取命令首行，余行以 … 示有")
            compare(cards[1].summaryText, "read /tmp/a.txt", "read 摘要是工具名 + 路径")
            const face = findChild(cards[0], "toolCardSummary")
            verify(face !== null, "摘要 Text 在场")
            compare(face.lineCount, 1, "摘要 Text 只排一行（maximumLineCount 兜底）")
            const top = face.mapToItem(cards[0], 0, 0).y
            verify(top >= 0 && top + face.height <= 24,
                "摘要文字落在 24px 摘要行内（不上下外溢）")
            compare(cards[0].height, 26)
            view.presentation.compactTools = false
            compare(cards[0].height, 32)
            // 行高上界含恒高操作行 24（Piano 二期 #6：RowActions 恒高不随 hover）
            verify(gate.height < 184, "assistant 行高不随命令行数增长")
        }
    }

    TestCase {
        name: "FailureReplay"
        when: windowShown

        property var conv: null
        property var view: null

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_error_stop_note_shows_error_message() {
            conv = root.loadMock("failure")
            verify(conv !== null)
            conv.replayAll()
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
            compare(conv.entries.count, 3)
            compare(conv.runFailureReason, "model_error")
            compare(conv.busy, false)
            const gate = view.listView.itemAtIndex(2)
            verify(gate !== null)
            const note = findChild(gate, "assistantStopNote")
            verify(note !== null, "错误尾注在场")
            verify(String(note.text).indexOf("模拟的 provider 故障") >= 0,
                "尾注携带 errorMessage")
            verify(!gate.live && !gate.folded)
            verify(!findChild(gate, "workHeader").visible)
        }
    }

    TestCase {
        name: "ImagesReplay"
        when: windowShown

        property var conv: null
        property var view: null

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_user_thumbnails_from_image_blocks() {
            conv = root.loadMock("images")
            verify(conv !== null)
            conv.replayAll()
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
            compare(conv.entries.count, 3)
            const gate = view.listView.itemAtIndex(0)
            verify(gate !== null)
            const bubble = findChild(gate, "userBubble")
            verify(bubble !== null)
            tryCompare(bubble, "hasImages", true)
            compare(bubble.imageRefs.length, 1)
            verify(String(bubble.imageRefs[0].source).indexOf("data:image/png;base64,") === 0,
                "缩略图源为 image 块合成的 data URL")
            const thumb = findChild(bubble, "userImageThumbImage_0")
            verify(thumb !== null)
            tryCompare(thumb, "status", Image.Ready, 5000, "data URL 真实解码")
        }
    }

    TestCase {
        name: "EarlierHeader"
        when: windowShown

        property var conv: null
        property var view: null

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_history_has_no_manual_paging_control() {
            conv = root.loadMock("chat")
            verify(conv !== null)
            conv.replayAll()
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
            compare(conv.canLoadEarlier, false, "录制不带 before")
            conv.handleFrame({ event: "view", value: {
                conversation: {}, docs: {}, before: 5,
                entries: [
                    { id: 20, kind: "pi.user", model: [{ role: "user", content: "第一问" }] },
                    { id: 21, kind: "pi.assistant", model: [{ role: "assistant",
                        content: [{ type: "text", text: "第一答" }], stopReason: "stop" }] }
                ] } })
            compare(conv.canLoadEarlier, true)
            verify(findChild(view, "loadEarlierButton") === null)
            compare(conv.entries.count, 2, "无应答页，条目不动")
        }
    }

    TestCase {
        name: "FollowBottom"
        when: windowShown

        property var conv: null
        property var view: null

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_follow_steal_and_back_button() {
            conv = root.loadMock("chat")
            verify(conv !== null)
            conv.replayAll()
            root.pushLongView(conv)
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
            compare(view.follow, true)
            tryVerify(function() {
                return view.listView.contentHeight > view.listView.height + 48
            }, 3000, "内容超过视口")
            view.scrollToBottom()
            tryVerify(function() { return view.nearBottom() }, 5000, "贴底落位")
            // 上滚夺权：回底钮浮现
            view.scrollTop()
            compare(view.follow, false)
            const back = findChild(view, "backToBottom")
            verify(back !== null)
            tryCompare(back, "visible", true)
            // 点击归还跟随权并贴底
            mouseClick(back, back.width / 2, back.height / 2)
            compare(view.follow, true)
            tryVerify(function() { return view.nearBottom() }, 5000)
            compare(back.visible, false)
        }

        function test_free_spin_history() {
            conv = root.loadMock("chat")
            const entries = []
            for (let i = 0; i < 4000; ++i) {
                entries.push({id: i * 2 + 1, kind: "pi.user",
                    model: [{role: "user", content: "question " + i}]})
                entries.push({id: i * 2 + 2, kind: "pi.assistant",
                    model: [{role: "assistant", stopReason: "stop",
                        content: [{type: "text", text: "answer " + i}]}]})
            }
            conv.handleFrame({ event: "view", value: {conversation: {}, docs: {}, entries} })
            view = root.makeView(conv)
            const list = view.listView
            tryVerify(() => view.nearBottom() && list.count === 8000)
            waitForPolish(list, 1000)
            waitForRendering(list, 1000)
            const start = list.contentY
            verify(list.mountedCount < 80)
            mouseWheel(list, 300, 200, 0, 2)
            compare(view.follow, false)
            tryVerify(() => list.contentY < start)
            const begin = Date.now()
            for (let i = 0; i < 100; ++i)
                mouseWheel(list, 300, 200, 0, 2400, Qt.NoButton, Qt.NoModifier, 0)
            tryVerify(() => start - list.contentY > 140000)
            verify(list.mountedCount < 80)
            verify(view.activeIndex > 0 && view.activeIndex < 3000)
            console.info("history wheel burst ms", Date.now() - begin, "mounted", list.mountedCount,
                         "distance", start - list.contentY)
            mouseWheel(list, 300, 200, 0, -300000)
            tryVerify(() => view.follow && view.nearBottom())
            mouseWheel(list, 300, 200, 0, 10000000)
            tryVerify(() => Math.abs(list.contentY) < 1)
            tryVerify(() => list.itemAtIndex(0) !== null && root.textIn(list, "question 0"))
            view.scrollToBottom()
            tryVerify(() => view.nearBottom())
            view.jumpToRow(2450)
            tryVerify(() => list.itemAtIndex(2450) !== null)
            tryVerify(() => Math.abs(list.itemAtIndex(2450).y - list.contentY) < 1)
        }

        function test_resize_preserves_reading_anchor() {
            conv = root.loadMock("chat")
            const entries = []
            for (let i = 0; i < 100; ++i) {
                entries.push({id: i * 2 + 1, kind: "pi.user",
                    model: [{role: "user", content: "问题 " + i}]})
                entries.push({id: i * 2 + 2, kind: "pi.assistant",
                    model: [{role: "assistant", stopReason: "stop",
                        content: [{type: "text", text: "这是用于验证重排锚定的较长回答 ".repeat(18) + i}]}]})
            }
            conv.handleFrame({event: "view", value: {conversation: {}, docs: {}, entries}})
            view = root.makeView(conv)
            view.jumpToRow(64)
            tryVerify(() => view.listView.itemAtIndex(64) !== null)
            wait(50)
            const before = view.listView.itemAtIndex(64).y - view.listView.contentY
            const topBefore = view.listView.contentY
            view.width = 420
            view.height = 360
            wait(500)
            const item = view.listView.itemAtIndex(64)
            verify(item !== null, "重排后锚点行仍在挂载窗口")
            verify(Math.abs(item.y - view.listView.contentY - before) < 2,
                   "重排后锚点行相对视口位置保持")
            verify(view.listView.contentY !== topBefore || item.height === item.implicitHeight)
        }

        function test_free_spin_single_answer() {
            conv = root.loadMock("chat")
            let text = ""
            for (let i = 0; i < 6000; ++i) text += "Paragraph **" + i + "**\n\n"
            conv.handleFrame({event: "view", value: {conversation: {}, docs: {}, entries: [
                {id: 1, kind: "pi.assistant", model: [{role: "assistant", stopReason: "stop",
                    content: [{type: "text", text}]}]}
            ]}})
            view = root.makeView(conv)
            const list = view.listView
            tryVerify(() => list.contentHeight > 100000 && view.nearBottom())
            tryVerify(() => root.textIn(list, "5999"))
            const start = list.contentY
            const begin = Date.now()
            mouseWheel(list, 300, 200, 0, 150000)
            tryVerify(() => start - list.contentY > 85000)
            tryVerify(() => !root.textIn(list, "5999"))
            const edits = root.findAll(list, o => o.objectName === "mdEdit")
            verify(edits.length > 0 && edits.length < 100, "mounted paragraphs: " + edits.length)
            console.info("single answer wheel ms", Date.now() - begin, "mounted", edits.length,
                         "distance", start - list.contentY)
            view.scrollTop()
            tryVerify(() => root.textIn(list, "Paragraph"))
            view.scrollToBottom()
            tryVerify(() => root.textIn(list, "5999"))
        }

     }
}

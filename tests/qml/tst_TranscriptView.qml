// TranscriptView（durable 原生数据面）行为回归：录制回放（PianoReplay.load →
// replayAll/replayStep）驱动 conversation.entries/toolCalls + 流式尾巴——
//   1. chat.json 到底：行数按 kind、user 气泡文本、assistant markdown、system 紧凑行、
//      busy/streaming 落 false、流式尾巴隐藏；
//   2. chat.json 中途回放：streaming true 且尾巴显示非空正文，到底后同帧换位成行；
//   3. tools.json：ToolCard 数 == toolCalls.count，Ref 状态/结果文本接线，流式在飞
//      卡与提交行的同帧换位；
//   4. failure.json：stopReason error 的行内错误尾注（errorMessage）；
//   5. images.json：user 气泡缩略图（image 块 data URL）；
//   6. canLoadEarlier 头部按钮（handleFrame 手工 view 事件带 before）；
//   7. follow/贴底与「回到底部」夺权归还；
//   8. 查找（runFind 命中/导航 + openFind 防抖检索 + Ctrl+F 呼出）；
//   9. rail 快照归约（user 行 + 其后首条 assistant 文本）。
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

    Component {
        id: viewComp

        TranscriptView {
            width: 760
            height: 620
        }
    }

    // 每用例自建实例（复用池/流式边界互不污染），用毕销毁。
    // 注：根级 helper 不在 TestCase 作用域内（verify/wait 不可用），失败显式抛错
    function makeView(conv) {
        const v = viewComp.createObject(root, { conversation: conv })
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

        function test_footer_hidden_after_settle() {
            const footer = view.listView.footerItem
            verify(footer !== null)
            compare(footer.visible, false, "收尾后流式尾巴隐藏")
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

        function test_mid_replay_shows_streaming_footer() {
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
            const footer = view.listView.footerItem
            tryVerify(function() { return footer.visible }, 2000)
            verify(footer.height > 0, "尾巴占位")
            // 到底：尾巴隐藏、条目行同帧就位
            conv.replayAll()
            compare(conv.streaming, false)
            compare(footer.visible, false)
            compare(conv.entries.count, 3)
            tryVerify(function() { return view.listView.count === 3 })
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
            const footer = view.listView.footerItem
            tryVerify(function() { return footer.visible }, 2000)
            // 在飞卡（entryId 空）挂在尾巴上（delegate 角色注入后有异步激活）
            let liveRef = null
            tryVerify(function() {
                const card = findChild(footer, "toolCard")
                liveRef = card !== null ? card.ref : null
                return liveRef !== null && liveRef.found
            }, 3000, "在飞工具卡在场")
            verify(!liveRef.hasResult, "在飞行尚无结果（entryId 空语义）")
            // assistant 条目提交（同一帧内）→ 在飞卡消失、行卡就位
            while (conv.entries.count < 3 && guard < 30) {
                conv.replayStep()
                guard++
            }
            compare(conv.entries.count, 3)
            tryVerify(function() { return findChild(footer, "toolCard") === null },
                3000, "提交后在飞卡同帧消失")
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
            compare(footer.visible, false)
            compare(conv.entries.count, 5)
        }
    }

    TestCase {
        name: "ToolsReplay"
        when: windowShown

        property var conv: null
        property var view: null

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
        }

        function test_tool_card_count_and_result() {
            compare(conv.toolCalls.count, 1, "toolCalls 一行")
            compare(conv.entries.count, 5)
            // 转录里恰一张 ToolCard（tool-result 不自成行）
            const gate = view.listView.itemAtIndex(2)
            verify(gate !== null, "assistant 行已实例化")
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
            // 末条 assistant 行（index 4）：isLast true → RowActions 继续钮在场语义
            const midGate = view.listView.itemAtIndex(2)
            verify(midGate !== null)
            const midActions = findChild(midGate, "assistantActionsHost").item
            verify(midActions !== null, "RowActions 已实例化")
            compare(midActions.isLast, false)
            const lastGate = view.listView.itemAtIndex(4)
            verify(lastGate !== null)
            const lastActions = findChild(lastGate, "assistantActionsHost").item
            verify(lastActions !== null)
            compare(lastActions.isLast, true, "末条 assistant 行 isLast")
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
            // 折叠卡高 = 摘要 24 + 间隙 6 + 页脚 16，不随命令行数增长
            compare(cards[0].height, 46)
            verify(gate.height < 160, "assistant 行高不随命令行数增长")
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
            compare(findChild(view.listView, "streamTail").visible, false,
                "失败收尾后尾巴隐藏")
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

        function test_header_button_follows_can_load_earlier() {
            conv = root.loadMock("chat")
            verify(conv !== null)
            conv.replayAll()
            view = root.makeView(conv)
            view.listView.forceLayout()
            wait(100)
            compare(conv.canLoadEarlier, false, "录制不带 before")
            compare(view.listView.headerItem.visible, false)
            // 手工 view 整值事件带 before → 头部按钮在场
            conv.handleFrame({ event: "view", value: {
                conversation: {}, docs: {}, before: 5,
                entries: [
                    { id: 20, kind: "pi.user", model: [{ role: "user", content: "第一问" }] },
                    { id: 21, kind: "pi.assistant", model: [{ role: "assistant",
                        content: [{ type: "text", text: "第一答" }], stopReason: "stop" }] }
                ] } })
            compare(conv.canLoadEarlier, true)
            const header = view.listView.headerItem
            tryCompare(header, "visible", true)
            const btn = findChild(header, "loadEarlierButton")
            verify(btn !== null)
            // 回放模式传输为无操作汇：点击受理不产帧、头部保持
            mouseClick(btn, btn.width / 2, btn.height / 2)
            compare(conv.canLoadEarlier, true)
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

     }
}

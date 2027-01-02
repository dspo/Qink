// ask_user_question 提问卡 / 预览 / 键盘 / Other / 回执卡 QML 回归
//（PianoAskController 状态机 + AskCard 布局 + ToolCard 回执分支）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 760
    height: 720

    readonly property url chatRecording: Qt.resolvedUrl("../../piano-harness/mock/chat.json")

    readonly property list<var> twoQuestions: [
        {
            question: "数据库选哪一个？",
            header: "存储",
            multiSelect: false,
            options: [
                { label: "PostgreSQL", description: "事务成熟", recommendedReason: "团队已熟悉" },
                { label: "SQLite", description: "零运维" }
            ]
        },
        {
            question: "采用哪些迁移方式？",
            header: "迁移",
            multiSelect: true,
            options: [
                { label: "增量迁移", description: "可回滚" },
                { label: "双写切换", description: "并行切换" }
            ]
        }
    ]

    TextEdit {
        id: probeFocus
        objectName: "askFocusProbe"
        x: 0
        y: 620
        width: 80
        height: 24
        activeFocusOnTab: true
        Accessible.name: qsTr("焦点探针")
    }

    function makeConversation() {
        return PianoReplay.load(root.chatRecording, root)
    }

    function setPending(conv, callId) {
        conv.handleFrame({
            event: "ask",
            pending: {
                callId: callId,
                taskId: 7,
                questions: root.twoQuestions,
                createdAt: 1
            }
        })
    }

    Component {
        id: askCardComp

        AskCard {
            width: 520
            y: 8
        }
    }

    Component {
        id: viewComp

        TranscriptView {
            width: 720
            height: 600
        }
    }

    Component {
        id: toolCardComp

        ToolCard {
            width: 520
            y: 8
            toolModel: null
            callId: "ask-1"
        }
    }

    TestCase {
        name: "AskCardPaging"
        when: windowShown

        property PianoConversation conv: null
        property AskCard card: null

        SignalSpy { id: submitSpy; signalName: "submitRequested" }
        SignalSpy { id: cancelSpy; signalName: "cancelRequested" }

        function init() {
            conv = root.makeConversation()
            root.setPending(conv, "a1")
            card = askCardComp.createObject(root, { ask: conv.ask })
            submitSpy.target = conv.ask
            cancelSpy.target = conv.ask
            submitSpy.clear()
            cancelSpy.clear()
            // 卡片翻页/进预览后行是重建的：没排版前叠在一起，点哪行都命中最后
            // 一行（threaded 渲染下本机 RHI 复现）。等一帧渲染再点；polish 在同帧
            // 渲染之前，waitForPolish 对子树不生效
            verify(waitForRendering(card), "ask 卡片首帧落定")
        }

        function cleanup() {
            submitSpy.target = null
            cancelSpy.target = null
            if (card !== null) card.destroy()
            card = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_render_and_header_nav() {
            verify(card.open, "pending 即显示")
            verify(conv.ask.pending, "控制器 pending")
            const question = findChild(card, "askQuestionText")
            verify(question !== null)
            compare(question.text, "数据库选哪一个？")
            const prev = findChild(card, "askPrevButton")
            const next = findChild(card, "askNextButton")
            verify(prev !== null && next !== null)
            verify(!prev.enabled, "首题 < 禁用")
            compare(next.highlight, false, "非末题 > 不高亮")
            mouseClick(next, next.width / 2, next.height / 2)
            compare(conv.ask.page, 1, "> 进入下一题")
            verify(prev.enabled, "次题 < 可用")
            compare(next.highlight, true, "末题 > 主色高亮 = 预览入口")
            mouseClick(prev, prev.width / 2, prev.height / 2)
            compare(conv.ask.page, 0, "< 回上一题")
            verify(conv.ask.otherText === "", "Other 草稿随页")
        }

        function test_single_advances_multi_toggles_and_preview_submit() {
            const option0 = findChild(card, "askOptionRow_0")
            verify(option0 !== null, "选项行存在")
            mouseClick(option0, option0.width / 2, option0.height / 2)
            compare(conv.ask.page, 1, "单选点选自动下一题")
            verify(conv.ask.selectedAt(0) === false, "当前页取消旧选择态")
            verify(waitForRendering(card), "翻页后的选项行落定")
            const multi0 = findChild(card, "askOptionRow_0")
            const multi1 = findChild(card, "askOptionRow_1")
            verify(multi0 !== null && multi1 !== null)
            mouseClick(multi0, multi0.width / 2, multi0.height / 2)
            mouseClick(multi1, multi1.width / 2, multi1.height / 2)
            compare(conv.ask.page, 1, "多选切换不推进")
            verify(conv.ask.selectedAt(0) && conv.ask.selectedAt(1))
            const next = findChild(card, "askNextButton")
            mouseClick(next, next.width / 2, next.height / 2)
            verify(conv.ask.previewMode, "末题 > 进入预览")
            verify(waitForRendering(card), "预览页落定")
            compare(conv.ask.previewItems.length, 2)
            verify(conv.ask.answeredCount === 2)
            const submit = findChild(card, "askSubmitButton")
            verify(submit !== null && submit.visible, "预览页有提交按钮")
            mouseClick(submit, submit.width / 2, submit.height / 2)
            compare(submitSpy.count, 1, "点击提交发 submitRequested")
            const args = submitSpy.signalArguments[0]
            compare(args[0], "a1")
            compare(args[1].length, 2)
            compare(args[1][1].labels.length, 2, "多选题 labels 两项")
            verify(conv.ask.submitting, "提交中态")
        }

        function test_preview_row_returns_to_question() {
            conv.ask.pickOption(0)
            conv.ask.pickOption(0)
            conv.ask.next()
            verify(conv.ask.previewMode)
            verify(waitForRendering(card), "预览页落定")
            const row = findChild(card, "askPreviewRow_1")
            verify(row !== null, "预览行存在")
            mouseClick(row, row.width / 2, row.height / 2)
            verify(!conv.ask.previewMode)
            compare(conv.ask.page, 1, "点预览行回到对应题")
            verify(conv.ask.selectedAt(0), "草稿保留")
        }

        function test_other_input_single_exclusive() {
            const other = findChild(card, "askOtherInput")
            verify(other !== null, "Other 输入框存在")
            other.text = "MySQL 也可以"
            compare(conv.ask.otherOn, true, "有字即选中 Other")
            compare(conv.ask.selectedAt(0), false, "单选 Other 与选项互斥")
            conv.ask.next()
            conv.ask.next()
            const items = conv.ask.previewItems
            compare(items[0].kind, "custom", "Other 仅文字按 custom 进预览")
            compare(items[0].text, "MySQL 也可以")
        }

        function test_other_selection_not_stale_after_page_change() {
            const other = findChild(card, "askOtherInput")
            verify(other !== null)
            other.text = "MySQL 也可以"
            compare(conv.ask.otherOn, true)
            const otherRow = findChild(card, "askOtherRow")
            verify(otherRow !== null && otherRow.selected)
            conv.ask.next()
            wait(40)
            compare(conv.ask.otherOn, false, "翻页后 otherOn 落 false")
            compare(otherRow.selected, false, "翻页后 Other 行不残留上一题选中态")
            const option0 = findChild(card, "askOptionRow_0")
            verify(option0 !== null)
            compare(option0.selected, false, "新页选项不残留旧页选中态")
        }

        function test_keyboard_and_escape_ignore() {
            card.forceActiveFocus()
            wait(10)
            keyClick(Qt.Key_Down)
            compare(conv.ask.activeRow, 0, "↓ 高亮首行")
            keyClick(Qt.Key_Space)
            compare(conv.ask.page, 1, "Space 单选选中并推进")
            keyClick(Qt.Key_Left)
            compare(conv.ask.page, 0, "← 回上一题")
            keyClick(Qt.Key_Escape)
            compare(cancelSpy.count, 1, "首题 Esc = 忽略")
        }
    }

    TestCase {
        name: "AskFocusPolicy"
        when: windowShown

        property PianoConversation conv: null
        property AskCard card: null

        function init() {
            conv = root.makeConversation()
            card = askCardComp.createObject(root, { ask: conv.ask })
            probeFocus.forceActiveFocus()
            wait(20)
        }

        function cleanup() {
            if (card !== null) card.destroy()
            card = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_pending_does_not_steal_composer_focus() {
            verify(probeFocus.activeFocus, "焦点在外部输入框")
            root.setPending(conv, "a1")
            wait(50)
            verify(card.open, "提问卡已显示")
            verify(probeFocus.activeFocus, "pending 到达不抢 Composer 焦点")
            verify(!card.activeFocus, "卡片不自动持焦")
        }
    }

    TestCase {
        name: "AskCardLongContent"
        when: windowShown

        property PianoConversation conv: null
        property AskCard card: null

        function init() {
            conv = root.makeConversation()
            const desc = "说明文字".repeat(100).slice(0, 400)
            const options = []
            for (let i = 0; i < 4; ++i)
                options.push({ label: "选项" + i, description: desc })
            conv.handleFrame({
                event: "ask",
                pending: {
                    callId: "long",
                    taskId: 7,
                    createdAt: 1,
                    questions: [{
                        header: "数据库与迁移策略",
                        question: "问题题干".repeat(100).slice(0, 500),
                        multiSelect: false,
                        options: options
                    }]
                }
            })
            card = askCardComp.createObject(root, { ask: conv.ask })
            wait(40)
        }

        function cleanup() {
            if (card !== null) card.destroy()
            card = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_header_width_and_body_scroll() {
            const label = findChild(card, "askHeaderLabel")
            verify(label !== null)
            compare(label.text, "数据库与迁移策略")
            verify(label.width >= label.implicitWidth - 1, "长 header 不被压到 40px")
            const flick = findChild(card, "askBodyFlick")
            verify(flick !== null, "内容滚动容器在场")
            verify(flick.contentHeight > flick.height, "长内容触发滚动")
            verify(flick.interactive, "滚动可交互")
            verify(card.height <= 720 * 0.6 + 2, "卡片高度受父容器 60% 约束")
        }
    }

    TestCase {
        name: "AskPendingLane"
        when: windowShown

        property PianoConversation conv: null
        property TranscriptView view: null

        function init() {
            conv = root.makeConversation()
            conv.handleFrame({
                event: "view",
                value: {
                    conversation: {},
                    docs: {},
                    entries: [
                        { id: 1, kind: "pi.user", model: [{ role: "user", content: "问一下" }] },
                        {
                            id: 2, kind: "pi.assistant",
                            model: [{
                                role: "assistant", stopReason: "toolUse",
                                content: [{
                                    type: "toolCall", id: "ask-1", name: "ask_user_question",
                                    arguments: { questions: root.twoQuestions }
                                }]
                            }]
                        }
                    ]
                }
            })
            view = viewComp.createObject(root, { conversation: conv })
            view.listView.forceLayout()
            wait(80)
        }

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_pending_toolcard_stays_compact() {
            const gate = view.listView.itemAtIndex(1)
            verify(gate !== null)
            const card = findChild(gate, "toolCard")
            verify(card !== null)
            verify(card.askPendingLane, "待答走 ask pending lane")
            verify(card.height <= 36, "待答行只渲染紧凑 head，不展开参数 JSON")
            const body = findChild(card, "toolCardBody")
            verify(body !== null)
            compare(body.active, false, "展开详情未激活")
            verify(root.textIn(card, "向用户提问 · 等待回答"), "紧凑等待摘要")
            verify(!root.textIn(card, "数据库选哪一个？"), "不把参数 JSON 画进转录")
        }
    }

    TestCase {
        name: "AskResultCard"
        when: windowShown

        property PianoConversation conv: null
        property ToolCard card: null

        function pushAskResult(details) {
            conv.handleFrame({
                event: "view",
                value: {
                    conversation: {},
                    docs: {},
                    entries: [
                        { id: 1, kind: "pi.user", model: [{ role: "user", content: "问一下" }] },
                        {
                            id: 2, kind: "pi.assistant",
                            model: [{
                                role: "assistant", stopReason: "toolUse",
                                content: [{
                                    type: "toolCall", id: "ask-1", name: "ask_user_question",
                                    arguments: { questions: root.twoQuestions }
                                }]
                            }]
                        },
                        {
                            id: 3, kind: "pi.tool-result",
                            model: [{
                                role: "toolResult", toolCallId: "ask-1",
                                toolName: "ask_user_question", isError: false,
                                content: [{ type: "text", text: "用户已答" }],
                                details: details
                            }]
                        }
                    ]
                }
            })
        }

        function init() {
            conv = root.makeConversation()
        }

        function cleanup() {
            if (card !== null) card.destroy()
            card = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_answers_receipt_expand_and_content() {
            pushAskResult({
                kind: "answers",
                answers: [
                    { kind: "option", labels: ["PostgreSQL"], text: "沿用 15" },
                    { kind: "option", labels: ["增量迁移", "双写切换"] }
                ]
            })
            card = toolCardComp.createObject(root, { toolModel: conv.toolCalls, callId: "ask-1" })
            wait(20)
            verify(card.askLane && card.askResultLane, "ask 结果走回执卡分支")
            const receipt = findChild(card, "askResultCard")
            verify(receipt !== null && receipt.visible, "回执卡在场")
            verify(card.height > 30, "回执卡占高而不是工具摘要行")
            compare(receipt.open, false, "默认折叠（最后一行默认展开由 PianoMessageBlocks 注入）")
            card.expanded = true
            compare(receipt.open, true, "ToolCard 展开 ↔ 回执展开")
            wait(10)
            // 用 textIn 深搜断言渲染内容
            verify(root.textIn(receipt, "提问 · 2 个问题"), "标题")
            verify(root.textIn(receipt, "已提交"), "状态")
            verify(root.textIn(receipt, "PostgreSQL"), "选项 chip")
            verify(root.textIn(receipt, "补充：沿用 15"), "补充文字")
            verify(root.textIn(receipt, "双写切换"), "多选第二项")
        }

        function test_quiet_states() {
            pushAskResult({ kind: "cancelled" })
            card = toolCardComp.createObject(root, { toolModel: conv.toolCalls, callId: "ask-1" })
            wait(20)
            verify(card.askResultLane, "quiet 也走回执卡")
            const receipt = findChild(card, "askResultCard")
            verify(receipt !== null)
            verify(root.textIn(receipt, "已跳过"), "cancelled 标题")
            verify(root.textIn(receipt, "你跳过了这次提问"), "cancelled 文案")
        }
    }


    TestCase {
        name: "AskReceiptInTranscript"
        when: windowShown

        property PianoConversation conv: null
        property TranscriptView view: null

        function init() {
            conv = root.makeConversation()
            conv.handleFrame({
                event: "view",
                value: {
                    conversation: {},
                    docs: {},
                    entries: [
                        { id: 1, kind: "pi.user", model: [{ role: "user", content: "问一下" }] },
                        {
                            id: 2, kind: "pi.assistant",
                            model: [{
                                role: "assistant", stopReason: "toolUse",
                                content: [{
                                    type: "toolCall", id: "ask-1", name: "ask_user_question",
                                    arguments: { questions: root.twoQuestions }
                                }]
                            }]
                        },
                        {
                            id: 3, kind: "pi.tool-result",
                            model: [{
                                role: "toolResult", toolCallId: "ask-1",
                                toolName: "ask_user_question", isError: false,
                                content: [{ type: "text", text: "用户已答" }],
                                details: {
                                    kind: "answers",
                                    answers: [
                                        { kind: "option", labels: ["PostgreSQL"] },
                                        { kind: "option", labels: ["增量迁移"] }
                                    ]
                                }
                            }]
                        }
                    ]
                }
            })
            view = viewComp.createObject(root, { conversation: conv })
            view.listView.forceLayout()
            wait(80)
        }

        function cleanup() {
            if (view !== null) view.destroy()
            view = null
            if (conv !== null) conv.destroy()
            conv = null
        }

        function test_last_row_receipt_defaults_open() {
            const gate = view.listView.itemAtIndex(1)
            verify(gate !== null, "assistant 行已实例化")
            const card = findChild(gate, "toolCard")
            verify(card !== null, "工具卡已实例化")
            verify(card.askResultLane, "走回执卡分支")
            verify(card.expanded, "最后一行回执默认展开（沿用 pi-app）")
            const receipt = findChild(card, "askResultCard")
            verify(receipt !== null && receipt.visible)
            verify(root.textIn(receipt, "PostgreSQL") && root.textIn(receipt, "增量迁移"))
            // 新转录行到来 → 不再是最后一行 → 自动折回
            conv.handleFrame({
                event: "view",
                value: {
                    conversation: {},
                    docs: {},
                    entries: [
                        { id: 1, kind: "pi.user", model: [{ role: "user", content: "问一下" }] },
                        {
                            id: 2, kind: "pi.assistant",
                            model: [{
                                role: "assistant", stopReason: "toolUse",
                                content: [{
                                    type: "toolCall", id: "ask-1", name: "ask_user_question",
                                    arguments: { questions: root.twoQuestions }
                                }]
                            }]
                        },
                        {
                            id: 3, kind: "pi.tool-result",
                            model: [{
                                role: "toolResult", toolCallId: "ask-1",
                                toolName: "ask_user_question", isError: false,
                                content: [{ type: "text", text: "用户已答" }],
                                details: {
                                    kind: "answers",
                                    answers: [
                                        { kind: "option", labels: ["PostgreSQL"] },
                                        { kind: "option", labels: ["增量迁移"] }
                                    ]
                                }
                            }]
                        },
                        { id: 4, kind: "pi.user", model: [{ role: "user", content: "继续" }] }
                    ]
                }
            })
            wait(80)
            verify(!card.expanded, "新行到来后回执自动折回")
        }

        function test_manual_collapse_survives_delegate_rebuild() {
            const gate = view.listView.itemAtIndex(1)
            verify(gate !== null)
            const card = findChild(gate, "toolCard")
            verify(card !== null && card.expanded, "最后一行回执默认展开")
            card.expanded = false
            wait(30)
            verify(findChild(gate, "toolCard") !== null)
            // 重建 delegate（同一 conversation 重新挂一个 TranscriptView）仍保持收起
            view.destroy()
            view = viewComp.createObject(root, { conversation: conv })
            view.listView.forceLayout()
            wait(80)
            const gate2 = view.listView.itemAtIndex(1)
            verify(gate2 !== null)
            const card2 = findChild(gate2, "toolCard")
            verify(card2 !== null)
            verify(!card2.expanded, "手动收起经 delegate 重建仍保持")
        }
    }

    function findAll(obj, pred, acc) {
        const out = acc || []
        if (pred(obj)) out.push(obj)
        for (let i = 0; i < obj.children.length; ++i) findAll(obj.children[i], pred, out)
        return out
    }

    function textIn(item, needle) {
        const texts = root.findAll(item, function(o) { return o instanceof Text })
        for (let i = 0; i < texts.length; ++i) {
            if (String(texts[i].text).indexOf(needle) >= 0) return true
        }
        return false
    }
}

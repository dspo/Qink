// P3-H 泳道 QtQuick.Test 用例（qmltestrunner）：queue/steer 面板 + subagent 下钻
// 归约 + todo 卡（整表替换 / 快照恢复）+ rowActionsComp 注入槽位契约。
// 数据面走生产 TranscriptStore.reduce 单出口（TranscriptView 承载行模型）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import "../fixtures/session_v3_asset.js" as SessionFixture
import Steer
import StreamDown

Item {
    id: root

    width: 720
    height: 900

    // 生产转录视图（归约入口）：TranscriptStore.reduce 语义的证据面
    TranscriptView {
        id: tv
        anchors.fill: parent
    }

    // rowActionsComp 槽位契约（I 泳道 RowActions.qml 经 sheet 注入的同一面）
    Component {
        id: fakeRowActions

        Item {
            objectName: "fakeRowActions"
            implicitWidth: 60
            implicitHeight: 18
        }
    }

    QueuePanel {
        id: panel
        anchors.top: parent.bottom
        width: 400
        items: [
            { id: "q1", lane: "steering", text: "先跑 lint" },
            { id: "q2", lane: "follow_up", text: "补充用例" }
        ]
    }

    TodoCard {
        id: todoCard
        anchors.top: panel.bottom
        anchors.topMargin: 8
        width: 400
        itemsJson: JSON.stringify([
            { content: "已完成项", status: "completed" },
            { content: "进行中项", status: "in_progress", activeForm: "正在做" },
            { content: "待办项", status: "pending" }
        ])
    }

    SubagentCard {
        id: subCard
        anchors.top: todoCard.bottom
        anchors.topMargin: 8
        width: 400
        status: "completed"
        pairLabel: "t9"
        stepsJson: JSON.stringify([
            { turn: 1, tools: ["grep"], text: "" },
            { turn: 2, tools: ["read"], text: "找到 3 处引用" },
            { turn: 2, tools: [], text: "建议 LRU 上限", final: true }
        ])
    }

    TestCase {
        name: "SubagentReduce"

        function test_subagent_events_aggregate_and_pair() {
            tv.clearAll()
            // task 工具行先于子会话事件（业务 dispatch 前发 tool_execution_start）
            tv.reduce({ type: "tool_execution_start", toolCallId: "t9", name: "task", title: "委派核对" })
            tv.reduce({ type: "subagent_start", childSessionId: "child-9", subagentType: "explore",
                promptChars: 10, promptExcerpt: "核对 heightCache 引用点" })
            tv.reduce({ type: "subagent_progress", childSessionId: "child-9", turn: 1,
                tools: ["grep"], textChars: 0, textExcerpt: "" })
            tv.reduce({ type: "subagent_progress", childSessionId: "child-9", turn: 2,
                tools: ["read"], textChars: 24, textExcerpt: "找到 3 处引用" })
            tv.reduce({ type: "subagent_end", childSessionId: "child-9", subagentType: "explore",
                turns: 2, isError: false, summary: "建议 LRU 上限" })

            compare(tv.rowCount, 2)
            const tool = tv.rowsModel.get(0)
            compare(tool.kind, "tool")
            const toolMeta = JSON.parse(tool.metaJson)
            compare(toolMeta.subagentId, "child-9")

            const sub = tv.rowsModel.get(1)
            compare(sub.kind, "subagent")
            compare(sub.rowId, "child-9")
            compare(sub.toolStatus, "completed")
            const steps = JSON.parse(sub.childrenJson)
            compare(steps.length, 3)
            compare(steps[0].tools.join(","), "grep")
            verify(steps[2].final === true)
            compare(steps[2].text, "建议 LRU 上限")
            const subMeta = JSON.parse(sub.metaJson)
            compare(subMeta.pairToolCallId, "t9")
            // 配对工具行的下钻终态快照整表写入
            const toolMeta2 = JSON.parse(tv.rowsModel.get(0).metaJson)
            compare(toolMeta2.pairSteps.length, 3)
        }
    }

    TestCase {
        name: "TodoReduce"

        function test_todo_details_and_snapshot_restore() {
            tv.clearAll()
            // 实时路径：todo_write 终态事件携 result.details.todos（业务 tools/todo.ts 面）
            tv.reduce({ type: "tool_execution_start", toolCallId: "tw", name: "todo_write", title: "清单" })
            tv.reduce({ type: "tool_execution_end", toolCallId: "tw", isError: false,
                result: { output: "updated todo list (2 items)",
                    details: { todos: [{ content: "a", status: "completed" }, { content: "b", status: "pending" }] } } })
            const tool = tv.rowsModel.get(0)
            compare(tool.toolKind, "todo")
            const meta = JSON.parse(tool.metaJson)
            compare(meta.todos.length, 2)
            compare(meta.todos[0].content, "a")

            // 快照恢复：custom entry（readTodos 同源）upsert 单行 latest-wins
            tv.reduce({ type: "custom", customType: "todo", rowSeq: 7,
                data: { items: [{ content: "旧", status: "pending" }] } })
            tv.reduce({ type: "custom", customType: "todo", rowSeq: 8,
                data: { items: [{ content: "新", status: "in_progress" }, { content: "x", status: "pending" }] } })
            let todoRows = 0
            for (let i = 0; i < tv.rowCount; i++) {
                if (tv.rowsModel.get(i).kind === "todo") {
                    todoRows++
                    compare(tv.rowsModel.get(i).rowId, "todo:latest")
                    const items = JSON.parse(tv.rowsModel.get(i).childrenJson)
                    compare(items.length, 2)
                    compare(items[0].content, "新")
                }
            }
            compare(todoRows, 1)
        }
    }

    TestCase {
        name: "RowActionsSlot"

        function test_row_actions_slot_guards_null_and_injects() {
            tv.clearAll()
            // null（本分支无 RowActions.qml）：槽位空，行正常渲染，无报错
            tv.rowActionsComp = null
            tv.reduce({ type: "user", id: "u-slot", text: "带动作槽的用户行" })
            // I-9：tryVerify 等 delegate 就位（固定 wait 负载下可闪红）。
            // 就绪判据取挂载点在位而非仅 item 非空：复用池换 kind 瞬间
            // itemAtIndex 可短暂返回旧 kind 池件（前序用例大回放填池后实证）
            tryVerify(function() {
                const it = tv.listView.itemAtIndex(tv.rowCount - 1)
                return it !== null && it !== undefined
                    && findChild(it, "rowActionsHost") !== null
            })
            const item0 = tv.listView.itemAtIndex(tv.rowCount - 1)
            verify(item0 !== null && item0 !== undefined)
            const host0 = findChild(item0, "rowActionsHost")
            verify(host0 !== null)
            compare(host0.item, null)

            // 非 null（I 泳道落地后同一注入面）：Loader 实例化注入组件
            tv.rowActionsComp = fakeRowActions
            tv.reduce({ type: "user", id: "u-slot2", text: "第二行" })
            tryVerify(function() {
                const it = tv.listView.itemAtIndex(tv.rowCount - 1)
                return it !== null && it !== undefined
                    && findChild(it, "rowActionsHost") !== null
            })
            const item1 = tv.listView.itemAtIndex(tv.rowCount - 1)
            const host1 = findChild(item1, "rowActionsHost")
            verify(host1 !== null)
            verify(host1.item !== null)
            compare(host1.item.objectName, "fakeRowActions")
            tv.rowActionsComp = null
        }
    }

    TestCase {
        name: "QueuePanelFace"
        when: windowShown

        function init() {
            panel.items = [
                { id: "q1", lane: "steering", text: "先跑 lint", mode: "steer", quotes: [] },
                { id: "q2", lane: "follow_up", text: "补充用例", mode: "queue", quotes: [] }
            ]
            panel.cancelDrag()
            wait(20)
        }

        function test_queue_panel_edit_remove_and_mode_signals() {
            const delBtn = findChild(panel, "queueDeleteBtn")
            verify(delBtn !== null)
            mouseClick(delBtn, 11, 11)
            verify(panelRemoveSpy.valid)
            compare(panelRemoveSpy.count, 1)
            compare(panelRemoveSpy.signalArguments[0][0], "q1")

            // 编辑移回：只发 id（文本与批注由宿主从快照取出回填 composer）
            const editBtn = findChild(panel, "queueEditBtn")
            verify(editBtn !== null)
            mouseClick(editBtn, 11, 11)
            verify(panelEditSpy.valid)
            compare(panelEditSpy.count, 1)
            compare(panelEditSpy.signalArguments[0][0], "q1")
            compare(panelEditSpy.signalArguments[0].length, 1)

            // 引导切换：两档直达（无「打断」死选项）
            const toggle = findChild(panel, "queueSteerToggle_1")
            verify(toggle !== null)
            mouseClick(toggle, 11, 11)
            verify(panelModeSpy.valid)
            compare(panelModeSpy.count, 1)
            compare(panelModeSpy.signalArguments[0][0], "q2")
            compare(panelModeSpy.signalArguments[0][1], "steer")
        }

        function test_paused_badge_driven_by_host() {
            panel.paused = true
            wait(20)
            const badge = findChild(panel, "queuePausedBadge")
            verify(badge !== null && badge.visible, "paused → 已暂停徽标")
            panel.paused = false
            compare(badge.visible, false)
        }
    }

    TestCase {
        name: "CardsFace"

        function test_todo_and_subagent_cards_parse() {
            // todo 卡：三态渲染（glyph + 文本双 cue；accessible 面含计数）
            verify(todoCard.items.length === 3)
            verify(todoCard.doneCount === 1)
            verify(todoCard.Accessible.name.indexOf("3") >= 0)
            // subagent 卡：步骤数 + 空数据占位（回放无下钻数据不假装）
            compare(subCard.steps.length, 3)
            verify(subCard.Accessible.name.indexOf("3") >= 0)
            const empty = emptySub.createObject(root)
            verify(empty !== null)
            compare(empty.steps.length, 0)
            empty.destroy()
        }
    }

    Component {
        id: emptySub

        SubagentCard {
            width: 300
            status: "in_progress"
            stepsJson: "[]"
        }
    }

    // ---- 泳道 A 修复回归：生产 ThinkingSheet 实例（bench 同款注入：
    // shellReporting 关、autoOpen 关；Composer 经 testmod 编辑器垫片实例化）----
    SheetHandle {
        id: sheetHandle
        sheetId: "wave3h"
    }
    SheetLifecycle {
        id: sheetLifecycle
        sheetId: "wave3h"
    }
    ThinkingSheet {
        id: sheet
        anchors.fill: parent
        sheetId: "thinking:wave3h-fix"
        handle: sheetHandle
        lifecycle: sheetLifecycle
        shellReporting: false
        autoOpen: false
    }
    // fresh sheet 夹具（首次 begin() 的回归：每用例新建实例）
    SheetHandle {
        id: freshHandle
        sheetId: "fresh"
    }
    SheetLifecycle {
        id: freshLifecycle
        sheetId: "fresh"
    }
    Component {
        id: freshSheetComp

        ThinkingSheet {
            width: 400
            height: 600
            sheetId: "thinking:fresh-begin"
            handle: freshHandle
            lifecycle: freshLifecycle
            shellReporting: false
            autoOpen: false
        }
    }

    TestCase {
        name: "ThinkingSheetMockQueue"

        function init() {
            ThinkingPort.close()
            sheet.queueItems = []
        }

        function test_begin_attaches_mock_endpoint() {
            // sheet 的会话端点经 ThinkingPort.attach 取得：mock 返回单例自身（sheet
            // 子件全经该端点收发，不再直连单例）
            sheet.begin()
            compare(sheet.session, ThinkingPort)
            compare(sheet.mockSession, true)
            ThinkingPort.close()
        }

        function test_fresh_begin_receives_mock_busy_and_usage() {
            // fresh sheet 首次 begin()：mock 时间线延后一轮事件循环起播，root.session
            // 赋值后 Connections.target 已重估——首帧 busy=true 与 context_usage 不得
            // 丢失（同步 open 会在绑定落定前发射，台架 busy 态 / 用量全丢）
            const fresh = freshSheetComp.createObject(root)
            verify(fresh !== null)
            fresh.begin()
            tryCompare(fresh, "busy", true, 3000)
            compare(fresh.hasContextUsage, true)
            compare(fresh.contextWindowTokens, 200000)
            ThinkingPort.close()
            fresh.destroy()
        }

        function test_mock_queue_ops_quotes_and_move_back() {
            // mock 镜像（B2）：入队冻结 quotes、改模式翻转 lane/premove、重排、编辑移回、
            // 清空；面板本身不持业务状态。
            sheet.busy = true
            sheet.queueItems = []
            sheet.routeSend("第一条", [{ text: "引用", comment: "批注" }], "queue")
            compare(sheet.queueItems.length, 1)
            compare(sheet.queueItems[0].quotes.length, 1, "入队冻结 quotes")
            compare(sheet.queueItems[0].lane, "follow_up")
            sheet.queueSetMode(String(sheet.queueItems[0].id), "steer")
            compare(sheet.queueItems[0].mode, "steer")
            compare(sheet.queueItems[0].lane, "steering", "mock 改模式翻转 lane（F4）")
            compare(sheet.queueItems[0].quotes.length, 1, "改模式保留 quotes")

            sheet.queueItems = [
                { id: "q1", lane: "steering", text: "一", mode: "steer",
                  quotes: [{ text: "引用", comment: "批注" }] },
                { id: "q2", lane: "follow_up", text: "二", mode: "queue", quotes: [] },
                { id: "q3", lane: "follow_up", text: "三", mode: "queue", quotes: [] }
            ]
            sheet.queueReorder("q3", "q2")
            compare(String(sheet.queueItems[1].id), "q3")
            compare(String(sheet.queueItems[2].id), "q2")

            const comp = sheet.composerItem
            comp.inputArea.clear()
            sheet.takeQueueEntry("q1")
            compare(sheet.queueItems.length, 2, "编辑移回从暂存摘除")
            verify(comp.inputArea.text.indexOf("一") >= 0, "文本回填输入框")
            compare(comp.activeQuotes.length, 1, "批注 chips 回填")
            wait(80)
            verify(comp.inputArea.activeFocus, "移回后焦点留输入框（restoreQuotes 不抢焦）")
            sheet.queueClear()
            compare(sheet.queueItems.length, 0, "清空")
            sheet.busy = false
        }

        function test_suggest_param_replace_keeps_command_prefix() {
            // D-1：参数领地接受替换从参数词首（replaceFrom 随命中携带）——
            // 接受参数候选后文本以 "/model " 开头。旧实现 hit 构造漏带
            // replaceFrom，接受回落 tokenStart（斜杠位），命令前缀被吞。
            const comp = sheet.composerItem
            const ed = comp.inputArea.editor
            const sug = comp.suggestWidget
            ed.forceActiveFocus()
            ed.text = "/mod"
            ed.cursorPosition = ed.text.length
            tryVerify(function() { return sug.open })
            sug.acceptCurrent()
            compare(ed.text, "/model ")
            compare(ed.cursorPosition, 7)
            // 参数领地：mock /model 的 provider 目录在弹
            tryVerify(function() { return sug.open && sug.items.length > 0 })
            ed.text = "/model an"
            ed.cursorPosition = ed.text.length
            tryVerify(function() {
                return sug.open && sug.items.length > 0
                    && String(sug.items[0].label).indexOf("anthropic/claude-opus-4-6") === 0
            })
            sug.acceptCurrent()
            verify(String(ed.text).indexOf("/model anthropic/claude-opus-4-6") === 0,
                "参数接受保留 /cmd 前缀：" + String(ed.text))
            ed.clear()
            sug.close()
        }

        function test_close_model_picker_restores_input_focus() {
            // D-204：关模型面板后焦点归还输入框（Esc/外点/选中三路径同收口）
            const comp = sheet.composerItem
            comp.openModelPicker()
            verify(comp.modelPickerOpen)
            comp.closeModelPicker()
            verify(!comp.modelPickerOpen)
            tryVerify(function() { return comp.inputArea.activeFocus })
        }
    }

    TestCase {
        name: "RowActionsWiring"

        function init() {
            ThinkingPort.close()
        }

        function test_user_row_actions_wired_and_content_height() {
            // D-101：RowActions row 生产接线（onLoaded 注入行快照）+ D-203：
            // implicitHeight 内容驱动（命令排 28、编辑态随编辑器撑开）。
            // 不 begin()（空闲端口直发）：routeSend 走 sendUser 直插用户行
            sheet.routeSend("修复泳道A的用户行", null, "queue")
            const tv = sheet.transcriptView
            let userRow = -1
            // I-9：tryVerify 等行落模型（固定 wait 负载下可闪红）
            tryVerify(function() {
                for (let i = tv.rowCount - 1; i >= 0; i--) {
                    const r = tv.rowsModel.get(i)
                    if (r.kind === "user" && String(r.text).indexOf("修复泳道A") === 0) {
                        userRow = i
                        return true
                    }
                }
                return false
            })
            const lv = tv.listView
            tryVerify(function() {
                const it = lv.itemAtIndex(tv.itemIndexForRow(userRow))
                return it !== null && it !== undefined
                    && findChild(it, "rowActionsHost") !== null
            })
            const host = findChild(lv.itemAtIndex(tv.itemIndexForRow(userRow)), "rowActionsHost")
            verify(host !== null)
            verify(host.item !== null, "生产 RowActions 已实例化（ThinkingSheet 注入）：active="
                + host.active + " compNull=" + (tv.rowActionsComp === null)
                + " status=" + (tv.rowActionsComp !== null ? tv.rowActionsComp.status : -1))
            const actions = host.item
            verify(actions.row !== null, "行快照已接线")
            compare(String(actions.row.kind), "user")
            compare(String(actions.row.text), "修复泳道A的用户行")
            verify(String(actions.row.rowId) !== "")
            compare(actions.implicitHeight, 24)
            actions.editing = true
            tryVerify(function() { return actions.implicitHeight > 24 })
            actions.editing = false
            compare(actions.implicitHeight, 24)
            ThinkingPort.abort("test")
        }

        function test_kind_gates_button_rows() {
            // D-202 三 kind 门控统一：user=改+分叉、turnHeader=重试+回卷、
            // assistant=分叉；无按钮形态（row null）零占位不留空条
            const comp = sheet.transcriptView.rowActionsComp
            verify(comp !== null, "生产注入组件已装配")
            const probe = comp.createObject(null, { row: null })
            compare(probe.implicitHeight, 0, "无按钮形态零占位")
            probe.row = { kind: "turnHeader", rowId: "turn:1", text: "轮 1", turnId: "1" }
            compare(probe.implicitHeight, 24, "轮头命令排（重试/回卷）")
            verify(findChild(probe, "rowActionRetry").visible)
            verify(findChild(probe, "rowActionRetry").enabled)
            verify(findChild(probe, "rowActionRewind").visible)
            verify(findChild(probe, "rowActionRewind").enabled)
            verify(!findChild(probe, "rowActionEdit").visible)
            verify(!findChild(probe, "rowActionFork").visible)
            probe.row = { kind: "assistant", rowId: "a1", text: "助手行" }
            compare(probe.implicitHeight, 24, "assistant 分叉排")
            verify(findChild(probe, "rowActionFork").visible)
            verify(findChild(probe, "rowActionFork").enabled)
            verify(!findChild(probe, "rowActionRetry").visible)
            verify(!findChild(probe, "rowActionRewind").visible)
            verify(!findChild(probe, "rowActionEdit").visible)
            probe.row = { kind: "assistant", rowId: "a2", text: "", turnId: "u0" }
            verify(!findChild(probe, "rowActionCopy").visible, "空文本不显示复制")
            verify(findChild(probe, "rowActionFork").visible)
            verify(findChild(probe, "rowActionRetry").visible)
            verify(findChild(probe, "rowActionRewind").visible)
            probe.destroy()
        }

        function test_replayed_session_keeps_retry_rewind() {
            // 快照回放（无 turn_start）user 行以 rowId 为轮身份，assistant 继承
            tv.clearAll()
            tv.rowActionsComp = sheet.transcriptView.rowActionsComp
            tv.reduce({ type: "message", rowSeq: 0,
                message: { role: "user", content: "回放提问" } })
            tv.reduce({ type: "message", rowSeq: 1,
                message: { role: "assistant", content: "回放回答" } })
            compare(tv.rowsModel.get(0).turnId, "u0")
            compare(tv.rowsModel.get(1).turnId, "u0")
            tryVerify(function() {
                const ai = tv.itemIndexForRowEntry(1, "assistantActions")
                const a = ai >= 0 ? tv.listView.itemAtIndex(ai) : null
                return a !== null && a !== undefined
                    && findChild(a, "assistantActionsHost") !== null
                    && findChild(a, "assistantActionsHost").item !== null
            })
            const aidx = tv.itemIndexForRowEntry(1, "assistantActions")
            const ahost = findChild(tv.listView.itemAtIndex(aidx), "assistantActionsHost")
            compare(String(ahost.item.row.turnId), "u0")
            verify(findChild(ahost.item, "rowActionRetry").visible)
            verify(findChild(ahost.item, "rowActionRetry").enabled)
            verify(findChild(ahost.item, "rowActionRewind").visible)
            verify(findChild(ahost.item, "rowActionCopy").visible)
            tv.rowActionsComp = null
        }

        function test_turn_header_and_assistant_actions_emit() {
            // 动作通路：轮头 retry / assistant fork 经 action() 上抛（bench
            // 无 ThinkingLink 语境 → 仅信号，由宿主接线兜底）
            const comp = sheet.transcriptView.rowActionsComp
            let probe = comp.createObject(null, { row: { kind: "turnHeader", rowId: "turn:1", text: "轮 1", turnId: "1" } })
            // BND-2 豁免：SignalSpy.target 换绑是测试有意指令式赋值（非绑定面）
            actionsSpy.target = probe
            actionsSpy.clear()
            probe.requestRetry()
            compare(actionsSpy.count, 1)
            compare(actionsSpy.signalArguments[0][0], "retry_turn")
            compare(actionsSpy.signalArguments[0][1].turnId, "1")
            probe.destroy()

            probe = comp.createObject(null, { row: { kind: "assistant", rowId: "a9", text: "助手行" } })
            actionsSpy.target = probe
            actionsSpy.clear()
            probe.requestFork("a9")
            compare(actionsSpy.count, 1)
            compare(actionsSpy.signalArguments[0][0], "fork_session")
            compare(actionsSpy.signalArguments[0][1].fromRowId, "a9")
            probe.destroy()
            actionsSpy.target = null
        }

        function test_turn_header_and_assistant_mounts_wired() {
            // 轮头不再挂动作面；assistant 行挂动作面（复制/分叉/重试/回卷，turnId 来自行）
            tv.clearAll()
            tv.rowActionsComp = sheet.transcriptView.rowActionsComp
            tv.reduce({ type: "turn_start", id: "t1", label: "轮 1" })
            tv.reduce({ type: "user", id: "u1", text: "第一问" })
            tv.reduce({ type: "turn_start", id: "t2", label: "轮 2" })
            tv.reduce({ type: "user", id: "u2", text: "第二问" })
            tv.reduce({ type: "message", role: "assistant", rowSeq: 9, text: "助手回答" })
            tv.jumpToRow(0)
            const lastRow = tv.rowCount - 1
            tryVerify(function() {
                const ai = tv.itemIndexForRowEntry(lastRow, "assistantActions")
                const a = ai >= 0 ? tv.listView.itemAtIndex(ai) : null
                return a !== null && a !== undefined
                    && findChild(a, "assistantActionsHost") !== null
                    && findChild(a, "assistantActionsHost").item !== null
            })
            const arow = tv.listView.itemAtIndex(
                tv.itemIndexForRowEntry(lastRow, "assistantActions"))
            verify(arow !== null)
            const ahost = findChild(arow, "assistantActionsHost")
            verify(ahost !== null && ahost.item !== null, "assistant 挂载点已实例化")
            compare(String(ahost.item.row.kind), "assistant")
            compare(String(ahost.item.row.rowId), "a9")
            compare(String(ahost.item.row.turnId), "t2")
            verify(findChild(ahost.item, "rowActionFork").visible)
            verify(findChild(ahost.item, "rowActionFork").enabled)
            verify(findChild(ahost.item, "rowActionRetry").visible)
            verify(findChild(ahost.item, "rowActionRewind").visible)
            verify(findChild(ahost.item, "rowActionCopy").visible)
            tv.rowActionsComp = null
        }

        function test_user_quoted_mount_wired() {
            // I-1：userQuoted 门套挂载（RowActions 契约头注三挂载点之一，
            // edit+fork）——行快照注入、铅笔/分叉可见、重试/回卷不显（非轮头）
            tv.clearAll()
            tv.rowActionsComp = sheet.transcriptView.rowActionsComp
            tv.reduce({ type: "user", entryId: "uq1", text: "引用后的提问",
                quotesJson: JSON.stringify([{ text: "被引段落", comment: "批注" }]) })
            compare(tv.rowsModel.get(tv.rowCount - 1).kind, "userQuoted")
            // 就绪判据取挂载点实例化在位（复用池换 kind 瞬间 item 非空不保证 kind）
            tryVerify(function() {
                const it = tv.listView.itemAtIndex(tv.rowCount - 1)
                if (it === null || it === undefined)
                    return false
                const h = findChild(it, "quotedActionsHost")
                return h !== null && h.item !== null
            })
            const gate = tv.listView.itemAtIndex(tv.rowCount - 1)
            const host = findChild(gate, "quotedActionsHost")
            verify(host !== null && host.item !== null, "userQuoted 挂载点已实例化")
            compare(String(host.item.row.kind), "userQuoted")
            compare(String(host.item.row.rowId), "uq1")
            compare(String(host.item.row.text), "引用后的提问")
            verify(findChild(host.item, "rowActionEdit").visible)
            verify(findChild(host.item, "rowActionFork").visible)
            verify(findChild(host.item, "rowActionFork").enabled)
            verify(!findChild(host.item, "rowActionRetry").visible)
            verify(!findChild(host.item, "rowActionRewind").visible)
            tv.rowActionsComp = null
        }
    }

    SignalSpy {
        id: actionsSpy
        signalName: "action"
    }

    TestCase {
        name: "ThinkingSheetTermination"

        function init() {
            needsTimeSpy.clear()
            doneSpy.clear()
            ThinkingPort.close()
            // busy draining 用例手置 busy 模拟 real 异步落定——mock 端口去重
            // 镜像不会再发 stateChanged，每用例复位防跨用例串态
            sheet.busy = false
            sheet.draining = false
            sheet.drainWatch.stop()
        }

        function test_idle_proceed_dones_immediately() {
            // D-405：空闲表（snapshot 场景不置 busy）proceed 后 done 即发，
            // 不等宽限（stateChanged 落定信号空闲态不会再发，旧实现干等
            // drainWatch 到点才兜底）
            sheet.sheetId = "thinking:snapshot-idle"
            sheet.begin()
            // D-404：forceHook 已登记为真强释（ThinkingPort.forceClose 面）
            verify(typeof sheetLifecycle.forceHook === "function")
            wait(160) // mock 快照投递（60ms 定时）
            verify(!sheet.busy, "snapshot 场景为空闲表")
            sheetLifecycle.requested("close")
            compare(needsTimeSpy.count, 1)
            sheetLifecycle.proceed(8000)
            tryVerify(function() { return doneSpy.count === 1 })
            compare(sheet.draining, false)
            verify(!sheet.drainWatch.running, "宽限看门狗未启用")
        }

        function test_busy_proceed_drains_until_settled() {
            // busy draining 路径（real 语义：close 异步 abort，busy 稍后才落定）：
            // mock 端口 close 同步清场且去重镜像不再发 stateChanged——手置
            // busy=true 模拟「运行中会话未落定」，proceed 须进 draining + 看门狗，
            // stateChanged(false) 落定才 done（不得抢跑快路径）
            sheet.sheetId = "thinking:snapshot-idle"
            sheet.begin()
            wait(160) // mock 快照投递
            sheet.busy = true
            sheetLifecycle.requested("close")
            sheetLifecycle.proceed(8000)
            compare(sheet.draining, true)
            verify(sheet.drainWatch.running, "宽限看门狗已启用")
            compare(doneSpy.count, 0, "busy 未落定不得抢跑 done")
            ThinkingPort.stateChanged(false, false, false)
            tryVerify(function() { return doneSpy.count === 1 })
            compare(sheet.draining, false)
            verify(!sheet.drainWatch.running)
            compare(sheet.busy, false)
        }

        function test_busy_proceed_grace_timeout_dones() {
            // 宽限到点兜底：busy 永不落定 → drainWatch 到点 done（宿主强释语义）
            sheet.sheetId = "thinking:snapshot-idle"
            sheet.begin()
            wait(160)
            sheet.busy = true
            sheetLifecycle.requested("close")
            sheetLifecycle.proceed(150)
            compare(sheet.draining, true)
            compare(doneSpy.count, 0)
            tryVerify(function() { return doneSpy.count === 1 })
            compare(sheet.draining, false)
            verify(!sheet.drainWatch.running)
        }

        function test_force_hook_force_closes_session() {
            // D-404：forceHook 走真强释（mock 体 = close 清场：会话寻址清空）
            sheet.sheetId = "thinking:snapshot-idle"
            sheet.begin()
            sheetLifecycle.forceHook()
            compare(ThinkingPort._session, "")
        }
    }

    SignalSpy {
        id: needsTimeSpy
        target: sheetLifecycle
        signalName: "needsTime"
    }
    SignalSpy {
        id: doneSpy
        target: sheetLifecycle
        signalName: "done"
    }

    // ---- D-403/D-102：StreamDocument 复位/重建单元回归 ----
    StreamDocument {
        id: reuseDoc
    }

    TestCase {
        name: "StreamDocumentReuse"

        function test_reset_rebuilds_from_current_text() {
            reuseDoc.setMarkdown("第一行文本")
            compare(reuseDoc.count, 1)
            compare(reuseDoc.firstBlockText, "第一行文本")
            reuseDoc.clear()
            compare(reuseDoc.count, 0)
            reuseDoc.setMarkdown("第二行不同文本")
            compare(reuseDoc.count, 1)
            compare(reuseDoc.firstBlockText, "第二行不同文本")
            compare(reuseDoc.source(), "第二行不同文本")
            reuseDoc.clear()
        }
    }

    SignalSpy {
        id: panelRemoveSpy
        target: panel
        signalName: "removeRequested"
    }
    SignalSpy {
        id: panelEditSpy
        target: panel
        signalName: "editRequested"
    }
    SignalSpy {
        id: panelModeSpy
        target: panel
        signalName: "modeChangeRequested"
    }

    // 评审 A3/A2 回归：abort/错误收尾开放轮、轮次身份守卫复用、错误便签可见
    TestCase {
        name: "TurnLifecycle"

        function test_aborted_settles_head_and_next_turn_independent() {
            tv.clearAll()
            tv.reduce({ type: "turn_start", id: "1", at: 1000 })
            tv.reduce({ type: "user", text: "第一轮", at: 1001 })
            tv.reduce({ type: "aborted", reason: "user", at: 1500 })
            compare(tv.rowsModel.get(0).durationMs, 500)
            // 开合单一通路：结算不动 open/folded（指示与内容可见性恒同步）
            compare(tv.rowsModel.get(0).open, true)
            compare(tv.rowsModel.get(1).folded, false)
            tv.reduce({ type: "turn_start", id: "2", at: 2000 })
            tv.reduce({ type: "user", text: "第二轮", at: 2001 })
            compare(tv.rowCount, 5) // head1 user1 abort便签 head2 user2
            compare(tv.rowsModel.get(3).kind, "turnHeader")
            compare(tv.rowsModel.get(3).turnId, "2")
            compare(tv.rowsModel.get(3).open, true)
            compare(tv.rowsModel.get(4).turnId, "2")
        }

        function test_turn_start_different_id_never_reuses_open_head() {
            tv.clearAll()
            tv.reduce({ type: "turn_start", id: "1", at: 1000 })
            tv.reduce({ type: "turn_start", id: "2", at: 1200 })
            compare(tv.rowCount, 2)
            compare(tv.rowsModel.get(0).durationMs, 200)
            compare(tv.rowsModel.get(0).open, true)
            compare(tv.rowsModel.get(1).open, true)
        }

        function test_error_event_yields_visible_note_and_settles() {
            tv.clearAll()
            tv.reduce({ type: "turn_start", id: "1", at: 1000 })
            tv.reduce({ type: "link_error", message: "sessions dir create failed: /x", at: 1100 })
            compare(tv.rowsModel.get(0).durationMs, 100)
            compare(tv.rowsModel.get(1).kind, "note")
            compare(tv.rowsModel.get(1).severity, "error")
            verify(tv.rowsModel.get(1).text.indexOf("sessions dir") >= 0)
        }

        function test_error_note_coerces_non_string_message() {
            // N-2：error/fatal/link_error 的 message 可能非字符串——String() 兜底，
            // 便签文本恒为 string（不把对象直接塞 Text）
            tv.clearAll()
            tv.reduce({ type: "turn_start", id: "1", at: 1000 })
            tv.reduce({ type: "fatal", message: { code: 42 }, at: 1100 })
            const note = tv.rowsModel.get(1)
            compare(note.kind, "note")
            compare(note.text, String({ code: 42 }), "对象 message 字符串化兜底")
        }
    }

    // 评审 B-2/N-3 回归：真实业务发行序（turn_start 先于 user）与轮身份即业务
    // turn 序号（ev.turn），drain 的 user 行（turn_end 之后发行）轮归属
    TestCase {
        name: "ProductionTurnOrder"

        function test_production_order_yields_single_header() {
            // 真实发送序：turn_start{turn} → user → assistant…（评审 B-2 复现序，
            // 旧行为会双开轮头）；turnId 直接用业务序号（N-3），user/assistant 同轮
            tv.clearAll()
            tv.reduce({ type: "turn_start", turn: 1, at: 1000 })
            tv.reduce({ type: "user", entryId: "a35d94bd", text: "你好", at: 1001 })
            tv.reduce({ type: "message_start", at: 1002 })
            tv.reduce({ type: "message_update", delta: "hi", at: 1003 })
            tv.reduce({ type: "message_end", entryId: "2dd7ab6d", at: 1004 })
            tv.reduce({ type: "turn_end", turn: 1, at: 1100 })
            let headers = 0
            let headerIdx = -1
            for (let i = 0; i < tv.rowCount; i++) {
                if (tv.rowsModel.get(i).kind === "turnHeader") {
                    headers++
                    headerIdx = i
                }
            }
            compare(headers, 1, "恰 1 个轮头（不双开）")
            compare(tv.rowsModel.get(headerIdx).turnId, "1", "轮身份即业务 turn 序号")
            compare(tv.rowsModel.get(headerIdx).durationMs, 100)
            const userIdx = headerIdx + 1
            compare(tv.rowsModel.get(userIdx).kind, "user")
            compare(tv.rowsModel.get(userIdx).turnId, "1")
            // B-4：live 行 rowId 即随落盘发行的 entry id（可解析形状，非 Date.now()）
            compare(tv.rowsModel.get(userIdx).rowId, "a35d94bd")
            compare(tv.rowsModel.get(userIdx + 1).kind, "assistant")
            compare(tv.rowsModel.get(userIdx + 1).turnId, "1")
            compare(tv.rowsModel.get(userIdx + 1).rowId, "2dd7ab6d",
                "message_end.entryId 回填 assistant 行 rowId")
        }

        function test_drain_user_row_joins_next_turn() {
            // drain 路径：steering/follow-up 的 user 行在 turn_end 之后发行——
            // 隐式开待定头，随后同轮 turn_start 原位认领（改身份不改行位）
            tv.clearAll()
            tv.reduce({ type: "turn_start", turn: 1, at: 1000 })
            tv.reduce({ type: "user", entryId: "u1", text: "第一问", at: 1001 })
            tv.reduce({ type: "message_end", entryId: "a1", at: 1050 })
            tv.reduce({ type: "turn_end", turn: 1, at: 1100 })
            tv.reduce({ type: "user", entryId: "u2", text: "补充一句", at: 1200 })
            tv.reduce({ type: "turn_start", turn: 2, at: 1300 })
            tv.reduce({ type: "message_end", entryId: "a2", at: 1400 })
            tv.reduce({ type: "turn_end", turn: 2, at: 1500 })
            let headers = []
            for (let i = 0; i < tv.rowCount; i++) {
                const r = tv.rowsModel.get(i)
                if (r.kind === "turnHeader")
                    headers.push({ turnId: r.turnId, open: r.open })
                else if (r.kind === "user" && r.text === "补充一句")
                    compare(r.turnId, "2", "drain user 行归属认领后的第 2 轮")
            }
            compare(headers.length, 2, "不双开：drain 行并入下一轮头")
            compare(headers[0].turnId, "1")
            compare(headers[1].turnId, "2")
            compare(headers[1].open, true)
        }

        function test_turn_header_is_hidden_and_rail_tracks_user_rows() {
            // 折叠轮头已退役：模型仍保留 turnHeader 行供兼容归约，但 UI 不再提供
            // toggleTurn；左侧 rail 按 user 行归约并带出 assistant 预览与 running。
            tv.clearAll()
            tv.reduce({ type: "turn_start", id: "1", at: 1000 })
            tv.reduce({ type: "user", entryId: "u1", text: "你好", at: 1001 })
            tv.reduce({ type: "message_start", at: 1002 })
            tv.reduce({ type: "message_update", delta: "回答", at: 1003 })
            tv.reduce({ type: "message_end", at: 1004 })
            tv.reduce({ type: "turn_end", id: "1", at: 1005 })
            compare(tv.rowsModel.get(0).kind, "turnHeader")
            compare(tv.toggleTurn, undefined, "折叠交互已移除")
            compare(tv.railItems.length, 1)
            compare(tv.railItems[0].userText, "你好")
            compare(tv.railItems[0].assistantText, "回答")
            compare(tv.railItems[0].running, false)
        }

        function test_v3_nested_snapshot_replay() {
            // M-1：真实业务 JSONL v3 嵌套形状（message.role/message.content）经
            // reduce 单出口回放——text 块提取、toolResult→工具行、custom todo 走卡
            tv.clearAll()
            tv.reduce({ type: "message", rowSeq: 0,
                message: { role: "user", content: "你有哪些工具？" } })
            tv.reduce({ type: "message", rowSeq: 1, message: {
                role: "assistant",
                content: [{ type: "text", text: "我有 Read/Bash 等工具" }] } })
            tv.reduce({ type: "message", rowSeq: 2, message: {
                role: "assistant",
                content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }] } })
            tv.reduce({ type: "message", rowSeq: 3, message: {
                role: "toolResult", toolCallId: "toolu_1", toolName: "Bash",
                content: [{ type: "text", text: "total 64" }] } })
            tv.reduce({ type: "custom", rowSeq: 4, customType: "todo",
                data: { items: [{ content: "收尾", status: "pending" }] } })
            compare(tv.rowCount, 5)
            compare(tv.rowsModel.get(0).kind, "user")
            compare(tv.rowsModel.get(0).text, "你有哪些工具？")
            compare(tv.rowsModel.get(0).rowId, "u0", "回放行 rowSeq 确定性 id")
            compare(tv.rowsModel.get(1).kind, "assistant")
            compare(tv.rowsModel.get(1).text, "我有 Read/Bash 等工具")
            compare(tv.rowsModel.get(2).kind, "assistant")
            compare(tv.rowsModel.get(3).kind, "tool", "toolResult 归约成工具行")
            compare(tv.rowsModel.get(3).toolName, "Bash")
            compare(tv.rowsModel.get(3).output, "total 64")
            compare(tv.rowsModel.get(3).toolStatus, "completed")
            compare(tv.rowsModel.get(4).kind, "todo")
        }

        function test_real_business_jsonl_replays_all_rows() {
            // M-1 §6 覆盖缺口：真实业务函数生成的会话资产喂 reduce——旧行为只认
            // 扁平形状，真实历史恢复空白（316 行只渲染 1 行）。资产由
            // tests/fixtures/gen_session_fixture.ts（bun 直调 business
            // session.appendMessage/appendCustomEntry）生成并随仓库提交
            //（session_v3.jsonl 规范资产；.js 模块为同一份记录的 qmltest 载体——
            // qmltest 的 XHR 默认禁 local file 读）。
            const lines = SessionFixture.lines()
            verify(lines.length >= 300, "资产 ≥300 条记录: " + lines.length)
            tv.clearAll()
            let users = 0
            let assistants = 0
            for (let i = 0; i < lines.length; i++) {
                const rec = JSON.parse(lines[i])
                rec.rowSeq = i
                tv.reduce(rec)
            }
            verify(tv.rowCount >= 300, "rowCount ≥ 300: " + tv.rowCount)
            for (let i = 0; i < tv.rowCount; i++) {
                const kind = tv.rowsModel.get(i).kind
                if (kind === "user") users++
                else if (kind === "assistant") assistants++
            }
            compare(users, 150)
            compare(assistants, 150)
            compare(tv.rowsModel.get(0).rowId, "u0")
            compare(tv.rowsModel.get(1).rowId, "a1")
            compare(tv.rowsModel.get(0).turnId, "u0")
            compare(tv.rowsModel.get(1).turnId, "u0",
                "回放 assistant 继承 user 行 rowId 作轮身份（retry/rewind 锚点）")
            for (let i = 0; i < tv.rowCount; i++) {
                const r = tv.rowsModel.get(i)
                if (r.kind === "user")
                    compare(r.turnId, r.rowId, "回放 user 轮身份 = rowId")
                else if (r.kind === "assistant")
                    verify(r.turnId !== "", "回放 assistant 行必须有 turnId")
            }
            // todo 快照恢复走 custom 分支（latest-wins 单行）
            let todos = 0
            for (let i = 0; i < tv.rowCount; i++)
                if (tv.rowsModel.get(i).kind === "todo") todos++
            compare(todos, 1)
        }
    }
}

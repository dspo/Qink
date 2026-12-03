// P3-H 泳道 QtQuick.Test 用例（qmltestrunner）：queue/steer 面板 + subagent 下钻
// 归约 + todo 卡（整表替换 / 快照恢复）+ rowActionsComp 注入槽位契约。
// 数据面走生产 TranscriptStore.reduce 单出口（TranscriptView 承载行模型）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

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
            wait(200)
            const item0 = tv.listView.itemAtIndex(tv.rowCount - 1)
            verify(item0 !== null && item0 !== undefined)
            const host0 = findChild(item0, "rowActionsHost")
            verify(host0 !== null)
            compare(host0.item, null)

            // 非 null（I 泳道落地后同一注入面）：Loader 实例化注入组件
            tv.rowActionsComp = fakeRowActions
            tv.reduce({ type: "user", id: "u-slot2", text: "第二行" })
            wait(200)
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

        function test_queue_panel_edit_and_remove_signals() {
            panel.expanded = true
            panel.editingId = ""
            wait(100)
            const row0 = findChild(panel, "queueDeleteBtn")
            verify(row0 !== null)
            // 删除：信号上抛宿主（real → queue_remove 命令；mock → 本地镜像）
            mouseClick(row0, 11, 11)
            verify(panelRemoveSpy.valid)
            compare(panelRemoveSpy.count, 1)
            compare(panelRemoveSpy.signalArguments[0][0], "q1")

            // 编辑：beginEdit 进行内编辑态，Return 提交 editRequested
            panel.beginEdit("q2")
            compare(panel.editingId, "q2")
            const editingRow = findChild(panel, "queueRow_1")
            verify(editingRow !== null)
            // 行内查找（不可见行的编辑面同样实例化，panel 级 findChild 会命中错行）
            const field = findChild(editingRow, "queueEditField")
            verify(field !== null)
            field.text = field.text + "X" // 编辑面置尾文本（键入面归手测；提交走真实按钮）
            const saveBtn = findChild(editingRow, "queueSaveBtn")
            verify(saveBtn !== null)
            mouseClick(saveBtn, 10, 10)
            verify(panelEditSpy.valid)
            compare(panelEditSpy.count, 1)
            compare(panelEditSpy.signalArguments[0][0], "q2")
            compare(panelEditSpy.signalArguments[0][1], "补充用例X")
            compare(panel.editingId, "")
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
}

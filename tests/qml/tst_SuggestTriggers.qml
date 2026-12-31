// SuggestTriggers 斜杠命令源 + SuggestWidget 键道回归（qmltestrunner）：
//   1) 命令源：单一命令表十一条（model/thinking/compact/rename/reset/new/history/
//      graph/export/help/quit），query 同步应答、模糊过滤、rich 高亮与 applyText
//      "/cmd "；空 query 列全表（表序）；
//   2) 触发形状：matchSlash（SuggestSources 同源）——"/" 起首 token 命中、纯文本
//      失配、参数领地 replaceFrom/replaceTo 为当前 token 完整区间；
//   3) 弹层键道：↑/↓/PageUp/PageDown 仅无修饰归候选导航；Enter/Tab/Esc 语义不变；
//   4) Composer 端到端：/model 三段（route + 可选 effort）键盘全链路、/thinking
//      七档、canonical 大小写、非法参数拒绝且保留草稿、/quit /export 在列、
//      光标在 token 中间整段替换、IME 组合态 liveText 即时可见但组合中不发送。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 400
    height: 300

    readonly property list<var> testModelRows: [
        { provider: "faux", providerName: "Faux", id: "faux-1", name: "Faux One" },
        { provider: "deepseek", providerName: "DeepSeek",
          id: "deepseek-v4.1-pro", name: "DeepSeek V4.1 Pro" }
    ]

    SuggestTriggers {
        id: triggers
    }

    // 键道用例的宿主编辑器（TextEdit 与 TextArea 同口径的 text/cursorPosition/
    // cursorRectangle/activeFocus 读写属性）
    TextEdit {
        id: editor

        width: 300
        height: 100
        text: "/mod"
    }

    SuggestWidget {
        id: widget

        editor: editor
        triggers: triggers.triggers
    }

    // Composer 端到端宿主
    Composer {
        id: comp
        width: 380
        anchors.bottom: parent.bottom
    }

    SignalSpy {
        id: acceptedSpy

        target: widget
        signalName: "accepted"
    }

    SignalSpy {
        id: commandSpy

        target: comp
        signalName: "commandRequested"
    }

    SignalSpy {
        id: composeSpy

        target: comp
        signalName: "compose"
    }

    SignalSpy {
        id: rejectSpy

        target: comp
        signalName: "commandRejected"
    }

    TestCase {
        name: "SuggestTriggers"
        when: windowShown

        function init() {
            acceptedSpy.clear()
            commandSpy.clear()
            composeSpy.clear()
            rejectSpy.clear()
            comp.catalogRowsOverride = root.testModelRows
            comp.clearDraft()
            comp.suggestWidget.close()
        }

        function cleanup() {
            comp.catalogRowsOverride = []
            comp.clearDraft()
            comp.suggestWidget.close()
        }

        // 同步应答探针：cb 在 query 返回前被调即 sync
        function probe(q) {
            const got = { sync: false, list: null }
            triggers.commandSource.query(q, function (list) {
                got.sync = true
                got.list = list
            })
            return got
        }

        function labels(list) {
            const out = []
            for (let i = 0; i < list.length; i++)
                out.push(list[i].label)
            return out
        }

        function putComposer(text, cursor) {
            const input = comp.inputArea
            comp.focusInput()
            input.text = text
            input.cursorPosition = cursor === undefined ? text.length : cursor
        }

        // ---- 1) 单一命令表：同步、同款模糊内核 ----
        function test_staticTableAnswersSynchronously() {
            const got = probe("mod")
            compare(got.sync, true, "静态表同步应答")
            compare(labels(got.list), ["model"])
            compare(got.list[0].applyText, "/model ", "接受后进参数补字领地")
            verify(got.list[0].rich.indexOf("<b>") >= 0, "rich 高亮标签在场")
        }

        function test_fullTableOnEmptyQuery() {
            compare(labels(probe("").list),
                    ["model", "thinking", "compact", "rename", "reset",
                     "new", "history", "graph", "export", "help", "quit"])
        }

        function test_unknownQueryIsEmpty() {
            compare(probe("zzz").list.length, 0)
        }

        // ---- 2) 触发形状（matchSlash 同源：行首「/」才触发）----
        function test_slashTriggerShape() {
            const hit = triggers.triggers[0].match("/mod")
            verify(hit !== null && hit !== undefined, "行首「/」token 命中")
            compare(Number(hit.tokenStart), 0)
            compare(String(hit.query), "mod")
            compare(Number(hit.replaceFrom), 0)
            compare(Number(hit.replaceTo), 4)
            compare(String(hit.command), "mod")
            compare(Number(hit.segmentIndex), -1)
            const argHit = triggers.triggers[0].match("/model gpt")
            verify(argHit !== null && argHit !== undefined, "参数领地命中")
            compare(String(argHit.query), "model gpt")
            compare(Number(argHit.replaceFrom), 7, "替换起点在参数词首（保留 /model ）")
            compare(Number(argHit.replaceTo), 10)
            compare(Number(argHit.segmentIndex), 0)
            compare(String(argHit.segmentQuery), "gpt")
            const third = triggers.triggers[0].match("/model gpt high")
            compare(Number(third.segmentIndex), 1)
            compare(String(third.segmentQuery), "high")
            compare(Number(third.replaceFrom), 11)
            compare(Number(third.replaceTo), 15)
            const plain = triggers.triggers[0].match("plain text")
            verify(plain === null || plain === undefined, "纯文本失配")
            const midLine = triggers.triggers[0].match("hello /mod")
            verify(midLine === null || midLine === undefined, "行中「/」不触发")
        }

        // ---- 3) 弹层键道：导航键的修饰键守卫 ----
        function test_popupNavigationKeysIgnoreCommandControlAlt() {
            widget.tokenStart = 0
            widget.items = [{ label: "a", rich: "a", icon: "", detail: "" }, { label: "b", rich: "b", icon: "", detail: "" }, { label: "c", rich: "c", icon: "", detail: "" }]
            widget.currentIndex = 0
            compare(widget.open, true)
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.ControlModifier }), false)
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.MetaModifier }), false)
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.AltModifier }), false)
            compare(widget.handleKey({ key: Qt.Key_PageDown, modifiers: Qt.ControlModifier | Qt.ShiftModifier }), false)
            // Shift+↑/↓ 是编辑器扩选：放行，不吞
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.ShiftModifier }), false)
            compare(widget.currentIndex, 0)
        }

        function test_popupNavigationKeysWorkWithoutThoseModifiers() {
            widget.tokenStart = 0
            widget.items = [{ label: "a", rich: "a", icon: "", detail: "" }, { label: "b", rich: "b", icon: "", detail: "" }, { label: "c", rich: "c", icon: "", detail: "" }]
            widget.currentIndex = 0
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.NoModifier }), true)
            compare(widget.currentIndex, 1)
            compare(widget.handleKey({ key: Qt.Key_PageUp, modifiers: Qt.NoModifier }), true)
            compare(widget.currentIndex, 0)
            compare(widget.handleKey({ key: Qt.Key_Escape, modifiers: Qt.NoModifier }), true)
            compare(widget.open, false)
        }

        function test_popupAcceptSemantics() {
            editor.text = "/mod"
            editor.cursorPosition = 4
            widget.tokenStart = 0
            widget.replaceFrom = -1
            widget.replaceTo = -1
            widget.items = [{ label: "model", rich: "model", icon: "", detail: "", applyText: "/model " }]
            widget.currentIndex = 0
            acceptedSpy.clear()
            compare(widget.handleKey({ key: Qt.Key_Enter, modifiers: Qt.NoModifier }), true)
            compare(acceptedSpy.count, 1)
            compare(editor.text, "/model ")
        }

        // ---- 4) Composer 端到端 ----
        function test_typingSlashOpensPopup() {
            const input = comp.inputArea
            comp.focusInput()
            tryVerify(function() { return input.activeFocus })
            input.text = "/"
            input.cursorPosition = 1
            tryVerify(function() { return comp.suggestWidget.open }, 500, "键入 / 弹候选")
            compare(comp.suggestWidget.items.length, 11, "候选 = 单一命令表十一条")
            input.text = ""
            input.cursorPosition = 0
        }

        function test_acceptInsertsCommandPrefix() {
            const input = comp.inputArea
            comp.focusInput()
            input.text = "/mod"
            input.cursorPosition = 4
            tryVerify(function() { return comp.suggestWidget.open }, 500)
            compare(widgetHandleEnter(), true, "Enter 归弹层（接受不发送）")
            compare(input.text, "/model ", "接受插入命令前缀")
            compare(composeSpy.count, 0, "接受补全不发送")
            compare(commandSpy.count, 0)
        }

        function test_cursorMidTokenReplacesWholeToken() {
            putComposer("/model", 3) // /mo|del
            tryVerify(function() { return comp.suggestWidget.open }, 500)
            compare(comp.suggestWidget.items[0].label, "model")
            keyClick(Qt.Key_Return)
            compare(comp.inputArea.liveText, "/model ", "整段替换当前 token，无 'el' 残留")
        }

        // shim 编辑器内 Enter 经包装键道上抛（suggest 开态先吃）
        function widgetHandleEnter() {
            return comp.suggestWidget.handleKey({ key: Qt.Key_Return, modifiers: Qt.NoModifier })
        }

        function test_sendKnownCommandEmitsCommandRequested() {
            putComposer("/model faux/faux-1")
            tryVerify(function() { return !comp.suggestWidget.open }, 500)
            keyClick(Qt.Key_Return)
            compare(commandSpy.count, 1, "已知命令上抛 commandRequested")
            compare(commandSpy.signalArguments[0][0], "model", "name 不带 /")
            compare(commandSpy.signalArguments[0][1], "faux/faux-1", "args = 余部去前导空白")
            compare(composeSpy.count, 0, "命令不走 compose")
            compare(comp.inputArea.text, "", "命令发送清框")
        }

        function test_sendKnownCommandWithoutArgs() {
            // 无参命令两拍发送：第一拍 Enter 接受补全（"help" → "/help "，弹层因参数
            // 领地无候选而收起），第二拍 Enter 经 parseSlash 上抛 commandRequested
            putComposer("/help")
            tryVerify(function() { return comp.suggestWidget.open }, 500)
            keyClick(Qt.Key_Return)
            compare(comp.inputArea.text, "/help ", "第一拍接受补全")
            tryVerify(function() { return !comp.suggestWidget.open }, 500)
            keyClick(Qt.Key_Return)
            compare(commandSpy.count, 1)
            compare(commandSpy.signalArguments[0][0], "help")
            compare(commandSpy.signalArguments[0][1], "", "无参数为空串")
            compare(composeSpy.count, 0, "命令不走 compose")
        }

        function test_sendUnknownSlashAsPlainText() {
            comp.insertText("/nope 未知命令")
            keyClick(Qt.Key_Return)
            compare(composeSpy.count, 1, "未知 /x 按纯文本 compose")
            compare(composeSpy.signalArguments[0][0], "/nope 未知命令")
            compare(composeSpy.signalArguments[0][2], "followUp", "缺省发送道 followUp")
            compare(commandSpy.count, 0)
        }

        function test_plainTextStillComposes() {
            comp.insertText("普通消息")
            keyClick(Qt.Key_Return)
            compare(composeSpy.count, 1)
            compare(composeSpy.signalArguments[0][0], "普通消息")
            compare(commandSpy.count, 0)
        }

        // /model 无参键盘路径：Enter 接受命令 → "/model " 列全部模型；Esc 关候选；
        // 再 Enter 发送 /model（PianoSheet.modelCommand("") 开选择器）
        function test_modelThreeSegmentKeyboardFlow() {
            putComposer("/model")
            tryVerify(function() { return comp.suggestWidget.open }, 500)
            keyClick(Qt.Key_Return)
            compare(comp.inputArea.liveText, "/model ")
            tryVerify(function() {
                return comp.suggestWidget.open && comp.suggestWidget.items.length === 2
            }, 500, "/model  + 空 route 列全部模型")
            compare(comp.suggestWidget.items[0].label, "faux/faux-1")
            compare(comp.suggestWidget.items[0].applyText, "faux/faux-1 ",
                    "模型候选接受后追加空格进入可选 effort 段")
            keyClick(Qt.Key_Return)
            compare(comp.inputArea.liveText, "/model faux/faux-1 ")
            tryVerify(function() { return !comp.suggestWidget.open }, 500,
                       "可选 effort 空段 settle 收弹层")
            keyClick(Qt.Key_Return)
            compare(commandSpy.count, 1)
            compare(commandSpy.signalArguments[0][0], "model")
            compare(commandSpy.signalArguments[0][1], "faux/faux-1")
            compare(comp.inputArea.liveText, "", "发送后清稿")
        }

        function test_modelNoArgKeyboardPath() {
            putComposer("/model")
            tryVerify(function() { return comp.suggestWidget.open }, 500)
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !comp.suggestWidget.open }, 500, "Esc 关候选")
            keyClick(Qt.Key_Return)
            compare(commandSpy.count, 1)
            compare(commandSpy.signalArguments[0][0], "model")
            compare(commandSpy.signalArguments[0][1], "", "无参 /model 上抛空 args")
            compare(composeSpy.count, 0)
        }

        function test_modelEffortSegmentAndCanonicalSettle() {
            putComposer("/model faux/faux-1 h")
            tryVerify(function() {
                return comp.suggestWidget.open && comp.suggestWidget.items.length === 2
            }, 500, "第三段 h 出 effort 候选")
            compare(labels(comp.suggestWidget.items), ["high", "xhigh"])
            keyClick(Qt.Key_Return)
            compare(comp.inputArea.liveText, "/model faux/faux-1 high",
                    "接受 effort 只替换当前 token，模型 token 未被吞")
            tryVerify(function() { return !comp.suggestWidget.open }, 500,
                       "effort 精确匹配 settle")
            keyClick(Qt.Key_Return)
            compare(commandSpy.count, 1)
            compare(commandSpy.signalArguments[0][0], "model")
            compare(commandSpy.signalArguments[0][1], "faux/faux-1 high")

            commandSpy.clear()
            comp.clearDraft()
            putComposer("/model faux/faux-1 HIGH")
            tryVerify(function() { return !comp.suggestWidget.open }, 500,
                       "大写 effort 走 lowercase canonical settle")
            keyClick(Qt.Key_Return)
            compare(commandSpy.count, 1)
            compare(commandSpy.signalArguments[0][1], "faux/faux-1 high",
                    "校验输出 canonical 小写 effort")
        }

        function test_thinkingSevenLevelsAndCanonical() {
            putComposer("/thinking")
            tryVerify(function() { return comp.suggestWidget.open }, 500)
            keyClick(Qt.Key_Return)
            compare(comp.inputArea.liveText, "/thinking ")
            tryVerify(function() {
                return comp.suggestWidget.open && comp.suggestWidget.items.length === 7
            }, 500, "/thinking  + 空档位列七档")
            compare(labels(comp.suggestWidget.items),
                    ["off", "minimal", "low", "medium", "high", "xhigh", "max"])
            keyClick(Qt.Key_Return)
            compare(comp.inputArea.liveText, "/thinking off")
            tryVerify(function() { return !comp.suggestWidget.open }, 500,
                       "档位精确匹配 settle")
            keyClick(Qt.Key_Return)
            compare(commandSpy.count, 1)
            compare(commandSpy.signalArguments[0][0], "thinking")
            compare(commandSpy.signalArguments[0][1], "off")

            commandSpy.clear()
            comp.clearDraft()
            putComposer("/thinking HIGH")
            tryVerify(function() { return !comp.suggestWidget.open }, 500)
            keyClick(Qt.Key_Return)
            compare(commandSpy.count, 1)
            compare(commandSpy.signalArguments[0][1], "high", "thinking 大写 canonical 归一")
        }

        function test_invalidCommandsRejectAndKeepDraft() {
            putComposer("/model nope/x")
            keyClick(Qt.Key_Return)
            compare(commandSpy.count, 0)
            compare(composeSpy.count, 0)
            compare(rejectSpy.count, 1, "未知模型 → commandRejected")
            compare(comp.inputArea.liveText, "/model nope/x", "校验失败保留草稿")

            rejectSpy.clear()
            comp.clearDraft()
            putComposer("/model faux/faux-1 ultra")
            keyClick(Qt.Key_Return)
            compare(rejectSpy.count, 1, "无效 effort → commandRejected")
            compare(comp.inputArea.liveText, "/model faux/faux-1 ultra", "草稿保留")

            rejectSpy.clear()
            comp.clearDraft()
            putComposer("/model faux/faux-1 high extra")
            keyClick(Qt.Key_Return)
            compare(rejectSpy.count, 1, "多余参数 → commandRejected")
            compare(comp.inputArea.liveText, "/model faux/faux-1 high extra")

            rejectSpy.clear()
            comp.clearDraft()
            putComposer("/thinking ultra")
            keyClick(Qt.Key_Return)
            compare(rejectSpy.count, 1, "非法 thinking 档位 → commandRejected")
            compare(comp.inputArea.liveText, "/thinking ultra")

            rejectSpy.clear()
            comp.clearDraft()
            comp.catalogRowsOverride = []
            putComposer("/model faux/faux-1")
            keyClick(Qt.Key_Return)
            compare(rejectSpy.count, 1, "空目录不猜拆分 → commandRejected")
            compare(comp.inputArea.liveText, "/model faux/faux-1")
        }

        function test_exportAndQuitInCommands() {
            putComposer("/expo")
            tryVerify(function() { return comp.suggestWidget.open }, 500)
            compare(comp.suggestWidget.items[0].label, "export")
            compare(comp.suggestWidget.items[0].applyText, "/export ")
            comp.clearDraft()
            putComposer("/qui")
            tryVerify(function() { return comp.suggestWidget.open }, 500)
            compare(comp.suggestWidget.items[0].label, "quit")
            compare(comp.suggestWidget.items[0].applyText, "/quit ")
        }

        function test_composingLiveTextSuggestsButCannotAcceptOrSend() {
            const input = comp.inputArea
            const ed = input.editor
            comp.clearDraft()
            comp.focusInput()
            tryVerify(function() { return input.activeFocus })
            ed.composePreedit("hello")
            compare(input.liveText, "hello", "liveText 含 preedit")
            compare(input.text, "", "text 仍剔除 preedit（兼容）")
            compare(comp.hasDraft, true, "组合态 hasDraft 即时可见")
            composeSpy.clear()
            comp.fire("followUp")
            compare(composeSpy.count, 0, "组合态 fire 不静默发送")
            compare(comp._gateHintVisible, true, "组合态 fire 给可见提示")
            ed.commitPreedit("")
            compare(input.liveText, "")

            ed.composePreedit("/mo")
            compare(input.liveText, "/mo")
            tryVerify(function() {
                return comp.suggestWidget.open && comp.suggestWidget.items.length > 0
                    && comp.suggestWidget.items[0].label === "model"
            }, 500, "组合态 liveText 驱动 / 补全候选")
            compare(comp.suggestWidget.handleKey({ key: Qt.Key_Return, modifiers: Qt.NoModifier }),
                    false, "组合态 Enter 不接受")
            comp.suggestWidget.acceptAt(0)
            compare(input.liveText, "/mo", "组合态 acceptAt 守卫")
            keyClick(Qt.Key_Return)
            compare(input.text, "", "组合态 Enter 不落入编辑器/不发送")
            compare(commandSpy.count, 0)
            ed.commitPreedit("/mo")
            compare(input.text, "/mo", "提交后落入 text")
            compare(input.liveText, "/mo")
            tryVerify(function() { return comp.suggestWidget.open }, 500)
            keyClick(Qt.Key_Return)
            compare(input.liveText, "/model ", "提交后 Enter 接受补全")
            tryVerify(function() {
                return comp.suggestWidget.open && comp.suggestWidget.items.length === 2
            }, 500)
            keyClick(Qt.Key_Return)
            compare(input.liveText, "/model faux/faux-1 ")
            tryVerify(function() { return !comp.suggestWidget.open }, 500)
            keyClick(Qt.Key_Return)
            compare(commandSpy.count, 1)
            compare(commandSpy.signalArguments[0][0], "model")
            compare(commandSpy.signalArguments[0][1], "faux/faux-1")
        }
    }
}

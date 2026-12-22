// SuggestTriggers 参数领地真源 + SuggestWidget 键道回归（qmltestrunner；issues-1222 #2）：
//   1) real 模式（session=ThinkingPort 且 mockMode=false）参数领地同步应答："/model <q>" 以
//      Composer 绑入的 modelRows（会话真清单，与 ModelPicker 同一份）做模糊子序列筛选
//      （deep12 → deepseek/deepseek-v4.1-flash-1218），label 为路由键、detail 为
//      provider · name；"/thinking <q>" 回档位；无参数表的命令（compact）诚实为空；
//   2) 命令领地（无空格）仍走 requestCommands 异步往返：不同步应答、pendingCb 占位，
//      commandsReady 回来后按 mergedTable 过滤；
//   3) mock 模式行为不变（命令/参数领地同步走 mock 表）；
//   4) 弹层键道：↑/↓/PageUp/PageDown 仅无 Command/Control/Alt 修饰时归候选导航，
//      带修饰的事件不吞、不改 currentIndex；Enter/Tab/Esc 语义不变。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 400
    height: 300

    // 会话端点绑单例（ThinkingPort : ThinkingSession）：mockMode 由单例属性驱动，
    // 与生产 sheet 经 ThinkingPort.attach 取得的 mock 端点同一对象
    SuggestTriggers {
        id: triggers
        session: ThinkingPort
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
    }

    SignalSpy {
        id: acceptedSpy

        target: widget
        signalName: "accepted"
    }

    TestCase {
        name: "SuggestTriggers"
        when: windowShown

        function init() {
            ThinkingPort.mockMode = true
            ThinkingPort.close()
            triggers.modelRows = []
        }

        function cleanup() {
            ThinkingPort.mockMode = true
            ThinkingPort.close()
        }

        // 会话真清单夹具（Composer.thinkingModels / piModels 同形状）
        function realRows() {
            return [
                { provider: "anthropic", providerName: "Anthropic", id: "claude-opus-4-6", name: "Claude Opus" },
                { provider: "deepseek", providerName: "DeepSeek", id: "deepseek-v4.1-flash-1218", name: "DeepSeek V4.1 Flash" },
                { provider: "deepseek", providerName: "DeepSeek", id: "deepseek-v4.1-pro", name: "DeepSeek V4.1 Pro" },
                { provider: "openai", providerName: "OpenAI", id: "gpt-5.3", name: "GPT-5.3" },
            ]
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

        // ---- 1) real 模式参数领地：同步、真清单、同款模糊 ----
        function test_realModelArgumentAnswersSynchronouslyFromBoundRows() {
            ThinkingPort.mockMode = false
            triggers.modelRows = realRows()
            const got = probe("model deep12")
            compare(got.sync, true)
            compare(labels(got.list), ["deepseek/deepseek-v4.1-flash-1218"])
            compare(got.list[0].detail, "DeepSeek \u00b7 DeepSeek V4.1 Flash")
            compare(got.list[0].kind, "argument")
            compare(triggers.commandSource.pendingCb, null)
        }

        function test_realModelArgumentEmptyQueryListsCatalogAndRanksPrefix() {
            ThinkingPort.mockMode = false
            triggers.modelRows = realRows()
            compare(labels(probe("model ").list), [
                "anthropic/claude-opus-4-6", "deepseek/deepseek-v4.1-flash-1218",
                "deepseek/deepseek-v4.1-pro", "openai/gpt-5.3"])
            // 前缀命中排前（deepseek/* 以 deep 起首），失配为空
            const deep = labels(probe("model deep").list)
            compare(deep.length, 2)
            verify(deep[0].indexOf("deepseek/") === 0 && deep[1].indexOf("deepseek/") === 0)
            compare(probe("model zzz").list.length, 0)
        }

        function test_realThinkingArgumentReturnsLadder() {
            ThinkingPort.mockMode = false
            const got = probe("thinking l")
            compare(got.sync, true)
            compare(labels(got.list), ["low", "minimal"])
            compare(got.list[0].detail, "thinking \u6863\u4f4d")
            compare(triggers.commandSource.pendingCb, null)
        }

        function test_realUnknownArgumentTerritoryIsEmpty() {
            ThinkingPort.mockMode = false
            const got = probe("compact x")
            compare(got.sync, true)
            compare(got.list.length, 0)
            compare(triggers.commandSource.pendingCb, null)
        }

        // matchSlash 允许 tab 分隔与多空格：参数领地按首个空白切、参数去前导空白
        function test_realArgumentSeparatorAcceptsTabAndExtraSpaces() {
            ThinkingPort.mockMode = false
            triggers.modelRows = realRows()
            compare(labels(probe("model\tdeep12").list), ["deepseek/deepseek-v4.1-flash-1218"])
            compare(labels(probe("model   deep12").list), ["deepseek/deepseek-v4.1-flash-1218"])
            compare(triggers.commandSource.pendingCb, null)
        }

        // ---- 2) real 模式命令领地：异步往返不变 ----
        function test_realCommandTerritoryStillGoesThroughRequestCommands() {
            ThinkingPort.mockMode = false
            const got = probe("mod")
            compare(got.sync, false)
            verify(triggers.commandSource.pendingCb !== null)
            compare(triggers.commandSource.pendingQuery, "mod")
            // 会话广告命令回来：本地五条在前去重，按 query 过滤
            triggers.commandSource.onCommandsReady([
                { name: "model", detail: "switch", args: "" },
                { name: "review", detail: "review", args: "" }
            ])
            compare(got.sync, true)
            compare(labels(got.list), ["model"])
            compare(triggers.commandSource.pendingCb, null)
        }

        // ---- 3) mock 模式：同步走 mock 表，不受 modelRows 影响 ----
        function test_mockModeKeepsMockTables() {
            compare(ThinkingPort.mockMode, true)
            triggers.modelRows = realRows()
            const args = probe("model glm")
            compare(args.sync, true)
            compare(args.list.length, 2)
            compare(labels(args.list).indexOf("zhipu/glm-5.3") >= 0, true)
            const cmds = probe("mod")
            compare(cmds.sync, true)
            compare(labels(cmds.list)[0], "model")
        }

        // ---- 4) 弹层键道：导航键的修饰键守卫 ----
        function test_popupNavigationKeysIgnoreCommandControlAlt() {
            widget.tokenStart = 0
            widget.items = [{ label: "a", rich: "a" }, { label: "b", rich: "b" }, { label: "c", rich: "c" }]
            widget.currentIndex = 0
            compare(widget.open, true)
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.ControlModifier }), false)
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.MetaModifier }), false)
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.AltModifier }), false)
            compare(widget.handleKey({ key: Qt.Key_PageDown, modifiers: Qt.ControlModifier | Qt.ShiftModifier }), false)
            compare(widget.handleKey({ key: Qt.Key_Up, modifiers: Qt.ControlModifier }), false)
            compare(widget.handleKey({ key: Qt.Key_PageUp, modifiers: Qt.MetaModifier }), false)
            // Shift+↑/↓ 是编辑器扩选：放行，不吞（与 ⇧←/→ 对称）
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.ShiftModifier }), false)
            compare(widget.handleKey({ key: Qt.Key_Up, modifiers: Qt.ShiftModifier }), false)
            compare(widget.currentIndex, 0)
        }

        function test_popupNavigationKeysWorkWithoutThoseModifiers() {
            widget.tokenStart = 0
            widget.items = [{ label: "a", rich: "a" }, { label: "b", rich: "b" }, { label: "c", rich: "c" }]
            widget.currentIndex = 0
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.NoModifier }), true)
            compare(widget.currentIndex, 1)
            // Shift+↓ 是编辑器扩选：放行不吞，currentIndex 不动；小键盘不算修饰、仍归弹层
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.ShiftModifier }), false)
            compare(widget.currentIndex, 1)
            compare(widget.handleKey({ key: Qt.Key_Down, modifiers: Qt.KeypadModifier }), true)
            compare(widget.currentIndex, 2)
            compare(widget.handleKey({ key: Qt.Key_PageUp, modifiers: Qt.NoModifier }), true)
            compare(widget.currentIndex, 0)
        }

        function test_popupAcceptAndEscapeSemanticsUnchanged() {
            editor.text = "/mod"
            editor.cursorPosition = 4
            widget.tokenStart = 0
            widget.replaceFrom = -1
            widget.items = [{ label: "/model ", rich: "/model " }]
            widget.currentIndex = 0
            acceptedSpy.clear()
            compare(widget.handleKey({ key: Qt.Key_Enter, modifiers: Qt.NoModifier }), true)
            compare(acceptedSpy.count, 1)
            compare(editor.text, "/model ")
            widget.tokenStart = 0
            widget.items = [{ label: "x", rich: "x" }]
            compare(widget.handleKey({ key: Qt.Key_Escape, modifiers: Qt.NoModifier }), true)
            compare(widget.open, false)
        }
    }
}

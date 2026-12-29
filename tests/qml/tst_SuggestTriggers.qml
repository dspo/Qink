// SuggestTriggers 斜杠命令源 + SuggestWidget 键道回归（qmltestrunner）：
//   1) 命令源：静态六条（model/thinking/compact/rename/new/help），query 同步应答、
//      模糊过滤（"mod" → model）、rich 高亮与 applyText "/cmd "（C++ commandItemsFrom
//      同一内核）；空 query 列全表（表序）；
//   2) 触发形状：matchSlash（SuggestSources 同源）——"/" 起首 token 命中、纯文本失配；
//   3) 弹层键道：↑/↓/PageUp/PageDown 仅无修饰归候选导航；Enter/Tab/Esc 语义不变；
//   4) Composer 端到端：键入 "/" 弹候选、Enter 接受补全、发送走 commandRequested
//     （"/model gpt" → ("model","gpt")；"/nope" 未知命令按纯文本 compose）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 400
    height: 300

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

    TestCase {
        name: "SuggestTriggers"
        when: windowShown

        function init() {
            acceptedSpy.clear()
            commandSpy.clear()
            composeSpy.clear()
            comp.clearDraft()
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

        // ---- 1) 静态命令表：同步、同款模糊内核 ----
        function test_staticTableAnswersSynchronously() {
            const got = probe("mod")
            compare(got.sync, true, "静态表同步应答")
            compare(labels(got.list), ["model"])
            compare(got.list[0].applyText, "/model ", "接受后进参数补字领地")
            verify(got.list[0].rich.indexOf("<b>") >= 0, "rich 高亮标签在场")
        }

        function test_fullTableOnEmptyQuery() {
            compare(labels(probe("").list),
                    ["model", "thinking", "compact", "rename", "reset", "new", "history", "graph", "help"])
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
            const argHit = triggers.triggers[0].match("/model gpt")
            verify(argHit !== null && argHit !== undefined, "参数领地命中")
            compare(String(argHit.query), "model gpt")
            compare(Number(argHit.replaceFrom), 7, "替换起点在参数词首（保留 /model ）")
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
            widget.items = [{ label: "model", rich: "model", icon: "", detail: "", applyText: "/model " }]
            widget.currentIndex = 0
            acceptedSpy.clear()
            compare(widget.handleKey({ key: Qt.Key_Enter, modifiers: Qt.NoModifier }), true)
            compare(acceptedSpy.count, 1)
            compare(editor.text, "/model ")
        }

        // ---- 4) Composer 端到端：弹候选 → 接受 → 发送走 commandRequested ----
        function test_typingSlashOpensPopup() {
            const input = comp.inputArea
            input.forceActiveFocus()
            tryVerify(function() { return input.activeFocus })
            input.text = "/"
            input.cursorPosition = 1
            tryVerify(function() { return comp.suggestWidget.open }, 500, "键入 / 弹候选")
            compare(comp.suggestWidget.items.length, 9, "候选 = 静态九条")
            input.text = ""
            input.cursorPosition = 0
        }

        function test_acceptInsertsCommandPrefix() {
            const input = comp.inputArea
            input.forceActiveFocus()
            input.text = "/mod"
            input.cursorPosition = 4
            tryVerify(function() { return comp.suggestWidget.open }, 500)
            compare(widgetHandleEnter(), true, "Enter 归弹层（接受不发送）")
            compare(input.text, "/model ", "接受插入命令前缀")
            compare(composeSpy.count, 0, "接受补全不发送")
            compare(commandSpy.count, 0)
        }

        // shim 编辑器内 Enter 经包装键道上抛（suggest 开态先吃）
        function widgetHandleEnter() {
            return comp.suggestWidget.handleKey({ key: Qt.Key_Return, modifiers: Qt.NoModifier })
        }

        function test_sendKnownCommandEmitsCommandRequested() {
            comp.insertText("/model gpt")
            keyClick(Qt.Key_Return)
            compare(commandSpy.count, 1, "已知命令上抛 commandRequested")
            compare(commandSpy.signalArguments[0][0], "model", "name 不带 /")
            compare(commandSpy.signalArguments[0][1], "gpt", "args = 余部去前导空白")
            compare(composeSpy.count, 0, "命令不走 compose")
            compare(comp.inputArea.text, "", "命令发送清框")
        }

        function test_sendKnownCommandWithoutArgs() {
            // 无参命令两拍发送：第一拍 Enter 接受补全（"help" → "/help "，弹层因参数
            // 领地无候选而收起），第二拍 Enter 经 parseSlash 上抛 commandRequested
            comp.insertText("/help")
            keyClick(Qt.Key_Return)
            compare(comp.inputArea.text, "/help ", "第一拍接受补全")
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
    }
}

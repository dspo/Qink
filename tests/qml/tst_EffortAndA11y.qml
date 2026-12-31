// 思考档位选择器 + 编辑器核心回归（qmltestrunner）：
//   1) thinking 档位公开面：七档菜单（pi 档位原词 off/minimal/low/medium/high/xhigh/max）、
//      checked 反映 conversation.thinkingLevel、菜单条目激活路径（select →
//      setThinkingLevel 直调；回放模式命令受理不产帧——档位真源回流由真机
//      / 台架验收，非法档严格不动（白名单单一源 thinkingLevels）；
//   2) suggest drop-up 不被裁：根卡 clip 恒关（clip 下沉工具条行），弹层
//      越卡顶可见；I-206 极窄地板工具条 clip 收容溢出；
//   3) 键盘三车道（durable 原词）：Enter=followUp、⌘/Ctrl+Enter=steer、
//      ⇧⌘/Ctrl+Shift+Enter=interrupt、Shift+Enter 换行；队首定位（busy + 空草稿
//      + Enter → focusQueueRequested(队首)）；
//   4) IME 组合态守卫：composing 与 inputMethodComposing 同源；组合中按键不进
//      suggest、不发送。
// busy / 收件箱来自 piano-harness/mock 录制回放（PianoReplay.load + replayStep）。
// 引擎件经 testmod QuickMirror.Editor 垫片（TextEdit 同签名）；EditorView 本体
// 与真实 EditorInput.qml 的双向同步/高度链/syncLineHeight/keyHandler 由
// quickmirror_editor_test（headless QQmlComponent 真件用例）覆盖。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 720
    height: 900

    readonly property url chatRecording: Qt.resolvedUrl("../../piano-harness/mock/chat.json")
    readonly property url queueRecording: Qt.resolvedUrl("../../piano-harness/mock/queue.json")

    // 生产 Composer（底缘锚定照生产 sheet 装配惯例：drop-up 上方有空间）
    Composer {
        id: comp
        width: 680
        anchors.bottom: parent.bottom
    }

    // 发送计数（组合态 Enter 不发送断言用）
    property int sendCount: 0
    Connections {
        target: comp.inputArea
        function onSendRequested() { root.sendCount++ }
    }

    SignalSpy { id: composeSpy; target: comp; signalName: "compose" }
    SignalSpy { id: focusQueueSpy; target: comp; signalName: "focusQueueRequested" }

    // busy 会话（chat 事件 0：pi.live.run 在场）；busy + 收件箱 4 行（queue 事件 0–4）
    function busyConversation() {
        const conv = PianoReplay.load(root.chatRecording, root)
        conv.replayStep()
        return conv
    }
    function queuedConversation() {
        const conv = PianoReplay.load(root.queueRecording, root)
        for (let i = 0; i < 5; i++)
            conv.replayStep()
        return conv
    }

    TestCase {
        name: "ThinkingLevelSelector"
        when: windowShown

        function init() {
            comp.conversation = null
        }

        function cleanup() {
            comp.conversation = null
        }

        function test_menu_has_seven_pi_levels() {
            comp.conversation = PianoReplay.load(root.chatRecording, root)
            comp.conversation.replayAll()
            const menu = comp.benchEffortMenu
            verify(menu !== null, "档位菜单探针可达")
            compare(menu.count, 7, "七档菜单（off/minimal/low/medium/high/xhigh/max）")
            compare(comp.thinkingLevels.length, 7, "thinkingLevels 单一源七档")
            const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
            for (let i = 0; i < menu.count; i++) {
                const item = menu.itemAt(i)
                verify(item !== null, "菜单条目 " + i + " 可达")
                compare(item.level, levels[i], "档位原词")
                compare(item.text, levels[i], "条目文本即英文档位字面量")
                compare(item.checked, rootSafeLevel(comp) === levels[i],
                        "checked 反映 conversation.thinkingLevel")
            }
            compare(comp.thinkingLevel, "off", "chat 录制档位缺省 off（durable Agent 解析）")
        }

        function rootSafeLevel(c) {
            return c.conversation !== null ? c.conversation.thinkingLevel : "off"
        }

        function test_menu_item_activation_wiring() {
            comp.conversation = PianoReplay.load(root.chatRecording, root)
            comp.conversation.replayAll()
            const menu = comp.benchEffortMenu
            const item = menu.itemAt(4) // high
            verify(item !== null)
            const triggerSpy = spyOn(item, "triggered")
            comp.openThinkingPicker()
            tryVerify(function() { return menu.visible }, 500, "openThinkingPicker 显式开档位菜单")
            item.trigger()
            compare(triggerSpy.count, 1, "菜单条目激活（onTriggered → setThinkingLevel 直调；回放不产帧）")
            compare(menu.visible, false, "选择后菜单收起")
            triggerSpy.destroy()
        }

        function spyOn(obj, signalName) {
            const spy = Qt.createQmlObject(
                "import QtQml; import QtTest; SignalSpy {}", root)
            spy.target = obj
            spy.signalName = signalName
            return spy
        }

        function test_thinking_button_reflects_level() {
            comp.conversation = PianoReplay.load(root.chatRecording, root)
            comp.conversation.replayAll()
            const btn = findChild(comp, "thinkingLevelButton")
            verify(btn !== null)
            compare(findChild(comp, "thinkingLevelButton").Accessible.name.indexOf("off") >= 0,
                    true, "读屏名含当前档位")
            const menu = comp.benchEffortMenu
            compare(menu.itemAt(0).checked, true, "当前档对钩")
        }

        function test_illegal_level_strictly_inert() {
            comp.conversation = PianoReplay.load(root.chatRecording, root)
            comp.conversation.replayAll()
            comp.setThinking("ultra")
            comp.setThinking("")
            comp.setThinking("HIGH")
            compare(comp.thinkingLevel, "off", "非法档严格不动真源（白名单单一源）")
        }

        function test_null_conversation_inert() {
            comp.setThinking("high")
            compare(comp.thinkingLevel, "off", "无会话端点档位面 no-op")
        }
    }

    TestCase {
        name: "SuggestDropUpNotClipped"
        when: windowShown

        function cleanup() {
            comp.width = 680
            comp.inputArea.clear()
            comp.suggestWidget.close()
        }

        function test_drop_up_visible_above_card() {
            comp.width = 680
            const ed = comp.inputArea.editor
            const sug = comp.suggestWidget
            ed.forceActiveFocus()
            ed.text = "/"
            ed.cursorPosition = ed.text.length
            tryVerify(function() { return sug.open })
            // drop-up：弹层顶边越卡顶（y<0）——根卡 clip 必须关，否则被裁
            verify(sug.y < 0, "drop-up 越卡顶：y=" + sug.y)
            verify(sug.visible, "弹层可见")
            verify(!comp.clip, "根卡 clip 恒关（浮层不裁，评审三轮）")
            // 高度帽保证弹层顶边不越窗（场景系）
            const sceneTop = sug.mapToItem(null, 0, 0).y
            verify(sceneTop >= 0, "弹层顶不越窗：" + sceneTop)
            ed.clear()
            sug.close()
        }

        function test_micro_floor_clip_sinks_to_toolbar() {
            // I-206 极窄地板：clip 下沉工具条行——卡恒不 clip，行内收容溢出
            comp.width = 160
            verify(!comp.clip, "极窄档根卡仍不 clip（浮层通路）")
            verify(comp.benchToolbar.clip, "极窄档工具条 clip 兜底")
            comp.width = 680
            verify(!comp.benchToolbar.clip, "正常宽不进渲染裁剪通路")
        }
    }

    TestCase {
        name: "KeyboardLanesAndFastTrack"
        when: windowShown

        function init() {
            comp.conversation = null
            comp.inputArea.clear()
            composeSpy.clear()
            focusQueueSpy.clear()
            wait(20)
        }

        function cleanup() {
            comp.conversation = null
            comp.inputArea.clear()
        }

        function test_keyboard_lanes() {
            const ed = comp.inputArea.editor
            comp.conversation = busyConversation()
            verify(comp.busy)
            ed.forceActiveFocus()
            ed.text = "draft-q"
            wait(30)
            keyClick(Qt.Key_Return)
            compare(composeSpy.count, 1)
            compare(composeSpy.signalArguments[0][2], "followUp", "Enter = 排队（followUp）")

            composeSpy.clear()
            ed.text = "draft-s"
            wait(30)
            keyClick(Qt.Key_Return, Qt.ControlModifier)
            compare(composeSpy.count, 1)
            compare(composeSpy.signalArguments[0][2], "steer", "⌘/Ctrl+Enter = 引导")

            composeSpy.clear()
            ed.text = "draft-i"
            wait(30)
            keyClick(Qt.Key_Return, Qt.ControlModifier | Qt.ShiftModifier)
            compare(composeSpy.count, 1)
            compare(composeSpy.signalArguments[0][2], "interrupt", "⇧⌘/Ctrl+Shift+Enter = 打断")

            composeSpy.clear()
            ed.text = "line"
            wait(30)
            keyClick(Qt.Key_Return, Qt.ShiftModifier)
            compare(composeSpy.count, 0, "Shift+Enter 换行不发送")
            comp.inputArea.clear()
        }

        function test_suggest_open_ctrl_enter_not_hijacked() {
            const ed = comp.inputArea.editor
            const sug = comp.suggestWidget
            comp.conversation = busyConversation()
            ed.forceActiveFocus()
            ed.text = "/"
            ed.cursorPosition = 1
            tryVerify(function() { return sug.open })
            composeSpy.clear()
            keyClick(Qt.Key_Return, Qt.ControlModifier)
            compare(composeSpy.count, 1, "suggest 开态 ⌘/Ctrl+Enter 仍发引导")
            compare(composeSpy.signalArguments[0][2], "steer")
            ed.clear()
            sug.close()
        }

        function test_empty_draft_focuses_queue_head() {
            const ed = comp.inputArea.editor
            const conv = queuedConversation()
            verify(conv.busy, "回放中 busy 在场")
            compare(conv.inbox.count, 4, "收件箱 4 行在场")
            comp.conversation = conv
            comp.inputArea.clear()
            ed.forceActiveFocus()
            focusQueueSpy.clear()
            keyClick(Qt.Key_Return)
            compare(focusQueueSpy.count, 1, "空草稿 Enter → 队首定位 聚焦队首")
            compare(focusQueueSpy.signalArguments[0][0], "12", "队首 = inbox 首行 submissionId")
            compare(composeSpy.count, 0, "队首定位 不走 compose")
        }
    }

    TestCase {
        name: "ComposingGuards"
        when: windowShown

        function cleanup() {
            comp.inputArea.clear()
            comp.suggestWidget.close()
        }

        function test_composing_single_source() {
            const ed = comp.inputArea.editor
            const area = comp.inputArea
            ed.forceActiveFocus()
            ed.clear()
            ed.composePreedit("nihao")
            verify(area.composing, "composePreedit 置位 composing")
            verify(area.inputMethodComposing, "inputMethodComposing 与 composing 同源")
            verify(ed.text === "", "preedit 暂态不进对外 text")
            compare(area.liveText, "nihao", "liveText 含 preedit")
            verify(comp.hasDraft, "组合态 hasDraft 即时可见")
            ed.commitPreedit("")
            verify(!area.composing, "取消复位 composing")
            verify(!area.inputMethodComposing, "取消复位 inputMethodComposing")
            compare(area.liveText, "", "取消组合后 liveText 恢复")
            verify(!comp.hasDraft, "取消后草稿判定回落")
        }

        function test_composing_keys_bypass_suggest_and_send() {
            const ed = comp.inputArea.editor
            const sug = comp.suggestWidget
            const area = comp.inputArea
            comp.focusInput()
            tryVerify(function() { return area.activeFocus })
            ed.text = "/"
            ed.cursorPosition = ed.text.length
            tryVerify(function() { return sug.open })
            ed.composePreedit("nihao")
            verify(area.composing)
            compare(area.liveText, "/nihao", "liveText = / + preedit")
            // 组合态允许 liveText 评估：无匹配命令候选 → 允许关闭/过滤
            tryVerify(function() { return !sug.open }, 500, "无候选时组合态可关闭旧弹层")
            // handleKey 组合态守卫：Enter/Tab/方向键全不截
            verify(!sug.handleKey({ key: Qt.Key_Return, modifiers: Qt.NoModifier }),
                "组合态 Enter 不进 suggest")
            verify(!sug.handleKey({ key: Qt.Key_Tab, modifiers: Qt.NoModifier }),
                "组合态 Tab 不进 suggest")
            const idx = sug.currentIndex
            root.sendCount = 0
            keyClick(Qt.Key_Down) // 组合中方向键归引擎/候选窗，suggest 不动
            compare(sug.currentIndex, idx, "组合态 Down 不移候选")
            keyClick(Qt.Key_Return) // 键道守卫前移：组合中不发送
            compare(root.sendCount, 0, "组合态 Enter 不发送")
            compare(area.text, "/", "组合态 Enter 不落入编辑器换行")
            ed.commitPreedit("")
            ed.clear()
            sug.close()
        }
    }
}

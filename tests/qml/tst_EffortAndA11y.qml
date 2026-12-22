// 三轮评审编辑器核心回归（qmltestrunner）：
//   1) set_effort 公开面：力度菜单选择 → mock port setEffort 收到合法档；
//      非法档严格不动（白名单单一源 effortLevels）；无 port 本地镜像兜底。
//   2) suggest drop-up 不被裁：根卡 clip 恒关（clip 下沉工具条行），弹层
//      越卡顶可见；I-206 极窄地板工具条 clip 收容溢出。
//   3) IME 组合态守卫：composing 与 inputMethodComposing 同源（QuickMirror
//      EditorView 单真源）；组合中按键不进 suggest（handleKey 守卫）、不发送
//      （键道守卫前移）。
// 引擎件经 testmod QuickMirror.Editor 垫片（TextEdit 同签名）；EditorView 本体
// 与真实 EditorInput.qml 的双向同步/高度链/syncLineHeight/keyHandler 由
// quickmirror_editor_test（headless QQmlComponent 真件用例）覆盖，真实装配
// 另由 editor_shots / integrate_shots / Steer 自检路径验证。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 720
    height: 900

    // mock port（opLink 注入缝）：记录 setEffort 收档，effort 可读真源
    QtObject {
        id: mockPort
        property var effortCalls: []
        property string effort: "off"
        function setEffort(level) {
            mockPort.effortCalls.push(level)
            mockPort.effort = level
        }
        function requestModels() {}
    }

    // 生产 Composer（底缘锚定照 ThinkingSheet 装配：drop-up 上方有空间）
    Composer {
        id: comp
        width: 680
        anchors.bottom: parent.bottom
        opLink: mockPort
    }

    // 发送计数（组合态 Enter 不发送断言用）
    property int sendCount: 0
    Connections {
        target: comp.inputArea
        function onSendRequested() { root.sendCount++ }
    }

    SignalSpy { id: composeSpy; target: comp; signalName: "compose" }
    SignalSpy { id: sendNowSpy; target: comp; signalName: "sendNowRequested" }

    TestCase {
        name: "EffortPublicSurface"
        when: windowShown

        function test_effort_menu_selection_reaches_port() {
            comp.setEffort("off")
            mockPort.effortCalls = []
            const menu = comp.benchEffortMenu
            verify(menu !== null, "力度菜单探针可达")
            compare(menu.count, 5, "五档菜单（off/low/medium/high/max）")
            const levels = ["off", "low", "medium", "high", "max"]
            for (let i = 0; i < menu.count; i++) {
                const item = menu.itemAt(i)
                verify(item !== null, "菜单条目 " + i + " 可达")
                compare(item.level, levels[i])
                item.trigger() // 菜单选择 → onTriggered → setEffort → port
                compare(mockPort.effort, levels[i], "port 收到合法档 " + levels[i])
                compare(comp.effort, levels[i], "opLink.effort 真源回读")
            }
            compare(mockPort.effortCalls.length, 5, "五档各恰一次")
        }

        function test_effort_illegal_level_strictly_inert() {
            comp.setEffort("high")
            mockPort.effortCalls = []
            comp.setEffort("ultra")
            comp.setEffort("")
            comp.setEffort("HIGH")
            compare(mockPort.effortCalls.length, 0, "非法档不发运维面")
            compare(comp.effort, "high", "非法档严格不动真源")
        }

        function test_effort_fallback_mirror_when_no_port() {
            // 无 ThinkingLink 语境（opLink null）：本地镜像兜底，非法档同样不动
            comp.opLink = null
            comp.setEffort("medium")
            compare(comp.effort, "medium", "镜像兜底生效")
            comp.setEffort("bogus")
            compare(comp.effort, "medium", "镜像面非法档不动")
            comp.opLink = mockPort
        }
    }

    TestCase {
        name: "SuggestDropUpNotClipped"
        when: windowShown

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
            comp.busy = false
            comp.inputArea.clear()
            comp.queueHeadId = ""
            comp.approvalPending = false
            composeSpy.clear()
            sendNowSpy.clear()
            wait(20)
        }

        function test_keyboard_lanes() {
            const ed = comp.inputArea.editor
            comp.busy = true
            ed.forceActiveFocus()
            ed.text = "draft-q"
            wait(30)
            keyClick(Qt.Key_Return)
            compare(composeSpy.count, 1)
            compare(composeSpy.signalArguments[0][2], "queue", "Enter = 排队")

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
            comp.busy = true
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

        function test_fast_track_empty_draft_head_and_approval_guard() {
            const ed = comp.inputArea.editor
            comp.busy = true
            comp.inputArea.clear()
            comp.queueHeadId = "q1"
            comp.approvalPending = false
            ed.forceActiveFocus()
            sendNowSpy.clear()
            keyClick(Qt.Key_Return)
            compare(sendNowSpy.count, 1, "空草稿 Enter → fast-track 立即发送队首")
            compare(sendNowSpy.signalArguments[0][0], "q1")

            comp.approvalPending = true
            sendNowSpy.clear()
            keyClick(Qt.Key_Return)
            compare(sendNowSpy.count, 0, "待决审批时不 fast-track")
        }
    }

    TestCase {
        name: "ComposingGuards"
        when: windowShown

        function test_composing_single_source() {
            const ed = comp.inputArea.editor
            const area = comp.inputArea
            ed.forceActiveFocus()
            ed.clear()
            ed.composePreedit("nihao")
            verify(area.composing, "composePreedit 置位 composing")
            verify(area.inputMethodComposing, "inputMethodComposing 与 composing 同源")
            verify(ed.text === "", "preedit 暂态不进对外 text")
            ed.commitPreedit("")
            verify(!area.composing, "取消复位 composing")
            verify(!area.inputMethodComposing, "取消复位 inputMethodComposing")
        }

        function test_composing_keys_bypass_suggest_and_send() {
            const ed = comp.inputArea.editor
            const sug = comp.suggestWidget
            ed.forceActiveFocus()
            ed.text = "/"
            ed.cursorPosition = ed.text.length
            tryVerify(function() { return sug.open })
            ed.composePreedit("nihao")
            verify(comp.inputArea.composing)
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
            verify(sug.open, "组合态 suggest 旧状态保留")
            ed.commitPreedit("")
            ed.clear()
            sug.close()
        }
    }
}
// RowActions（assistant 行级操作面）qmltest：复制 / 继续 / 分叉信号面，
// 会话端点用 piano-harness/mock/chat.json 录制回放（无 sidecar 进程）。
//   1) copy：copied 短态 + 剪贴板桥动作（文本经隐藏 TextEdit 进系统剪贴板）；
//   2) fork：forkRequested(entryId) 上抛（sheet 侧 forkFrom → 开新 sheet，本件不调）；
//   3) continue：仅 isLast && !conversation.busy 可用；点击直调 continueRun
//     （回放模式命令受理不产帧——调用面由 enabled 条件与点击不崩锁定）；
//   4) 非末行不显「继续」；busy 时禁用；renameRequested 为预留契约。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 400
    height: 300

    readonly property url chatRecording: Qt.resolvedUrl("../../piano-harness/mock/chat.json")

    // 收尾会话（busy/streaming 落 false，末条 assistant 条目 id = 13）
    property PianoConversation conversation: null

    RowActions {
        id: actions
        anchors.left: parent.left
        anchors.top: parent.top
        conversation: root.conversation
        entryId: "13"
        text: "回答正文"
        isLast: true
        hovered: true
    }

    SignalSpy { id: forkSpy; target: actions; signalName: "forkRequested" }

    Component {
        id: firstRowComp

        RowActions {
            conversation: root.conversation
            entryId: "9"
            text: "用户输入"
            isLast: false
            hovered: true
        }
    }

    TestCase {
        name: "RowActionsMenu"
        when: windowShown

        function init() {
            root.conversation = PianoReplay.load(root.chatRecording, root)
            root.conversation.replayAll()
            verify(!root.conversation.busy, "收尾会话不 busy")
            forkSpy.clear()
        }

        function cleanup() {
            root.conversation = null
        }

    function test_actions_visible_when_hovered() {
        verify(actions.visible, "hovered=true 显操作行")
        const copy = findChild(actions, "rowActionCopy")
        const fork = findChild(actions, "rowActionFork")
        const cont = findChild(actions, "rowActionContinue")
        verify(copy !== null && copy.visible, "复制钮在场（有文本）")
        verify(fork !== null && fork.visible, "分叉钮在场（有锚点）")
        verify(cont !== null && cont.visible, "末行「继续」在场")
        verify(cont.enabled, "不 busy 且末行 → 继续可用")
    }

    function test_height_invariant_regardless_of_hover() {
        // Piano 二期 #6：操作行恒高 24——hover 翻转只动 opacity，不改
        // implicitHeight/height（曾随 hover 在 0/24 间跳变，牵动 assistant
        // 行高 → 转录滚动位置上下闪烁）
        actions.hovered = true
        compare(actions.implicitHeight, 24, "hover 态恒高")
        compare(actions.height, 24, "hover 态布局高恒定")
        compare(actions.opacity, 1, "hover 态全显")
        actions.hovered = false
        compare(actions.implicitHeight, 24, "非 hover 态恒高")
        compare(actions.height, 24, "非 hover 态布局高恒定")
        tryCompare(actions, "opacity", 0, 2000, "非 hover 态隐没（120ms 渐隐）")
        const buttonsRow = findChild(actions, "rowActionsButtons")
        verify(buttonsRow !== null, "按钮行在场")
        compare(buttonsRow.enabled, false, "非 hover 态按钮交互关")
    }

        function test_copy_sets_copied_flag() {
            const copy = findChild(actions, "rowActionCopy")
            copy.clicked()
            compare(actions.copied, true, "复制后 copied 短态")
            tryVerify(function() { return !actions.copied }, 2000, "900ms 后短态自清")
        }

        function test_fork_emits_entry_anchor() {
            const fork = findChild(actions, "rowActionFork")
            fork.clicked()
            compare(forkSpy.count, 1, "分叉上抛 forkRequested")
            compare(forkSpy.signalArguments[0][0], "13", "锚点 = 条目 id 十进制串")
            forkSpy.clear()
            fork.clicked()
            compare(forkSpy.count, 1, "重复点击照常上抛（分发归 sheet）")
        }

        function test_continue_disabled_when_busy() {
            const busyConv = PianoReplay.load(root.chatRecording, root)
            busyConv.replayStep() // 事件 0：pi.live.run 在场
            verify(busyConv.busy, "回放中 busy 在场")
            root.conversation = busyConv
            wait(20)
            const cont = findChild(actions, "rowActionContinue")
            verify(cont !== null && cont.visible)
            verify(!cont.enabled, "busy → 继续禁用")
            // 点击禁用钮不得崩（canContinue 守卫双保险）
            cont.clicked()
        }

        function test_not_last_row_hides_continue() {
            const first = firstRowComp.createObject(root)
            verify(first !== null)
            wait(20)
            const cont = findChild(first, "rowActionContinue")
            verify(cont !== null && !cont.visible, "非末行不显「继续」")
            verify(findChild(first, "rowActionCopy") !== null, "复制钮仍在")
            verify(findChild(first, "rowActionFork") !== null, "分叉钮仍在")
            first.destroy()
        }

        function test_rename_signal_contract_exists() {
            // renameRequested 为预留契约（Phase 1 无 UI 入口）：信号存在可连
            const conn = Qt.createQmlObject(
                "import QtQml; Connections { target: actions; function onRenameRequested(t) { } }",
                actions)
            verify(conn !== null, "renameRequested 信号可订阅（预留契约）")
            conn.destroy()
        }
    }
}

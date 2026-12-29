// RowActions（assistant 行级操作面）qmltest：复制 / 继续 / 分叉信号面，
// 会话端点用 piano-harness/mock/chat.json 录制回放（无 sidecar 进程）。
//   1) copy：copied 短态 + 剪贴板桥动作（文本经隐藏 TextEdit 进系统剪贴板）；
//   2) fork：forkRequested(entryId) 上抛（sheet 侧 forkFrom → 开新 sheet，本件不调）；
//   3) continue：仅 isLast && !conversation.busy 可用；点击直调 continueRun
//     （回放模式命令受理不产帧——调用面由 enabled 条件与点击不崩锁定）；
//   4) 非末行不显「继续」；busy 时禁用；renameRequested 为预留契约；
//   5) 重试本轮 / 回卷文件（四期）：会话收尾即可用（不限末行），busy 或无会话禁用
//     （a11y 名标注「运行中」），点击上抛行条目 id（本轮首条 pi.user 由 sheet 自取）。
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
    SignalSpy { id: retrySpy; target: actions; signalName: "retryRequested" }
    SignalSpy { id: rewindSpy; target: actions; signalName: "rewindRequested" }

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

    // 动态实例（非末行）的信号探针
    Component {
        id: spyComp

        SignalSpy { }
    }

    TestCase {
        name: "RowActionsMenu"
        when: windowShown

        function init() {
            // 静态 actions 实例跨用例共享：hover 用例会把 hovered 落 false，复位
            actions.hovered = true
            root.conversation = PianoReplay.load(root.chatRecording, root)
            root.conversation.replayAll()
            verify(!root.conversation.busy, "收尾会话不 busy")
            forkSpy.clear()
            retrySpy.clear()
            rewindSpy.clear()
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

        // ---- 四期：重试本轮 / 回卷文件 ----

        function test_retry_and_rewind_enabled_when_idle() {
            verify(actions.canRetry, "收尾会话可重试 / 回卷")
            const retry = findChild(actions, "rowActionRetry")
            const rewind = findChild(actions, "rowActionRewind")
            verify(retry !== null && retry.visible, "重试钮在场")
            verify(rewind !== null && rewind.visible, "回卷钮在场")
            verify(retry.enabled, "非 busy → 重试可用")
            verify(rewind.enabled, "非 busy → 回卷可用")
            compare(retry.accessibleName, "重试本轮", "可用态 a11y 名")
            compare(rewind.accessibleName, "回卷本轮改动的文件", "可用态 a11y 名")
        }

        function test_retry_and_rewind_disabled_when_busy() {
            const busyConv = PianoReplay.load(root.chatRecording, root)
            busyConv.replayStep() // 事件 0：pi.live.run 在场
            verify(busyConv.busy, "回放中 busy 在场")
            root.conversation = busyConv
            wait(20)
            verify(!actions.canRetry, "busy → canRetry 落 false")
            const retry = findChild(actions, "rowActionRetry")
            const rewind = findChild(actions, "rowActionRewind")
            verify(retry !== null && rewind !== null)
            verify(!retry.enabled, "busy → 重试禁用")
            verify(!rewind.enabled, "busy → 回卷禁用")
            verify(retry.accessibleName.indexOf("运行中") >= 0, "重试 a11y 名标注运行中")
            verify(rewind.accessibleName.indexOf("运行中") >= 0, "回卷 a11y 名标注运行中")
            // 禁用钮点击（canRetry 守卫）不得上抛
            retry.clicked()
            rewind.clicked()
            compare(retrySpy.count, 0, "busy 点击重试不上抛")
            compare(rewindSpy.count, 0, "busy 点击回卷不上抛")
        }

        function test_retry_and_rewind_disabled_without_conversation() {
            root.conversation = null
            wait(20)
            verify(!actions.canRetry, "无会话 → canRetry 落 false")
            const retry = findChild(actions, "rowActionRetry")
            const rewind = findChild(actions, "rowActionRewind")
            verify(retry !== null && rewind !== null)
            verify(!retry.enabled, "无会话 → 重试禁用")
            verify(!rewind.enabled, "无会话 → 回卷禁用")
            verify(retry.accessibleName.indexOf("运行中") >= 0, "禁用态 a11y 名标注运行中")
            retry.clicked()
            rewind.clicked()
            compare(retrySpy.count, 0, "无会话点击重试不上抛")
            compare(rewindSpy.count, 0, "无会话点击回卷不上抛")
        }

        function test_retry_emits_row_entry_id() {
            const retry = findChild(actions, "rowActionRetry")
            verify(retry !== null && retry.enabled)
            retry.clicked()
            compare(retrySpy.count, 1, "重试上抛 retryRequested")
            compare(retrySpy.signalArguments[0][0], "13", "载荷 = 行条目 id 十进制串")
            compare(forkSpy.count, 0, "重试不触发分叉")
            compare(rewindSpy.count, 0, "重试不触发回卷")
        }

        function test_rewind_emits_row_entry_id() {
            const rewind = findChild(actions, "rowActionRewind")
            verify(rewind !== null && rewind.enabled)
            rewind.clicked()
            compare(rewindSpy.count, 1, "回卷上抛 rewindRequested")
            compare(rewindSpy.signalArguments[0][0], "13", "载荷 = 行条目 id 十进制串")
            compare(retrySpy.count, 0, "回卷不触发重试")
            compare(forkSpy.count, 0, "回卷不触发分叉")
        }

        // 键盘路径（Space / Enter 触发 clicked）与鼠标点击同路
        function test_retry_and_rewind_via_keyboard() {
            const retry = findChild(actions, "rowActionRetry")
            const rewind = findChild(actions, "rowActionRewind")
            verify(retry !== null && rewind !== null)
            retry.forceActiveFocus()
            tryVerify(function() { return retry.activeFocus }, 1000, "重试钮取焦")
            keyClick(Qt.Key_Space)
            compare(retrySpy.count, 1, "Space 触发重试")
            compare(retrySpy.signalArguments[0][0], "13")
            rewind.forceActiveFocus()
            tryVerify(function() { return rewind.activeFocus }, 1000, "回卷钮取焦")
            keyClick(Qt.Key_Return)
            compare(rewindSpy.count, 1, "Enter 触发回卷")
            compare(rewindSpy.signalArguments[0][0], "13")
        }

        // 重试 / 回卷按「本轮」，不限末行：非末行（条目 9）照常可用并上抛本行 id
        function test_retry_and_rewind_available_on_non_last_row() {
            const first = firstRowComp.createObject(root)
            verify(first !== null)
            wait(20)
            const retry = findChild(first, "rowActionRetry")
            const rewind = findChild(first, "rowActionRewind")
            verify(retry !== null && retry.visible && retry.enabled, "非末行重试在场可用")
            verify(rewind !== null && rewind.visible && rewind.enabled, "非末行回卷在场可用")
            const retryFirst = spyComp.createObject(root)
            const rewindFirst = spyComp.createObject(root)
            retryFirst.target = first
            retryFirst.signalName = "retryRequested"
            rewindFirst.target = first
            rewindFirst.signalName = "rewindRequested"
            retry.clicked()
            rewind.clicked()
            compare(retryFirst.count, 1, "非末行重试上抛")
            compare(retryFirst.signalArguments[0][0], "9", "载荷 = 非末行条目 id")
            compare(rewindFirst.count, 1, "非末行回卷上抛")
            compare(rewindFirst.signalArguments[0][0], "9", "载荷 = 非末行条目 id")
            compare(retrySpy.count, 0, "末行 actions 的重试 spy 不计入")
            compare(rewindSpy.count, 0, "末行 actions 的回卷 spy 不计入")
            retryFirst.destroy()
            rewindFirst.destroy()
            first.destroy()
        }
    }
}

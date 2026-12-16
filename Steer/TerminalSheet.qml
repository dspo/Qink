pragma ComponentBehavior: Bound
import QtQuick

// 「终端」sheet 的 body（docs/terminal-architecture.md §7）：
//   - TerminalItem 填充 body；qml 承载 + restore never（PTY 进程状态不可
//     序列化，保存投影滤除，跨启动不恢复）。
//   - 标题：OSC 0/2 → TerminalItem.title → handle.title（属性上报协议，
//     空值维持上一值，docs/sheet-handle-protocol.md §4）。
//   - 终止契约（graceful，v1 不查前台作业不问用户，§7.3）：requested 一律
//     needsTime；proceed → item.terminate(graceMs)，exited 即 done；aborted
//     原样复位；forceHook = terminate(0) 宽限到点强释兜底。自然退出（用户
//     敲 exit，#4）页签同样回收：exited 时相态 idle → closeSheetById 走
//     产品关闭路径，任何退出码都关。
//   - 常驻：切容器/切页签不销毁——session 继续跑；TerminalItem 按
//     isVisible 门控建帧（后台页签的持续输出不付 shaping/光栅化），shown
//     仅驱动聚焦跟随，body 自身不随隐藏卸载。
//   - software 渲染后备（§6.3）：TerminalItem 的自定义 QSGMaterial 在
//     QT_QUICK_BACKEND=software 下不可渲染——叠占位提示，session 照常跑
//    （lifecycle/自检不依赖渲染）。
Item {
    id: root

    // 自检按名字定位本 body（TERMINAL_SHEET 组）
    objectName: "terminalSheet"

    // SheetHost 注入
    required property string sheetId
    // 是否正被显示（投影 place === 0）。终端不像 WebEngine 那样隐藏即卸载：
    // 常驻是语义本体（切页签不杀子进程）；shown 驱动聚焦跟随——
    // 新建与切回终端页签都立即可以键盘输入
    property bool shown: true
    onShownChanged: {
        if (shown)
            term.forceActiveFocus()
        else
            ShellStore.terminalInputFocused = false
    }
    // 属性上报协议句柄（docs/sheet-handle-protocol.md）
    required property SheetHandle handle
    // 终止契约对象（docs/sheet-termination-protocol.md）：graceful kind 必须实现
    required property SheetLifecycle lifecycle

    // cwd：所属容器的 cwd（与 session 同款查询，拿不到容器时回退空——
    // Pty 侧空 cwd 即继承宿主工作目录）
    readonly property string cwd: {
        const cid = ShellStore.sheetContainer[sheetId] || ""
        return ShellStore.containerOf(cid).cwd || ""
    }
    // shell：描述符 params.shell 种子（v1 仅供脚手架/自检注入，§7.5 params
    // 形状 { cwd?, shell? }），空则 item 内回退 $SHELL / 平台默认
    readonly property string shellPath: {
        const d = ShellStore.descriptorFor(sheetId)
        return (d && d.params && d.params.shell) ? String(d.params.shell) : ""
    }

    // ---- 终止契约状态（自检探针）----
    // idle → declaring（已表态 needsTime，等 proceed）→ releasing（terminate
    // 已发）→ released（done 已发）；aborted 回 idle（尚未动手，原样恢复）
    property string lifecyclePhase: "idle"
    property bool sessionStarted: false
    property bool sessionExited: false
    property int exitCode: 0
    // spawn 失败原因（onFailed 落入，占位文案消费；空 = 无失败）
    property string startError: ""
    // 子进程 pid（started 时取样；显式关闭优雅释放断言的锚）
    property int sessionPid: -1

    TerminalItem {
        id: term
        anchors.fill: parent
        // 自检按名字定位本 item（TERMINAL_SHEET 组：闪烁节拍器/焦点释放探针）
        objectName: "terminalItem"

        // 聚焦态上报外壳：全局快捷键（Ctrl+N 等）在终端聚焦时让路给 shell 键道
        onActiveFocusChanged: ShellStore.terminalInputFocused = term.activeFocus && root.shown
        onStarted: {
            root.sessionStarted = true
            root.sessionPid = term.pid()
        }
        // spawn 失败（壳路径不存在等）：started 不会来，占位常驻——文案换
        // 失败原因（startError），busy/进度通道顺手清干净（onExited 同款
        // 收尾；失败路径这些位通常从未被 OSC 置起，清是防序列化意外）
        onFailed: function(reason) {
            root.startError = reason
            root.handle.busy = false
            root.handle.progressError = false
            root.handle.progressPercent = -1
        }
        onExited: function(code) {
            root.sessionExited = true
            root.exitCode = code
            // 程序带着进度态退出：清残留（否则 busy/进度条挂在已死的页签上）
            root.handle.busy = false
            root.handle.progressError = false
            root.handle.progressPercent = -1
            // 自然退出（用户敲 exit / 子进程自行消亡，#4 任何退出码）：相态
            // idle = 没有终止编排在场，body 自己走产品关闭路径——closeSheetById
            // → drain（requested → needsTime → proceed；此刻 sessionExited 已
            // true，proceed 一到即 finishRelease 发 done）→ 摘页签 + 末页签
            // 自动归档，子进程资源随之回收。drain 在场（declaring/releasing/
            // released）的退出不重复 close：在场的 close/archive 本就会收敛，
            // finishRelease 幂等收尾；退出码不进裁决，非零退出同样关页签
            if (root.lifecyclePhase === "idle")
                ShellStore.closeSheetById(root.sheetId)
            root.finishRelease()
        }
        // 标题上报（属性上报协议）：OSC 0/2 → handle.title；空值维持上一值
        onTitleChanged: {
            if (term.title !== "")
                root.handle.title = term.title
        }
        // bell（§4.7 parity）：页签注意力脉冲（handle.bellAt，§9 终端行）+
        // 系统提示音（attentionBeep 对无 QApplication 的测试进程 no-op）
        onBellReceived: {
            root.handle.bellAt = Date.now()
            term.attentionBeep()
        }
        // OSC 9 / OSC 777 桌面通知（payload 卫生已在 TerminalSession 做）→
        // HostNotifier：macOS 迁到系统通知中心（issues-1208 issue_6；显式通知语义，
        // 总是发含前台）；非 macOS 降级保留 tray 气泡
        onNotificationReceived: function(title, body) {
            HostNotifier.notifyTerminal(root.sheetId, title, body)
        }
        // OSC 9;4 进度（ConEmu 语义）→ handle 状态通道（§9 终端行）：
        // SET/INDETERMINATE/PAUSE 在跑 → busy（侧栏容器行 spinner 聚合外显）；
        // SET 带百分比 → progressPercent（页签底缘进度条）；ERROR →
        // progressError（页签 destructive 条）；REMOVE → 三字段全清
        onProgressChanged: {
            const state = term.progressState
            const percent = term.progressPercent
            const running = state === 1 || state === 3 || state === 4
            root.handle.busy = running
            root.handle.progressError = state === 2
            root.handle.progressPercent = (state === 1 && percent >= 0) ? percent : -1
        }
    }

    // 启动空白期占位（§7.2）：真实终端路径要先异步解析登录 shell 环境与
    // TERM/terminfo 探针（§4.1/§4.7），起跑前画面是一整幅空 Paper——叠狐獴
    // 「思考中」+ 文案补空白期，sessionStarted 即隐。software 后备占位声明在
    // 后（更上层）且底色不透明，两占位同现时它盖住本占位，语义不冲突
    Rectangle {
        id: startupPlaceholder
        objectName: "terminalStartupPlaceholder"
        anchors.fill: parent
        visible: !root.sessionStarted
        color: Theme.background

        // 狐獴走语义图标单源（@steer/icons 注册表 → Glyph，Canvas 数据驱动）：
        // tint 绑主题墨色，随明暗翻面，software 后端同样可画。此前的两种
        // 画法都不成立——同步 XHR 读 qrc 把 currentColor 换色喂 data URL：
        // Qt 默认禁 file/qrc 的 XHR，data URL 恒空，狐獴从不显示；直接把
        // SVG 喂 Image：Qt SVG 把 currentColor 兜底成黑（暗色主题隐身），
        // layer + MultiEffect 着色也救不了（colorization 保源亮度，黑线稿
        // 仍是黑——读回像素实证）
        Column {
            anchors.centerIn: parent
            spacing: Theme.space6

            Glyph {
                // 自检按名字定位（TERMINAL_SHEET 组：着色像素探针）
                objectName: "terminalStartupMascot"
                anchors.horizontalCenter: parent.horizontalCenter
                name: "meerkat-thinking"
                tint: Theme.mutedForeground
                size: 64
            }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: root.startError !== ""
                      ? qsTr("终端启动失败：%1").arg(root.startError)
                      : qsTr("终端启动中…")
                font.pixelSize: Theme.uiSm
                color: Theme.mutedForeground
            }
        }
    }

    // software 后备占位（§6.3）：GPU 渲染不可用时叠提示；session 照常跑，
    // 关页签/退出仍走终止契约（lifecycle 不依赖渲染）
    Rectangle {
        id: softwareOverlay
        objectName: "terminalSoftwareFallback"
        anchors.fill: parent
        visible: term.softwareFallback
        color: Theme.background

        Column {
            anchors.centerIn: parent
            spacing: Theme.space5

            Glyph {
                anchors.horizontalCenter: parent.horizontalCenter
                name: "terminal"
                size: 28
                tint: Theme.faint
            }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: qsTr("终端需要 GPU 渲染")
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: qsTr("当前显示后端不支持 GPU，终端会话仍在后台运行。")
                font.pixelSize: Theme.uiSm
                color: Theme.mutedForeground
            }
        }
    }

    // 后事收尾（幂等）：只有 releasing 相态才发 done——自然退出不经契约不发
    function finishRelease() {
        if (root.lifecyclePhase !== "releasing")
            return
        root.lifecyclePhase = "released"
        root.lifecycle.done()
    }

    Connections {
        target: root.lifecycle
        function onRequested(reason) {
            // v1 不查前台作业不问用户（§7.3）：保守表态「给时间处理后事」。
            // reason 不进裁决
            root.lifecyclePhase = "declaring"
            root.lifecycle.needsTime()
        }
        function onProceed(graceMs) {
            root.lifecyclePhase = "releasing"
            term.terminate(graceMs)
            // 已退出（自然退出/曾强释）或从未起跑（start 失败/尚未挂起完成）：
            // 不会再有 exited，立即收尾，不让 drain 空等宽限
            if (root.sessionExited || !root.sessionStarted)
                root.finishRelease()
        }
        function onAborted() {
            // proceed 才开始后事，此刻原样恢复
            root.lifecyclePhase = "idle"
        }
    }

    Component.onCompleted: {
        // 网格未就绪时 start 挂起到首帧（TerminalItem 内部处理）
        term.start(root.shellPath, root.cwd)
        // 新建即聚焦（shown 默认 true，onShownChanged 不会再触发）
        if (root.shown)
            term.forceActiveFocus()
        // 强释兜底：宽限到点宿主调用，立即销毁（§7.3 forceHook）
        root.lifecycle.forceHook = function() {
            term.terminate(0)
        }
    }
}

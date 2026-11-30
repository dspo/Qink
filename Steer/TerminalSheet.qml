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
//   - 常驻：切容器/切页签不销毁——session 继续跑；shown=false 时 frame 不可
//     见，QQuickRhiItem 零渲染开销（§7.4），body 自身不随隐藏卸载。
//   - software 渲染后备（§6.3）：QQuickRhiItem 在 QT_QUICK_BACKEND=software
//     下不工作——叠占位提示，session 照常跑（lifecycle/自检不依赖渲染）。
Item {
    id: root

    // 自检按名字定位本 body（TERMINAL_SHEET 组）
    objectName: "terminalSheet"

    // SheetHost 注入
    required property string sheetId
    // 是否正被显示（投影 place === 0）。终端不像 WebEngine 那样隐藏即卸载：
    // 常驻是语义本体（切页签不杀子进程），shown 仅作状态注入留档
    property bool shown: true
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
    // 子进程 pid（started 时取样；evict 优雅释放断言的锚）
    property int sessionPid: -1

    TerminalItem {
        id: term
        anchors.fill: parent

        onStarted: {
            root.sessionStarted = true
            root.sessionPid = term.pid()
        }
        onExited: function(code) {
            root.sessionExited = true
            root.exitCode = code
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
            spacing: 10

            Glyph {
                anchors.horizontalCenter: parent.horizontalCenter
                name: "terminal"
                size: 28
                tint: Theme.faint
            }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: qsTr("终端需要 GPU 渲染")
                font.pixelSize: 15
                font.weight: Font.DemiBold
                color: Theme.foreground
            }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: qsTr("当前显示后端不支持 GPU，终端会话仍在后台运行。")
                font.pixelSize: 12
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

    // 终止捷径（evict 不经 drain，docs/sheet-termination-protocol.md §6）：
    // ShellStore 逐出时直呼，与 session 的 PiSessionLink.close 捷径同位
    function terminateSession(graceMs) {
        term.terminate(graceMs)
    }

    Connections {
        target: root.lifecycle
        function onRequested(reason) {
            // v1 不查前台作业不问用户（§7.3）：保守表态「给时间处理后事」。
            // reason 不进裁决（evict 常规走捷径，到不了这里）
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
        // evict 捷径的触达点：终端运行时权威在 body 内的 TerminalItem
        // （session kind 的对应物是 C++ 侧 PiSessionLink），ShellStore 逐出
        // 按此优雅释放；随 body 销毁注销
        ShellStore.registerTerminalBody(root.sheetId, root)
        // 网格未就绪时 start 挂起到首帧（TerminalItem 内部处理）
        term.start(root.shellPath, root.cwd)
        // 强释兜底：宽限到点宿主调用，立即销毁（§7.3 forceHook）
        root.lifecycle.forceHook = function() {
            term.terminate(0)
        }
    }

    Component.onDestruction: {
        ShellStore.unregisterTerminalBody(root.sheetId)
    }
}

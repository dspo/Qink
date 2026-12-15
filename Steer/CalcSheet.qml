pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts

// 「算式演示」sheet 的 body（kind calc，qink-plugin-shell 的演示前端，
// issues-1210 issue_2 §3/§6）：证明「QML 原生前端 × Bun sidecar 后端」经插件
// 多实例 spawn + 公共频道的通路——前端 SidecarPlugin.spawn("calc") 拉起自己的
// 一个进程，公共频道一行算式换一行结果（demos/shell-calc/src/main.ts）。
//   - 进程随 sheet 生命周期：manifest restore never / termination immediate，
//     body 不实现终止处理器、不登记 forceHook；析构时 stop()（关 stdin → 宽限
//     → 杀进程组，SidecarRuntime 同一条路）。
//   - 懒启动：SidecarRuntime 在首条出站帧到达时才拉进程（Pi 同款），spawn 只
//     铸句柄——所以 sheet 刚打开时状态是「未启动」，首次求值才「启动中 → 运行中」。
//     不为此加 eager start：演示要证明的就是产品同款的懒启动路径。
//   - 失败收口：spawn 返回空（未声明/被拒）→ lastError；startFailed（找不到
//     程序等）→ lastError + handle.failed 红点；非 0 退出（崩溃）同理。握手成功
//    （ready）即后端可达，清红点——下一次求值会再走一遍懒启动。
Item {
    id: root

    // 自检按名字定位本 body（SHELL_PLUGIN 组）
    objectName: "calcSheet"

    // SheetHost 注入
    required property string sheetId
    // 属性上报协议句柄（docs/sheet-handle-protocol.md）：只写状态通道
    //（failed / lastActiveAt），标题由 ShellStore 铸 id 时写定
    required property SheetHandle handle

    // 进程级句柄（多实例：每个 sheet 自己 spawn 一个；无父、JS 所有权，析构即
    // stop）。空 = spawn 被拒（lastError 有原因）
    property SidecarProcess proc: null
    // 最近一条结果（自检读）；发出但未得到应答时不更新
    property string lastResult: ""
    // 失败说明（spawn 拒绝 / startFailed 的 reason / 非 0 退出）；空 = 无失败。
    // 可写：握手成功即清（PiSessionSheet.transportFailed 同款「open ok 是唯一
    // 可靠恢复信号」）
    property string lastError: ""
    // 在途行索引（FIFO：sidecar 一行算式换一行结果，应答按序回填）。整体换新
    // 数组而非原地改：状态文案的绑定依赖它，原地 push/shift 不通知
    property var inflight: []
    // 主动停中（sheet 关闭的析构路径）：此刻的 exited 是预期内的，不标红
    property bool stopping: false

    // 握手成功（hello 应答）即后端可达：onReady 置位，退出 / 启动失败复位。不绑
    // proc.running——running 在 QProcess::started 就为真，握手回来前它并不代表
    // 「算式能算」（名不副实）；状态行据此区分「启动中」与「运行中」
    property bool backendReady: false
    readonly property bool unavailable: proc === null || lastError !== ""
    // 状态行文案：不可用原因 > 运行中 pid > 启动中（首条已发出、进程起跑但握手
    // 未回）> 未启动（懒启动，首次求值才拉起）
    readonly property string statusText: {
        if (root.lastError !== "")
            return qsTr("后端不可用：%1").arg(root.lastError)
        if (root.proc === null)
            return qsTr("后端不可用")
        if (root.backendReady)
            return qsTr("运行中 · pid %1").arg(root.proc.pid)
        if (root.proc.running || root.inflight.length > 0)
            return qsTr("启动中…")
        return qsTr("后端未启动 · 首次求值时自动拉起")
    }
    readonly property color statusColor: root.unavailable ? Theme.destructive
                                           : root.backendReady ? Theme.up : Theme.mutedForeground

    // 历史：每行一条 { expr, result, waiting, failed }；角色由首条 append 定型，
    // 故 evaluate 的 append 四键齐全
    ListModel {
        id: history
    }

    Component.onCompleted: {
        root.proc = SidecarPlugin.spawn("calc")
        if (!root.proc) {
            root.lastError = SidecarPlugin.lastError
            root.handle.failed = true
        }
    }
    Component.onDestruction: {
        if (root.proc) {
            root.stopping = true
            root.proc.stop()
        }
    }

    Connections {
        target: root.proc

        // 握手成功 = 后端可达：清失败态（startFailed 后再次拉起成功的恢复沿）
        function onReady(helloReply) {
            root.backendReady = true
            root.lastError = ""
            root.handle.failed = false
        }
        // 公共频道一行结果：按 FIFO 回填最早一条在途行，并更新最近结果
        function onMessageReceived(text) {
            if (root.inflight.length > 0) {
                const idx = root.inflight[0]
                root.inflight = root.inflight.slice(1)
                history.setProperty(idx, "result", text)
                history.setProperty(idx, "waiting", false)
                history.setProperty(idx, "failed", text.indexOf("错误") === 0)
            }
            root.lastResult = text
            root.handle.lastActiveAt = Date.now()
        }
        // 在途帧作废（找不到程序 / 握手失败拉黑）：行标失败，不再等
        function onPendingDropped() {
            root.abandonInflight(qsTr("未发出"))
        }
        function onStartFailed(reason) {
            root.backendReady = false
            root.abandonInflight(qsTr("未发出：%1").arg(reason))
            root.lastError = reason
            root.handle.failed = true
        }
        // 主动停（析构）与空闲退出（exit 0）不是失败；其余标红：exitCode 约定
        //（SidecarRuntime）-1 = 启动失败 / 握手失败，> 0 = 退出码或终止信号；带上
        // stderr 末行做诊断。下一次求值照常走懒启动，握手成功时 onReady 清红
        function onExited(exitCode) {
            root.backendReady = false
            root.abandonInflight(qsTr("后端已退出"))
            if (root.stopping || exitCode === 0)
                return
            const base = exitCode < 0 ? qsTr("后端启动或握手失败")
                                    : qsTr("后端已退出（exit %1）").arg(exitCode)
            const tail = root.proc ? root.proc.stderrTail.trim() : ""
            root.lastError = tail !== "" ? base + "：" + tail.split("\n").pop() : base
            root.handle.failed = true
        }
    }

    // 发送一条算式（输入行与自检共用）：空输入不发、后端不可用不发；返回是否
    // 发出。发出即入历史（结果列待填），应答到达时按序回填
    function evaluate(expr) {
        const text = String(expr).trim()
        if (text === "" || root.proc === null)
            return false
        history.append({ expr: text, result: "", waiting: true, failed: false })
        root.inflight = root.inflight.concat([history.count - 1])
        root.proc.send(text)
        return true
    }

    // 输入行提交：发出后清空输入框（表达式已在历史里）
    function submit() {
        if (!root.evaluate(input.text))
            return
        input.text = ""
    }

    // 历史拼接（自检断言用）：每行「算式 = 结果」，换行分隔
    function historyText() {
        let lines = []
        for (let i = 0; i < history.count; i++) {
            const row = history.get(i)
            lines.push(row.expr + " = " + row.result)
        }
        return lines.join("\n")
    }

    // 在途行全部标失败（note 作结果列文案）；进程级失败事件（startFailed /
    // pendingDropped / exited）不会再有应答
    function abandonInflight(note) {
        for (let i = 0; i < root.inflight.length; i++) {
            history.setProperty(root.inflight[i], "result", note)
            history.setProperty(root.inflight[i], "waiting", false)
            history.setProperty(root.inflight[i], "failed", true)
        }
        root.inflight = []
    }

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: Theme.space6
        spacing: Theme.space5

        // 标题行：页签标题 + 后端状态（运行中 pid / 启动中 / 不可用原因）
        RowLayout {
            Layout.fillWidth: true
            spacing: Theme.space3

            Text {
                text: root.handle.title
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }

            Item {
                Layout.fillWidth: true
            }

            Rectangle {
                Layout.preferredWidth: 6
                Layout.preferredHeight: 6
                radius: 3
                color: root.statusColor
                Accessible.ignored: true
            }

            Text {
                // 自检按名字定位（状态文案探针）
                objectName: "calcStatus"
                text: root.statusText
                font.pixelSize: Theme.uiSm
                color: root.statusColor
            }
        }

        // 输入行：回车或「求值」提交。只在 spawn 被拒（句柄都铸不出）时禁用；
        // lastError 是可恢复的（程序没构建 / 起不来，补上再求值会重新懒启动），
        // 禁了输入反而堵死恢复路
        RowLayout {
            Layout.fillWidth: true
            spacing: Theme.space3

            TextField {
                id: input

                // 自检按名字定位（输入探针）
                objectName: "calcInput"
                Accessible.name: qsTr("算式")

                Layout.fillWidth: true
                enabled: root.proc !== null
                placeholderText: qsTr("输入算式，如 (2 + 3) * 4")
                font.family: Theme.monoFont
                font.pixelSize: Theme.uiBase
                color: Theme.foreground
                placeholderTextColor: Theme.faint
                selectByMouse: true

                palette.base: Theme.background
                palette.text: Theme.foreground
                palette.mid: Theme.borderColor
                palette.highlight: Theme.primary
                palette.highlightedText: Theme.primaryForeground

                onAccepted: root.submit()

                background: Rectangle {
                    radius: Theme.radiusControl
                    color: Theme.inset
                    border.width: 1
                    border.color: input.activeFocus ? Theme.primary : Theme.borderColor
                }
            }

            ActionButton {
                // 自检按名字定位（求值按钮探针）
                objectName: "calcEvaluateButton"
                label: qsTr("求值")
                primary: true
                enabled: root.proc !== null && input.text.trim() !== ""
                onActivated: root.submit()
            }
        }

        // 历史区：一行一条「算式 = 结果」，等宽；新行即滚到底
        ListView {
            id: historyList

            // 自检按名字定位（历史探针）
            objectName: "calcHistory"
            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            boundsBehavior: Flickable.StopAtBounds
            model: history
            spacing: Theme.space2

            onCountChanged: {
                if (count > 0)
                    Qt.callLater(function() { historyList.positionViewAtEnd() })
            }

            delegate: Text {
                // 角色（required：类型安全、不被外层同名属性遮蔽）
                required property string expr
                required property string result
                required property bool waiting
                required property bool failed

                width: historyList.width
                text: expr + " = " + (waiting ? "…" : result)
                font.family: Theme.monoFont
                font.pixelSize: Theme.uiBase
                color: failed ? Theme.destructive : waiting ? Theme.faint : Theme.foreground
            }
        }

        // 底部一行小字：说明这是什么
        Text {
            Layout.fillWidth: true
            text: qsTr("演示：QML 前端 × Bun sidecar，经 qink-plugin-shell 公共频道")
            font.pixelSize: Theme.uiXs
            color: Theme.faint
        }
    }
}

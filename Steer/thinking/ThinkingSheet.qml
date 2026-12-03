pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 「thinking」sheet 的 body（kind=thinking, hosting=qml；登记归总装，本文件只交 body）。
// 注入签名与 PiSessionSheet/TerminalSheet 同款（SheetHost 注入 sheetId/shown/handle/
// lifecycle），总装时 ShellStore/SheetRegistry 按注册表装配即可，body 零改动。
//
// 数据面：冻结契约单例 ThinkingPort（P1 mock，总装后 C++ ThinkingLink 同 API 互换）。
// 转录行模型在 TranscriptView（QML ListModel，P1 决策）；实时事件与回放快照
// 同走 TranscriptStore.reduce 单出口（接线篇 §6）。
Item {
    id: root

    // SheetHost 注入
    required property string sheetId
    property bool shown: true
    required property SheetHandle handle
    required property SheetLifecycle lifecycle
    // 会话工作区根（mock 不用；契约面参数，总装接线）
    property string workspaceRoot: ""

    // 活态镜像（SheetHandle 上报：busy=agent_start..agent_end、failed=error/abort）
    property bool busy: false
    property bool failed: false
    property bool _titleSet: false
    // shell 面上报开关（handle.title/busy/failed/unread 写入）；bench 脱离
    // shell 独跑时关闭——SheetHandle 的回调会触 ShellStore（C++ 后端在 bench 无）
    property bool shellReporting: true
    // 自驱开衫（默认 true：onCompleted 即 open）；注入式宿主（bench）置 false
    // 后在注入面就绪时显式调 begin()——规避「创建期绑定晚于 onCompleted」的时序
    property bool autoOpen: true

    // 验收采样（默认关）：bench 经 config perf 打开
    property bool perfSampling: false

    // 验收面：转录视图句柄（bench 回顶等目视路径用）
    readonly property alias transcriptView: transcript

    Component.onCompleted: {
        if (root.autoOpen)
            root.begin()
    }

    // 显式启动：open 会话 + 登记终止兜底钩。sessionId 约定：sheetId
    // "thinking:<id>" 取后缀；mock 按后缀里的场景词选时间线；空 = 新会话（契约）。
    function begin() {
        const sid = sheetId.startsWith("thinking:") ? sheetId.substring(9) : sheetId
        ThinkingPort.open(sid !== "" ? sid : null, workspaceRoot)
        if (!ThinkingPort.mockMode)
            ThinkingLink.notifyShown(root.shown)
        // 终止契约（graceful）兜底钩：宽限到点宿主直接调用
        if (root.lifecycle)
            root.lifecycle.forceHook = function() {
                ThinkingPort.abort("sheet_close")
                ThinkingPort.close()
            }
    }

    // 后台收尾 unread 徽标：shown 面经 ThinkingLink 运维面注入（real 模式）。
    onShownChanged: {
        if (!ThinkingPort.mockMode)
            ThinkingLink.notifyShown(root.shown)
    }

    Connections {
        target: ThinkingPort

        function onEvent(type, payload) {
            const ev = payload !== null && payload !== undefined ? payload : {}
            ev.type = type
            transcript.reduce(ev)
            if (type === "user" && root.shellReporting && !root._titleSet && ev.text) {
                root._titleSet = true
                if (root.handle)
                    root.handle.title = String(ev.text).slice(0, 40)
            }
        }

        function onSnapshotReady(sessionId, entries) {
            // 回放快照：与实时同一 reduce 路径重放（单出口）
            transcript.clearAll()
            for (let i = 0; i < entries.length; i++)
                transcript.reduce(entries[i])
        }

        function onStateChanged(busy, unread, failed) {
            root.busy = busy
            root.failed = failed
            if (root.handle && root.shellReporting) {
                root.handle.busy = busy
                root.handle.failed = failed
                if (failed)
                    root.handle.unread = true
            }
            // 终止编排（draining）：busy 落定 = 后事办完（agent_end/aborted/槽位
            // 扫除都会归 busy=false），这里发 done；宽限到点由 drainWatch 兜底
            if (root.draining && !busy) {
                root.draining = false
                root.drainWatch.stop()
                if (root.lifecycle)
                    root.lifecycle.done()
            }
        }
    }

    // 终止契约（graceful，docs/sheet-termination-protocol.md）：进程内会话、工作落
    // JSONL 可恢复，无「误杀外部进程组」问询面——requested 先表态 needsTime；
    // proceed 后 abort+close，等 stateChanged busy=false（真实落定）再 done，
    // 宽限到点 drainWatch 兜底 done（对齐宿主编排：forceHook 由 begin 登记强释）
    property bool draining: false
    property Timer drainWatch: Timer {
        interval: 8000
        onTriggered: {
            root.draining = false
            if (root.lifecycle)
                root.lifecycle.done()
        }
    }

    Connections {
        target: root.lifecycle

        function onRequested(reason) {
            if (root.lifecycle)
                root.lifecycle.needsTime()
        }
        function onProceed(graceMs) {
            root.draining = true
            ThinkingPort.abort("sheet_close")
            ThinkingPort.close()
            if (graceMs > 0)
                root.drainWatch.interval = graceMs
            root.drainWatch.restart()
        }
        function onAborted() {
            // 用户取消：一切照旧，尚未开始的收尾不开始
            root.draining = false
            root.drainWatch.stop()
        }
    }

    Rectangle {
        anchors.fill: parent
        color: Theme.background
    }

    TranscriptView {
        id: transcript
        anchors.top: parent.top
        anchors.bottom: composer.top
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottomMargin: 8
    }

    Composer {
        id: composer
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: 12
        onSend: (text, quotes) => {
            if (root.busy)
                ThinkingPort.followUp(text)
            else
                ThinkingPort.sendUser(text, quotes)
        }
    }

    // 活态条：busy 时在 composer 上缘给细进度线（Doherty 400ms 反馈）
    Rectangle {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: composer.top
        height: 2
        color: Theme.primary
        visible: root.busy

        SequentialAnimation on opacity {
            running: root.busy
            loops: Animation.Infinite
            NumberAnimation { from: 1; to: 0.3; duration: 500 }
            NumberAnimation { from: 0.3; to: 1; duration: 500 }
        }
    }

    // 失败横幅（failed 持久显示，非瞬态）
    Rectangle {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        height: 28
        visible: root.failed
        color: Theme.destructive
        opacity: 0.9

        Text {
            anchors.centerIn: parent
            text: qsTr("最后一轮以错误结束——可重发消息重试")
            color: "#ffffff"
            font.pixelSize: 12
        }
    }

    // 帧采样（验收工具）
    PerfMeter {
        id: perf
        running: root.perfSampling
    }
    function perfReport() {
        return perf.report()
    }
}

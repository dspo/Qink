pragma ComponentBehavior: Bound
import QtQuick
import Steer
import "annotate"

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
        attachQuoteComposer()
        if (root.autoOpen)
            root.begin()
    }

    // S 泳道契约面守卫：Composer 的 quoteComposer 槽位（Component 槽位）未
    // 落地时 no-op（回退宿主直挂 QuoteComposer 顶上）；落地后注入 annotate/
    // QuoteComposer 实例 Component，回退宿主随即自动收起（active 条件失效）。
    // 动态面经 var 形参访问（契约属性由并行泳道交付，静态类型面暂不存在）。
    function slotDefined(host) {
        return host !== null && host.quoteComposer !== undefined
    }

    function attachQuoteComposer() {
        if (root.slotDefined(composer) && composerQuoteSlot(composer) === null)
            composerQuoteSlotAssign(composer, quoteComposerComp)
    }

    function composerQuoteSlot(host) {
        return host.quoteComposer
    }

    function composerQuoteSlotAssign(host, comp) {
        host.quoteComposer = comp
    }

    // 「引用并批注」落点：info 进 QuoteComposer（回退宿主期直挂实例）；
    // S 槽位落地后由 Composer 托管实例（访问面由 Composer 暴露，跨泳道对接点）
    function addQuote(info) {
        if (quoteSlot.active && quoteSlot.item)
            quoteComposerAdd(quoteSlot.item, info)
    }

    function quoteComposerAdd(quoteTarget, info) {
        quoteTarget.addQuote(info)
    }

    // 发送路由（real+mock 同面）：冻结契约 sendUser(text, quotes)；
    // 运行态按 pi 语义改走 follow-up 队列
    function routeSend(text, quotes) {
        if (root.busy)
            ThinkingPort.followUp(text)
        else
            ThinkingPort.sendUser(text, quotes)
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
        anchors.bottom: quoteSlot.top
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottomMargin: 8
        annotationController: selector
        onQuoteRequested: (info) => {
            root.addQuote(info)
            selector.clearSelection()
        }
    }

    // 选区控制器（P2 注释链路）：坐标根 = 转录视图（菜单贴选区包围盒）
    SelectionController {
        id: selector
        listView: transcript.listView
        coordinateRoot: transcript
    }

    // QuoteComposer 回退宿主：S 泳道 Composer 槽位未落地期间直挂（chips+批注+
    // 发送链路在本泳道内完整可用）；槽位落地后注入生效，此 Loader 自动收起
    Loader {
        id: quoteSlot
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: composer.top
        anchors.margins: 12
        active: !root.slotDefined(composer)
        sourceComponent: fallbackQuoteComp
    }

    Component {
        id: fallbackQuoteComp

        QuoteComposer {
            showInput: true
            onCompose: (text, quotes) => root.routeSend(text, quotes)
        }
    }

    // 注入 S 泳道 Composer 槽位的 Component（托管模式：消息正文用 Composer
    // 的输入框，自带输入收起，避免双输入）
    Component {
        id: quoteComposerComp

        QuoteComposer {
            showInput: false
            onCompose: (text, quotes) => root.routeSend(text, quotes)
        }
    }

    Composer {
        id: composer
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: 12
        onSend: (text, quotes) => root.routeSend(text, quotes)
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

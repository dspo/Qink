pragma ComponentBehavior: Bound
import QtQuick
import Steer
import "annotate"

// 「thinking」sheet 的 body（kind=thinking, hosting=qml；登记归总装，本文件只交 body）。
// 注入签名与 PiSessionSheet/TerminalSheet 同款（SheetHost 注入 sheetId/shown/handle/
// lifecycle），总装时 ShellStore/AppRegistry.surfaceSpec 按注册表装配即可，body 零改动。
//
// 数据面：冻结契约单例 ThinkingPort（P1 mock，总装后 C++ ThinkingLink 同 API 互换）。
// 转录行模型在 TranscriptView（C++ TranscriptRowModel）；实时事件与回放快照
// 同走 C++ TranscriptStore.reduce 单出口（接线篇 §6）。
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

    // 用量数据面：context_usage / opencode_usage 事件捕获后经 Composer 传用量
    // 气泡（标量/JSON 串，避免 property var）
    property bool hasContextUsage: false
    property real contextUsed: 0
    property real contextWindowTokens: 0
    property string contextModel: ""
    property string goUsageJson: ""
    property string goUsageError: ""

    // 验收采样（默认关）：bench 经 config perf 打开
    property bool perfSampling: false

    // 验收面：转录视图句柄（bench 回顶等目视路径用）
    readonly property alias transcriptView: transcript
    // 验收面：queue/steer 面板句柄（bench 驱动展开/编辑态截图用）
    readonly property alias queuePanel: queueStrip
    // 验收面：Composer 句柄（截图驱动模型弹层/访问模式等目视路径用）
    readonly property alias composerItem: composer

    // ---- queue/steer 面板（P3-H，UI 篇 §4）----
    // 待发消息快照（[{id, lane, text}]）：real 模式随 ThinkingLink.queueReady 整表
    // 替换（dispatch 入队/改写/摘除与 agent drain 后业务侧主动推）；busy 落定即
    // 队列消亡（每 run 一个 PendingMessageQueue）→ 面板收拢清空。mock 模式本地
    // 镜像（routeSend 入队、面板编辑/删除直改），bench 可直接注入驱动截图。
    property var queueItems: []
    property int _mockQueueSeq: 0
    // real 模式才挂 ThinkingLink（bench 短路：标识符不求值，ThinkingPort 同款惯例）
    readonly property var _queueLink: ThinkingPort.mockMode ? null : ThinkingLink

    // ---- wave3 冻结契约槽位 ----
    // I 泳道 RowActions.qml：经声明式 rowActionsComp 注入 TranscriptView 行
    // delegate（用户行编辑/重试等动作面；组件由 QML 树强持有）。
    // K 泳道 ModelPicker 自持于 Composer 工具条（装填/接线随 K 组件内聚），
    // sheet 头部 Loader 与镜像已移除。
    Component.onCompleted: {
        composer.quoteComposer = quoteComposerComp
        if (root.autoOpen)
            root.begin()
    }

    // 「引用并批注」落点：info 经 Composer 托管访问面进 QuoteComposer
    // （Composer.addQuote 转发槽位 Loader.item；输入框唯一在 Composer，
    // 托管实例 showInput=false 防双输入）
    function addQuote(info) {
        composer.addQuote(info)
    }

    // 发送路由（real+mock 同面）：冻结契约 sendUser(text, quotes)；运行态按
    // 发送模式路由（C2 冻结契约 sendWithMode(text, mode, quotes)，mode =
    // "interrupt"|"steer"|"queue"）。C2 运维面未落地时按契约面分解：
    // interrupt = abort + sendUser、steer = steer、queue = follow-up。
    // mock 模式入队后本地镜像一份（real 由业务 dispatch 推 queue 快照回流）。
    function routeSend(text, quotes, mode) {
        const m = mode === undefined || mode === null || mode === "" ? "queue" : String(mode)
        if (root.busy) {
            const link = root._queueLink
            if (link !== null && typeof link.sendWithMode === "function") {
                link.sendWithMode(text, m, quotes !== null && quotes !== undefined ? quotes : [])
            } else if (m === "steer") {
                ThinkingPort.steer(text)
            } else if (m === "interrupt") {
                ThinkingPort.abort("interrupt")
                ThinkingPort.sendUser(text, quotes)
            } else {
                ThinkingPort.followUp(text)
            }
            if (ThinkingPort.mockMode && m !== "interrupt") {
                root._mockQueueSeq++
                root.queueItems = root.queueItems.concat([{
                    id: "mq" + root._mockQueueSeq,
                    lane: m === "steer" ? "steering" : "follow_up",
                    text: text,
                    mode: m
                }])
            }
        } else {
            ThinkingPort.sendUser(text, quotes)
        }
    }

    // queue 面板编辑/删除回流：real → ThinkingLink queue_edit/queue_remove 命令
    //（业务改队列后推最新快照）；mock → 直改本地镜像（整表替换，同一渲染面；
    // mode 字段随行保留——编辑不改发送模式，mode 是 C2 契约面真源）。
    function queueEdit(id, text) {
        if (ThinkingPort.mockMode) {
            const next = []
            for (let i = 0; i < root.queueItems.length; i++) {
                const it = root.queueItems[i]
                next.push(String(it.id) === String(id)
                    ? { id: it.id, lane: it.lane, text: text, mode: it.mode }
                    : it)
            }
            root.queueItems = next
            return
        }
        ThinkingLink.queueEdit(id, text)
    }

    function queueRemove(id) {
        if (ThinkingPort.mockMode) {
            const next = []
            for (let i = 0; i < root.queueItems.length; i++) {
                if (String(root.queueItems[i].id) !== String(id))
                    next.push(root.queueItems[i])
            }
            root.queueItems = next
            return
        }
        ThinkingLink.queueRemove(id)
    }

    // queue 行内换模式回流（QueuePanel modeChangeRequested）：real → C2 运维面
    // queueSetMode（未落地时 no-op，面板徽标回退快照真源）；mock → 直改本地镜像
    //（mode 与 lane 同步翻转，同一渲染面）。档位仅 steer|queue（业务
    // queue_set_mode 契约面）；「打断」只属 Composer 发送模式（routeSend 的
    // sendWithMode 三档），不在队列改写档位内（评审 M-4）。
    function queueSetMode(id, mode) {
        const m = mode === "steer" || mode === "queue" ? mode : "queue"
        if (ThinkingPort.mockMode) {
            const next = []
            for (let i = 0; i < root.queueItems.length; i++) {
                const it = root.queueItems[i]
                if (String(it.id) === String(id)) {
                    next.push({
                        id: it.id,
                        lane: m === "steer" ? "steering" : it.lane,
                        text: it.text,
                        mode: m
                    })
                } else {
                    next.push(it)
                }
            }
            root.queueItems = next
            return
        }
        const link = root._queueLink
        if (link !== null && typeof link.queueSetMode === "function")
            link.queueSetMode(id, m)
    }

    // 显式启动：open 会话 + 登记终止兜底钩。sessionId 约定：sheetId
    // "thinking:<id>" 取后缀；mock 按后缀里的场景词选时间线；空 = 新会话（契约）。
    function begin() {
        const sid = sheetId.startsWith("thinking:") ? sheetId.substring(9) : sheetId
        root.hasContextUsage = false
        root.contextUsed = 0
        root.contextWindowTokens = 0
        root.contextModel = ""
        root.goUsageJson = ""
        root.goUsageError = ""
        ThinkingPort.open(sid !== "" ? sid : null, workspaceRoot)
        if (!ThinkingPort.mockMode)
            ThinkingLink.notifyShown(root.shown)
        // 终止契约（graceful）兜底钩：宽限到点宿主直接调用——真强释
        //（forceClose 运维面，镜像 PiSessionSheet/TerminalSheet 的 forceHook：
        // Spawn 台账统一 kill，不等 graceful 落定）
        if (root.lifecycle)
            root.lifecycle.forceHook = function() {
                ThinkingPort.forceClose()
            }
    }

    // 用量事件捕获（onEvent 精简转发；两函数各自 ≤10 行）
    function captureUsage(type, ev) {
        if (type === "context_usage") {
            root.hasContextUsage = true
            root.contextUsed = Number(ev.used) || 0
            root.contextWindowTokens = Number(ev.window) || 0
            root.contextModel = ev.model !== undefined && ev.model !== null ? String(ev.model) : ""
        } else if (type === "opencode_usage") {
            root.captureGoUsage(ev)
        }
    }

    function captureGoUsage(ev) {
        if (ev.ok === true) {
            root.goUsageJson = JSON.stringify(ev.usage !== undefined && ev.usage !== null ? ev.usage : {})
            root.goUsageError = ""
        } else {
            root.goUsageJson = ""
            root.goUsageError = ev.error !== undefined && ev.error !== null ? String(ev.error) : "unknown"
        }
    }

    // 后台收尾 unread 徽标：shown 面经 ThinkingLink 运维面注入（real 模式）。
    onShownChanged: {
        if (!ThinkingPort.mockMode)
            ThinkingLink.notifyShown(root.shown)
    }

    // 终止契约（graceful，docs/sheet-termination-protocol.md）：进程内会话、工作落
    // JSONL 可恢复，无「误杀外部进程组」问询面——requested 先表态 needsTime；
    // proceed 后 abort+close，等 stateChanged busy=false（真实落定）再 done，
    // 宽限到点 drainWatch 兜底 done（对齐宿主编排：forceHook 由 begin 登记强释）
    // （ORD-1：声明上移至属性段，Connections 子件之前）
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
        target: ThinkingPort

        function onEvent(type, payload) {
            const ev = payload !== null && payload !== undefined ? payload : {}
            ev.type = type
            transcript.reduce(ev)
            root.captureUsage(type, ev)
            if (type === "user" && root.shellReporting && !root._titleSet && ev.text) {
                root._titleSet = true
                if (root.handle) root.handle.title = String(ev.text).slice(0, 40)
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
            // P3-H：busy 落定 = 本 run 队列消亡（每 run 一个队列）→ 面板收拢清空
            //（real 的 agent_end 空快照照推，这里兜 abort/落定双路径；mock 同步收敛）
            if (!busy)
                root.queueItems = []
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

    // 终止契约（graceful）编排信号接线（draining/drainWatch 声明见属性段）
    Connections {
        target: root.lifecycle

        function onRequested(reason) {
            if (root.lifecycle)
                root.lifecycle.needsTime()
        }
        function onProceed(graceMs) {
            // close 内部自带 abort("sheet_close")（real：ThinkingLink::close
            // 先 abort 再发 close 命令；mock：close() 清场复位 busy）——外层
            // 不再补发 abort，免得真实模式双发（评审 N-1）
            ThinkingPort.close()
            // 空闲表（!busy：无运行中会话可等）——后事已毕即 done，不等宽限
            //（评审 D-405：stateChanged 落定信号在空闲态不会再发，干等只会
            // 耗满 graceMs 才由 drainWatch 兜底）
            if (!root.busy) {
                if (root.lifecycle)
                    root.lifecycle.done()
                return
            }
            root.draining = true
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

    // RowActions 声明式组件（动态 Qt.createComponent 的 JS 所有权会被 GC 回收；
    // 声明式 Component 由 QML 树强持有，注入槽位恒有效）
    Component {
        id: rowActionsComponent

        RowActions {}
    }

    TranscriptView {
        id: transcript
        rowActionsComp: rowActionsComponent
        anchors {
            top: parent.top
            bottom: composer.top
            left: parent.left
            right: parent.right
            bottomMargin: Theme.space4
        }
        annotationController: selector
        // I-402：queue 面板浮在转录下缘（锚 composer.top，向上生长）——面板
        // 可见时抬转录底部补偿，末行不被面板盖住
        bottomInset: queueStrip.visible ? queueStrip.height + 12 : 0
        onQuoteRequested: (info) => {
            root.addQuote(info)
            selector.clearSelection()
        }
    }

    // P3-H queue 快照回流（real 模式）： ThinkingLink 契约外运维面 queueReady 整表
    // 注入（target 经 _queueLink 短路——bench 无 C++ 链路时不求值标识符）
    Connections {
        target: root._queueLink

        function onQueueReady(list) {
            // C++ QVariantList 进 QML 是 Sequence 非真 Array（Composer.onModelsReady
            // 同款坑）：按鸭子类型复制成真数组，非真 Array 的空兜底不吞真清单
            root.queueItems = Array.isArray(list) ? list : Array.from(list)
        }
    }

    // queue/steer 面板：运行态待发消息（有内容才占位，置于 composer 上缘）
    QueuePanel {
        id: queueStrip
        anchors {
            left: parent.left
            right: parent.right
            bottom: composer.top
            margins: Theme.space6
        }
        visible: root.queueItems.length > 0
        items: root.queueItems
        onEditRequested: (id, text) => root.queueEdit(id, text)
        onRemoveRequested: (id) => root.queueRemove(id)
        onModeChangeRequested: (id, mode) => root.queueSetMode(id, mode)
    }

    // 选区控制器（P2 注释链路）：坐标根 = 转录视图（菜单贴选区包围盒）
    SelectionController {
        id: selector
        listView: transcript.listView
        coordinateRoot: transcript
    }

    // 注入 Composer 槽位的 Component（托管模式：消息正文用 Composer 的输入框，
    // 自带输入收起，避免双输入）
    Component {
        id: quoteComposerComp

        QuoteComposer {
            showInput: false
            onCompose: (text, quotes) => root.routeSend(text, quotes)
        }
    }

    Composer {
        id: composer
        anchors {
            left: parent.left
            right: parent.right
            bottom: parent.bottom
            margins: Theme.space6
        }
        busy: root.busy
        hasContextUsage: root.hasContextUsage
        contextUsed: root.contextUsed
        contextWindowTokens: root.contextWindowTokens
        contextModel: root.contextModel
        goUsageJson: root.goUsageJson
        goUsageError: root.goUsageError
        onCompose: (text, quotes, sendMode) => root.routeSend(text, quotes, sendMode)
    }

    // 活态条：busy 时在 composer 上缘给细进度线（Doherty 400ms 反馈）
    Rectangle {
        anchors {
            left: parent.left
            right: parent.right
            bottom: composer.top
        }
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
        anchors {
            left: parent.left
            right: parent.right
            top: parent.top
        }
        height: 28
        visible: root.failed
        color: Theme.destructive
        opacity: 0.9

        Text {
            anchors.centerIn: parent
            text: qsTr("最后一轮以错误结束——可重发消息重试")
            color: Theme.primaryForeground
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.smSize
            textFormat: Text.PlainText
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

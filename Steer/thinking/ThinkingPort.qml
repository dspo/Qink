pragma ComponentBehavior: Bound
pragma Singleton
import QtQuick
import Steer
import "MockAgent.js" as MockAgent

// ThinkingPort：thinking sheet 与后端之间冻结契约的单例表面（接线篇 §11）。
// P1 UI 期为 mock 实现（本文件内驱动 lab 四场景时间线）；总装后同一 API 委派
// C++ ThinkingLink（P0b-2 并行推进，mock→real 互换 UI 零改动）。
//
// 冻结 API（不得增删签名）：
//   信号 event(type,payload) / snapshotReady(sessionId,entries) /
//        stateChanged(busy,unread,failed) / commandsReady(list) / filesReady(query,list)
//   方法 open(sessionId,workspaceRoot) / sendUser(text,quotes) / steer(text) /
//        followUp(text) / abort(reason) / approve(id,decision) /
//        requestCommands() / requestFiles(query) / close()
// 语义：Pi 事件词汇经 40ms 合帧发行（同窗 delta 按行合并成单事件——profiler
// 根因修正的后端半边）；断档 UI 走 open 重取 snapshot resync。
//
// 非冻结运维面（在冻结 API 之外，与 ThinkingLink 运维面同惯例）：forceClose
// （注：C++ ThinkingLink 信号名 sessionEvent 避免遮蔽 QObject::event，QML
// 转发面仍向 UI 暴露冻结契约名 event。）
// ——SheetLifecycle.forceHook 宽限到点强释（不等 graceful 应答）。
//
// mock 会话寻址：sessionId 含 "snapshot" 走回放快照路径；含 tour/stream/
// stress/long 选对应场景，否则默认 tour。
QtObject {
    id: root

    // mock→real 总装开关（接线篇 §11）：app 里 ShellStore 就绪即置 false——九方法
    // 委派 C++ ThinkingLink（同一冻结契约），五信号原样转发，UI 侧零改动互换。
    // bench（script/ThinkingBench.qml）脱离 shell 独跑、无 ShellStore，保持 true
    // 用 mock 时间线；表达式短路，bench 里 ThinkingLink 标识符不求值。
    // （ORD-1：属性声明置于信号段之前）
    property bool mockMode: true

    // real 委派的信号转发面：mockMode=false 时把 C++ 单例的五信号重发到本表面
    // （UI 只认 ThinkingPort）；true 时 target 为 null 不挂接。QtObject 无默认
    // 子对象属性，按 ShellStore.ws 同款惯例以 property 持有（兼防 GC）
    // （ORD-1：属性声明置于信号段之前）
    property Connections linkForward: Connections {
        target: root.mockMode ? null : ThinkingLink

        function onSessionEvent(type, payload) {
            root.event(type, payload)
        }
        function onSnapshotReady(sessionId, entries) {
            root.snapshotReady(sessionId, entries)
        }
        function onStateChanged(busy, unread, failed) {
            root.stateChanged(busy, unread, failed)
        }
        function onCommandsReady(list) {
            root.commandsReady(list)
        }
        function onFilesReady(query, list) {
            root.filesReady(query, list)
        }
    }

    // ---- mock 内部状态（下划线前缀，非契约面） ----
    property var _tl: []
    property int _tlIdx: 0
    property real _t0: 0
    property string _session: ""
    property string _scenario: "tour"
    property bool _snapshotMode: false
    property bool _busy: false
    property bool _failed: false
    // stateChanged 的去重镜像（busy/failed 任一变化才发行）
    property bool _lastBusy: false
    property bool _lastFailed: false
    // 合帧缓冲：assistant 正文/思考一槽，工具输出按 toolCallId 分槽
    property var _pendMsg: null
    property var _pendTool: ({})

    // 墙钟泵：16ms 消费到期事件（delta 只入缓冲不直发）
    property Timer _pump: Timer {
        interval: 16
        repeat: true
        running: false
        onTriggered: root._pumpTick()
    }
    // 合帧阀：40ms 把缓冲冲成单事件发行（接线篇 §7）
    property Timer _flushTimer: Timer {
        interval: 40
        repeat: true
        running: root._pump.running
        onTriggered: root._flush()
    }
    // 快照投递（mock 回放路径）
    property Timer _snapTimer: Timer {
        interval: 60
        repeat: false
        running: false
        onTriggered: {
            root.snapshotReady(root._session, MockAgent.entries(root._scenario))
        }
    }

    // ---- 冻结契约：信号 ----
    signal event(string type, var payload)
    signal snapshotReady(string sessionId, var entries)
    signal stateChanged(bool busy, bool unread, bool failed)
    signal commandsReady(var list)
    signal filesReady(string query, var list)

    // ---- 冻结契约：方法（real 模式逐方法委派 ThinkingLink，mock 体不动）----
    function open(sessionId, workspaceRoot) {
        if (!root.mockMode) {
            ThinkingLink.open(sessionId, workspaceRoot)
            return
        }
        close()
        _session = String(sessionId === null ? "" : sessionId)
        _scenario = "tour"
        // P3-H：wave3h / todo-restore 为验收新场景（mock 时间线细节，契约 API 不变）
        const names = ["tour", "stream", "stress", "long", "wave3h", "todo-restore"]
        for (let i = 0; i < names.length; i++) {
            if (_session.indexOf(names[i]) !== -1) {
                _scenario = names[i]
                break
            }
        }
        _snapshotMode = _session.indexOf("snapshot") !== -1
        if (_snapshotMode) {
            _snapTimer.restart()
            return
        }
        _t0 = Date.now()
        _tl = MockAgent.timeline(_scenario)
        _tlIdx = 0
        _setBusy(true)
        _pump.restart()
    }

    function sendUser(text, quotes) {
        if (!root.mockMode) {
            ThinkingLink.sendUser(text, quotes)
            return
        }
        const quotesJson = JSON.stringify(quotes || [])
        event("user", { id: "u" + Date.now(), text: text, quotesJson: quotesJson })
        if (_busy) {
            // pi 语义：运行态 user_message 不直插，按 follow-up 语义入队（mock 明示）
            event("note", { id: "nq" + Date.now(), severity: "info",
                text: qsTr("运行中的消息已按 pi 语义排入 follow-up 队列（mock）") })
            return
        }
        _setBusy(true)
        _t0 = Date.now()
        _tl = MockAgent.replyTurn(text)
        _tlIdx = 0
        _pump.restart()
    }

    function steer(text) {
        if (!root.mockMode) {
            ThinkingLink.steer(text)
            return
        }
        event("note", { id: "ns" + Date.now(), severity: "info",
            text: qsTr("steering 已入队，工具批落盘后注入（mock）：%1").arg(text) })
    }

    function followUp(text) {
        if (!root.mockMode) {
            ThinkingLink.followUp(text)
            return
        }
        event("note", { id: "nf" + Date.now(), severity: "info",
            text: qsTr("follow-up 已入队，本轮结束后执行（mock）：%1").arg(text) })
    }

    function abort(reason) {
        if (!root.mockMode) {
            ThinkingLink.abort(reason)
            return
        }
        _pump.stop()
        // 清场并入快照定时器（评审 I-2）：abort 后 pending 快照投递不得再
        // 落地——旧快照会把刚清空的会话重新灌回转录
        _snapTimer.stop()
        _dropPending()
        event("note", { id: "na" + Date.now(), severity: "warn",
            text: qsTr("已中断（reason: %1）").arg(reason || "user") })
        _failed = reason === "error"
        _setBusy(false)
    }

    function approve(id, decision) {
        if (!root.mockMode) {
            ThinkingLink.approve(id, decision)
            return
        }
        // P3a 前无审批通道：围栏内自动放行。no-op 但保留调用面，
        // UI 期间须以「sandbox 自动放行」徽标明示，不假装有人工审批。
    }

    function requestCommands() {
        if (!root.mockMode) {
            ThinkingLink.requestCommands()
            return
        }
        commandsReady([
            { name: "model", detail: qsTr("切换模型"), args: "" },
            { name: "thinking", detail: qsTr("切换思考档位"), args: "" },
            { name: "compact", detail: qsTr("压缩上下文"), args: "" },
            { name: "rename", detail: qsTr("重命名会话"), args: "<name>" }
        ])
    }

    function requestFiles(query) {
        if (!root.mockMode) {
            ThinkingLink.requestFiles(query)
            return
        }
        const all = [
            { path: "src/backend/ThinkingLink.h", kind: "file" },
            { path: "src/backend/ThinkingLink.cpp", kind: "file" },
            { path: "Steer/thinking/ThinkingSheet.qml", kind: "file" },
            { path: "Steer/thinking", kind: "dir" },
            { path: "docs/pi-harness-protocol.md", kind: "file" }
        ]
        const q = String(query || "").toLowerCase()
        const out = []
        for (let i = 0; i < all.length; i++) {
            if (q === "" || all[i].path.toLowerCase().indexOf(q) !== -1)
                out.push(all[i])
        }
        filesReady(String(query || ""), out)
    }

    function close() {
        if (!root.mockMode) {
            ThinkingLink.close()
            return
        }
        _pump.stop()
        _snapTimer.stop()
        _dropPending()
        _tl = []
        _tlIdx = 0
        _session = ""
        _scenario = "tour"
        _snapshotMode = false
        _failed = false
        _setBusy(false)
    }

    // ---- 非冻结运维面（SheetLifecycle.forceHook 强释，评审 D-404）----
    // forceClose：宽限到点宿主直接调用——real 委派 ThinkingLink.forceClose
    //（Spawn 台账统一 kill，不等 graceful abort/close 应答；镜像
    // PiSessionSheet.close(id,0) / TerminalSheet.terminate(0) 强释语义）；
    // mock 无外部进程可杀，同 close() 清场。
    function forceClose() {
        if (!root.mockMode) {
            ThinkingLink.forceClose()
            return
        }
        root.close()
    }

    // ---- mock 内部机制 ----

    function _setBusy(b) {
        _busy = b
        if (_busy === _lastBusy && _failed === _lastFailed)
            return
        _lastBusy = _busy
        _lastFailed = _failed
        stateChanged(_busy, false, _failed)
    }

    function _dropPending() {
        _pendMsg = null
        _pendTool = {}
    }

    function _pumpTick() {
        const now = Date.now() - _t0
        while (_tlIdx < _tl.length && _tl[_tlIdx].at <= now) {
            _buffer(_tl[_tlIdx].ev)
            _tlIdx++
        }
        if (_tlIdx >= _tl.length) {
            _flush()
            _tl = []
            _setBusy(false)
            _pump.stop()
        }
    }

    // 事件入槽：状态事件直发，delta 入合帧缓冲
    function _buffer(ev) {
        if (ev.type === "message_update") {
            const ae = ev.assistantMessageEvent || {}
            if (_pendMsg === null)
                _pendMsg = { text: "", thinking: "" }
            if (ae.type === "text_delta")
                _pendMsg.text += ae.delta || ""
            else if (ae.type === "thinking_delta")
                _pendMsg.thinking += ae.delta || ""
            return
        }
        if (ev.type === "tool_execution_update") {
            const id = ev.toolCallId || ""
            _pendTool[id] = (_pendTool[id] || "") + (ev.delta || "")
            return
        }
        _flush()
        event(ev.type, ev)
    }

    // 40ms 合帧发行：assistant 每窗一个事件、每工具每窗一个事件
    function _flush() {
        if (_pendMsg !== null) {
            const p = _pendMsg
            _pendMsg = null
            if (p.text !== "") {
                const ae = { type: "text_delta", delta: p.text }
                // 同窗还积累了思考 delta 时合并进同一事件（归约器一次 set 落两角色）
                if (p.thinking !== "")
                    ae.thinkingDelta = p.thinking
                event("message_update", { assistantMessageEvent: ae })
            } else if (p.thinking !== "") {
                event("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: p.thinking } })
            }
        }
        const ids = Object.keys(_pendTool)
        for (let i = 0; i < ids.length; i++) {
            const id = ids[i]
            const delta = _pendTool[id]
            delete _pendTool[id]
            if (delta !== "")
                event("tool_execution_update", { toolCallId: id, delta: delta })
        }
    }
}

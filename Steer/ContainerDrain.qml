pragma ComponentBehavior: Bound
import QtQuick

// ContainerDrain：容器/sheet 终止的两相编排（docs/sheet-termination-protocol.md）。
// kind-blind：只认 SheetLifecycle 契约信号与 AppRegistry.surfaceSpec 的 termination 元数据，
// 不按 kind 特判。策略（要不要问、怎么处理后事）归各 sheet 实现者。
//
// 四相：
//   DECLARE    对每个 graceful sheet 发 requested(reason)，收 ready/needsTime/askUser。
//              immediate kind 直接 settled。声明窗口到点未表态的 graceful sheet 强制拆除。
//   ADJUDICATE 收齐 askUser 的 reason → 宿主渲染【一个】批量确认对话框（Main.qml 的
//              Loader 绑 phase）。无 askUser 直接 PROCEED；用户取消是唯一可取消点。
//   CLEANUP    对 needsTime/askUser-继续 发 proceed(graceMs)，每 sheet 宽限计时 +
//              全局封顶；到点未 done 调 forceHook 强释。
//   FINALIZE   全部 settled → 调 finalizeCb（归档置位/摘页签/退出等），drain 复位。
//
// failure-safe：status 查询超时由 sheet 侧按 busy 上报（askUser），编排侧不静默放行。
// 计时用单个脉冲 Timer 扫 deadline（Timer 以属性承载，persistTimer 同款惯例）。
QtObject {
    id: drain

    // 一次只有一个 drain 在跑；start 在 busy 时返回 false（调用方据此排队/忽略）
    property string phase: "idle"   // idle | declare | adjudicate | cleanup
    property string reason: ""
    property var dialogReasons: []  // 非空且 phase==="adjudicate" 时宿主弹对话框
    property string dialogTitle: ""

    property var sheets: ({})       // id → { state, lc, conn, graceMs, deadline, reason }
    property var order: []
    property var finalizeCb: null
    // 调用方已在别处完成用户确认（如归档按钮的原地二次确认）：裁决相
    // 自动继续，不再弹模态（避免双重确认）。每次 start 重置，不跨 drain 残留
    property bool autoAdjudicate: false
    property real declareDeadline: 0
    property real globalDeadline: 0

    readonly property int declareWindowMs: 2000
    readonly property int globalCapMs: 30000

    // 每 graceful sheet 一个动态 Connections（父到 drain，QtObject 不挂 Item），
    // 把契约信号转成带 sheetId 的编排回调；finalize 时销毁
    property Component connComp: Component {
        Connections {
            property string sheetId
            property var drainRef
            function onReady() { drainRef.declareReady(sheetId) }
            function onNeedsTime() { drainRef.declareNeedsTime(sheetId) }
            function onAskUser(reason) { drainRef.declareAskUser(sheetId, reason) }
            function onDone() { drainRef.sheetDone(sheetId) }
        }
    }

    property Timer pulse: Timer {
        interval: 100
        repeat: true
        onTriggered: drain.tick()
    }

    function graceFor(reason, spec) {
        if (reason === "quit")
            return 3000
        return spec.graceMs
    }

    // 启动一次 drain。ids 是 sheet id 列表；finalizeCb 在全部 settled 后调用。
    // autoAdjudicate=true 时裁决相自动继续（调用方已二次确认，不弹模态）。
    // 返回 false 表示已有 drain 在跑（未启动）
    function start(ids, reason, dialogTitle, finalizeCb, autoAdjudicate) {
        if (phase !== "idle")
            return false
        drain.reason = reason
        drain.dialogTitle = dialogTitle
        drain.finalizeCb = finalizeCb
        drain.autoAdjudicate = autoAdjudicate === true
        let map = {}
        let graceful = []
        ids.forEach(function(id) {
            let spec = AppRegistry.surfaceSpec(ShellStore.handleFor(id).kind)
            if (spec.termination !== "graceful") {
                map[id] = { state: "settled" }   // immediate：无资源，立即完成
                return
            }
            let lc = ShellStore.lifecycleFor(id)
            let conn = connComp.createObject(drain, { target: lc, sheetId: id, drainRef: drain })
            map[id] = {
                state: "declaring", lc: lc, conn: conn,
                graceMs: graceFor(reason, spec), deadline: 0, reason: ""
            }
            graceful.push(id)
        })
        sheets = map
        order = ids.slice()
        if (graceful.length === 0) {
            finalize()
            return true
        }
        phase = "declare"
        let now = Date.now()
        declareDeadline = now + declareWindowMs
        globalDeadline = now + globalCapMs
        pulse.start()
        // phase 已置好再发请求：表态回调可能同步到达，不会误判提前裁决
        graceful.forEach(function(id) { sheets[id].lc.requested(reason) })
        return true
    }

    // ── DECLARE 回调 ──
    function declareReady(id) {
        if (!sheets[id]) return
        sheets[id].state = "settled"
        checkDeclareComplete()
    }
    function declareNeedsTime(id) {
        if (!sheets[id]) return
        sheets[id].state = "needsTime"
        checkDeclareComplete()
    }
    function declareAskUser(id, reason) {
        if (!sheets[id]) return
        sheets[id].state = "askUser"
        sheets[id].reason = reason
        checkDeclareComplete()
    }
    function checkDeclareComplete() {
        if (phase !== "declare")
            return
        for (let i = 0; i < order.length; i++) {
            let st = sheets[order[i]].state
            if (st === "declaring")
                return
        }
        adjudicate()
    }

    // ── ADJUDICATE ──
    function adjudicate() {
        let reasons = []
        order.forEach(function(id) {
            if (sheets[id].state === "askUser")
                reasons.push(sheets[id].reason)
        })
        if (reasons.length === 0 || autoAdjudicate) {
            proceedAll()
        } else {
            dialogReasons = reasons
            phase = "adjudicate"   // 宿主 Loader 据此弹对话框
        }
    }
    function continueDrain() {
        if (phase === "adjudicate")
            proceedAll()
    }
    function cancelDrain() {
        if (phase !== "adjudicate")
            return
        order.forEach(function(id) {
            let s = sheets[id]
            if (s.lc && s.state !== "settled")
                s.lc.aborted()
        })
        cleanup()   // 容器原样，不调 finalizeCb
    }

    // ── CLEANUP ──
    function proceedAll() {
        phase = "cleanup"
        dialogReasons = []
        let now = Date.now()
        order.forEach(function(id) {
            let s = sheets[id]
            if (s.state === "needsTime" || s.state === "askUser") {
                s.state = "cleaning"
                s.deadline = now + s.graceMs
                s.lc.proceed(s.graceMs)
            }
        })
        checkAllSettled()
    }
    function sheetDone(id) {
        if (!sheets[id]) return
        sheets[id].state = "settled"
        checkAllSettled()
    }
    function checkAllSettled() {
        if (phase !== "cleanup")
            return
        for (let i = 0; i < order.length; i++) {
            if (sheets[order[i]].state !== "settled")
                return
        }
        finalize()
    }

    // ── 脉冲：扫 deadline ──
    function tick() {
        let now = Date.now()
        if (phase === "declare") {
            if (now > declareDeadline) {
                order.forEach(function(id) {
                    if (sheets[id].state === "declaring")
                        forceSheet(id)   // 未表态的 graceful sheet 强释
                })
                adjudicate()
            }
        } else if (phase === "cleanup") {
            order.forEach(function(id) {
                let s = sheets[id]
                if (s.state === "cleaning" && now > s.deadline)
                    forceSheet(id)
            })
            if (now > globalDeadline) {
                order.forEach(function(id) {
                    if (sheets[id].state !== "settled")
                        forceSheet(id)
                })
            }
            checkAllSettled()
        }
    }

    function forceSheet(id) {
        let s = sheets[id]
        if (!s) return
        if (s.lc && s.lc.forceHook)
            s.lc.forceHook()
        s.state = "settled"
    }

    // ── FINALIZE ──
    function finalize() {
        let cb = finalizeCb
        cleanup()
        if (cb)
            cb()
    }
    function cleanup() {
        pulse.stop()
        order.forEach(function(id) {
            if (sheets[id] && sheets[id].conn)
                sheets[id].conn.destroy()
        })
        sheets = {}
        order = []
        phase = "idle"
        dialogReasons = []
        dialogTitle = ""
        finalizeCb = null
        autoAdjudicate = false
    }
}

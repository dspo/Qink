pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// 宿主系统通知策略（issues-1208 issue_6，docs/subapp-framework.md §5.9）：
//   事实（EventBus / AttentionRegistry）→ 呈现策略 → 平台落地（SystemNotifier）。
//
// 策略（2026-12-16 定）：
//  - steer.attention：主窗口活跃（前台）走 host toast（ShellStore），后台发系统
//    通知——同一事实不双弹。attentionCleared / 来源关闭 → 撤下对应通知。
//    前台发起、随后切后台：转后台时对仍活跃的注意力补发系统通知（沿用事件 summary）。
//  - steer.workCompleted / steer.workFailed：仅后台发系统通知（前台无对应呈现）。
//  - 终端 OSC 9/777：显式通知语义，总是发系统通知（含前台）；非 macOS 保留
//    既有 tray 气泡（降级）。同 sheet 1s 限流（同 id 替换已投递的那条）。
//  - 通知点击 → 聚焦来源 sheet（attention 类再请求跳到 ask 卡，同 toast 点击）；
//    内联回复 → 聚焦 + 经框架级宿主→页面通知 steer.notificationReply 把文本递回
//    来源页面（页面自决语义；终端通知不带回复动作）。点击/回复均消费该通知。
//  - 同一来源固定 identifier（attention:/work:/terminal: + sheetId）→ 同 id 替换；
//    来源 sheet 真关闭 / 句柄消失（reconcile）→ dropSheet 撤下该 sheet 的全部通知。
//  - 回前台补弹 toast 只对「本轮尚未弹过 toast」的注意各一次：手动关闭的 toast 不因
//    窗口失活/激活重弹（toastShown 每轮记一次，cleared 开新轮时清）。
//
// 宿主不理解应用词汇：文案只用事件 summary / 来源标题（handle.title → manifest
// surface 标题 → Steer）/ 事件种类生成；data 不解释。
QtObject {
    id: notifier

    // 活跃通知：identifier → { sheetId, kind }（kind: attention | work | terminal）
    property var active: ({})
    // 终端 OSC 限流：sheetId → 上次发通知时刻（ms）
    readonly property int terminalMinIntervalMs: 1000
    property var terminalLastAt: ({})
    // 本轮注意力已弹过 toast 的 sheetId（防窗口活跃态来回切换把手动关闭的 toast 重弹；
    // attentionCleared / 来源关闭清，下一轮重新允许）
    property var toastShown: ({})
    // 本轮注意力事件的 summary（前台发起后转后台补发通知时沿用同一文案）
    property var attentionSummary: ({})

    function titleFor(sheetId) {
        const sid = String(sheetId || "")
        const h = sid !== "" ? ShellStore.sheetHandles[sid] : undefined
        if (h === undefined)
            return qsTr("Steer")
        if (h.title !== "")
            return h.title
        const spec = AppRegistry.surfaceSpec(h.kind)
        if (spec.title !== undefined && String(spec.title) !== "")
            return String(spec.title)
        return qsTr("Steer")
    }

    function clearRoundMarks(sid) {
        if (toastShown[sid] === undefined && attentionSummary[sid] === undefined)
            return
        const t = Object.assign({}, toastShown)
        delete t[sid]
        toastShown = t
        const s = Object.assign({}, attentionSummary)
        delete s[sid]
        attentionSummary = s
    }

    // ShellStore.onAttentionRaised 弹过 toast 后调此登记（本轮不再由回前台补弹）
    function markToastShown(sheetId) {
        const sid = String(sheetId || "")
        if (sid === "")
            return
        if (toastShown[sid] === true)
            return
        toastShown = Object.assign({}, toastShown, { [sid]: true })
    }

    // ---- EventBus 事件入口（由 ShellStore.onFrameworkEvent 转发：HostNotifier 是 lazy
    // 单例，经 ShellStore 转发顺带保证它已实例化）——attention 仅后台发；work* 仅后台发；
    // 前台由 ShellStore 走 toast ----
    function onFrameworkEvent(ev) {
        if (ev.name === "steer.attention") {
            const sid = ShellStore.sheetIdForEvent(ev)
            if (sid === "")
                return
            const summary = ev.summary !== undefined ? String(ev.summary) : ""
            if (summary !== "")
                attentionSummary = Object.assign({}, attentionSummary, { [sid]: summary })
            if (!ShellStore.windowActive)
                notifyAttention(sid, summary)
        } else if (ev.name === "steer.attentionCleared") {
            cancelAttention(ShellStore.sheetIdForEvent(ev))
        } else if (ev.name === "steer.workCompleted" || ev.name === "steer.workFailed") {
            if (ShellStore.windowActive || !SystemNotifier.supported)
                return
            notifyWork(ev)
        }
    }

    function notifyAttention(sheetId, summary) {
        const sid = String(sheetId || "")
        if (sid === "" || !SystemNotifier.supported)
            return
        const id = "attention:" + sid
        if (active[id] !== undefined)
            return
        active = Object.assign({}, active, { [id]: { sheetId: sid, kind: "attention" } })
        SystemNotifier.notify(id, titleFor(sid),
                              summary !== "" ? summary : qsTr("待你回答"), true)
    }

    function cancelAttention(sheetId) {
        const sid = String(sheetId || "")
        if (sid === "")
            return
        clearRoundMarks(sid)
        const id = "attention:" + sid
        if (active[id] === undefined)
            return
        removeActive(id)
        SystemNotifier.cancel(id)
    }

    function notifyWork(ev) {
        const sid = ShellStore.sheetIdForEvent(ev)
        if (sid === "")
            return
        const id = "work:" + sid
        active = Object.assign({}, active, { [id]: { sheetId: sid, kind: "work" } })
        let body = qsTr("工作完成")
        if (ev.name === "steer.workFailed") {
            const s = ev.summary !== undefined ? String(ev.summary) : ""
            body = s !== "" ? s : qsTr("工作失败")
        }
        SystemNotifier.notify(id, titleFor(sid), body, true)
    }

    // ---- 终端 OSC 9/777（显式通知语义：总是发，不按前后台分流）----
    function notifyTerminal(sheetId, title, body) {
        const t = title !== undefined ? String(title) : ""
        const b = body !== undefined ? String(body) : ""
        if (!SystemNotifier.supported) {
            // 非 macOS：降级保留既有 tray 气泡（macOS 路径退场）
            ShellStore.requestTrayMessage(t, b)
            return
        }
        const sid = sheetId !== undefined ? String(sheetId) : ""
        const now = Date.now()
        const last = Number(terminalLastAt[sid] || 0)
        if (now - last < terminalMinIntervalMs)
            return
        terminalLastAt = Object.assign({}, terminalLastAt, { [sid]: now })
        const id = "terminal:" + sid
        active = Object.assign({}, active, { [id]: { sheetId: sid, kind: "terminal" } })
        SystemNotifier.notify(id, t !== "" ? t : titleFor(sid), b, false)
    }

    // ---- 系统回调：点击定位 / 内联回复路由（均消费该通知：先移出 active）----
    function onSystemActivated(identifier) {
        const id = String(identifier)
        const a = active[id]
        if (a === undefined)
            return
        removeActive(id)
        const sid = String(a.sheetId || "")
        if (sid === "")
            return
        const hit = ShellStore.focusSheet(sid)
        if (hit === "")
            return
        if (a.kind === "attention")
            ShellStore.requestAskJump(sid)
    }

    function onSystemReplied(identifier, text) {
        const id = String(identifier)
        const a = active[id]
        if (a === undefined)
            return
        // 回复已消费该通知：移出 active（否则残留条目会挡后续转后台补发通知）
        removeActive(id)
        const sid = String(a.sheetId || "")
        if (sid === "")
            return
        // 聚焦（页面可能隐藏即卸载，附着后补投）+ 框架通知递回来源页面
        const hit = ShellStore.focusSheet(sid)
        if (hit !== "")
            ShellStore.queueNotice(sid, "steer.notificationReply", { text: String(text) })
    }

    property Connections systemConn: Connections {
        target: SystemNotifier
        function onActivated(identifier) { HostNotifier.onSystemActivated(identifier) }
        function onReplied(identifier, text) { HostNotifier.onSystemReplied(identifier, text) }
    }

    // 注意来源被对账清掉（句柄销毁 / failed / 真关闭）→ 同步撤系统通知
    property Connections attentionClearedConn: Connections {
        target: AttentionRegistry
        function onCleared(entry) { HostNotifier.cancelAttention(entry.sheetId || "") }
    }

    // ---- 窗口活跃态迁移 ----
    function onWindowActiveChanged() {
        if (ShellStore.windowActive) {
            // 回前台：本轮尚未弹过 toast 的注意若不可见+不活跃，补弹 toast 一次
            //（手动关闭过的本轮不再重弹——见 toastShown）
            const list = AttentionRegistry.entriesList()
            for (let i = 0; i < list.length; i++) {
                const e = list[i]
                const sid = String(e.sheetId || "")
                if (sid === "" || toastShown[sid] === true)
                    continue
                if (!ShellStore.sheetAttentionVisibleActive(sid)) {
                    ShellStore.showWaitingAttention(sid)
                    markToastShown(sid)
                }
            }
            return
        }
        if (!SystemNotifier.supported)
            return
        // 转后台：仍活跃的注意补发系统通知（前台时只弹了 toast；沿用事件 summary）
        const list = AttentionRegistry.entriesList()
        for (let i = 0; i < list.length; i++) {
            const e = list[i]
            const sid = String(e.sheetId || "")
            if (sid === "")
                continue
            const summary = attentionSummary[sid] !== undefined ? String(attentionSummary[sid]) : ""
            notifyAttention(sid, summary)
        }
    }

    property Connections windowConn: Connections {
        target: ShellStore
        function onWindowActiveChanged() { HostNotifier.onWindowActiveChanged() }
    }

    function removeActive(id) {
        if (active[id] === undefined)
            return
        const next = Object.assign({}, active)
        delete next[id]
        active = next
    }

    // 对账兜底（ShellStore.reconcileHostToasts 每次 updateStatusCounts 调）：active
    // 里句柄已消失 / failed 的 sheet → 撤下它的全部通知（覆盖 work:/terminal:；
    // attention 另经 AttentionRegistry.cleared 撤过，幂等）
    function reconcile() {
        const dead = {}
        const keys = Object.keys(active)
        for (let i = 0; i < keys.length; i++) {
            const sid = String(active[keys[i]].sheetId || "")
            if (sid === "")
                continue
            const h = ShellStore.sheetHandles[sid]
            if (h === undefined || h.failed)
                dead[sid] = true
        }
        const ids = Object.keys(dead)
        for (let i = 0; i < ids.length; i++)
            dropSheet(ids[i])
    }

    // sheet 真关闭 / 句柄消失：撤下该 sheet 的全部通知（attention 由 registry
    // cleared 已撤一份，这里兜住 terminal/work 并清限流表 / 本轮标记）
    function dropSheet(sheetId) {
        const sid = String(sheetId || "")
        clearRoundMarks(sid)
        const keys = Object.keys(active)
        for (let i = 0; i < keys.length; i++) {
            if (active[keys[i]].sheetId === sid) {
                SystemNotifier.cancel(keys[i])
                removeActive(keys[i])
            }
        }
        if (terminalLastAt[sid] !== undefined) {
            const next = Object.assign({}, terminalLastAt)
            delete next[sid]
            terminalLastAt = next
        }
    }
}

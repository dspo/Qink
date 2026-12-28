pragma ComponentBehavior: Bound
import QtQuick

// 自检驱动（仅 STEER_SELFTEST=1 时由 main 装载）：向 C++ 自检（src/selftest.cpp）
// 暴露状态注入与数据读取。正常启动不创建，不参与 UI；注入走产品路径，写盘
// 落在 main.cpp 隔离出来的 STEER_STATE_ROOT 临时目录，不碰真实 ~/.steer。
Item {
    id: selfTestRoot
    objectName: "selfTest"

    // 注入：内存内新建一个 SessionContainer 并实例化两个 Web 页（对标常规手测场景）
    function setup() {
        ShellStore.createContainerWithPage("", "web")
        ShellStore.instantiate("web", ShellStore.activeNodeNid)
    }

    function activeNid() { return ShellStore.activeNodeNid }
    function layoutJson() {
        const canon = (v) => Array.isArray(v) || (v && typeof v === "object" && typeof v.length === "number")
            ? Array.from(v, canon)
            : v && typeof v === "object"
                ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o }, {})
                : v
        return JSON.stringify(canon(ShellStore.layout))
    }

    function activeMapJson() { return JSON.stringify(ShellStore.activeMap) }

    // 在指定组追加一个 Web 页（搭建多层树的测试夹具用）
    function addSheetTo(nid) {
        ShellStore.instantiate("web", nid)
    }

    // F3 夹具：给二元 split 注入小数权重（产品路径 commitSplitSizes 收数组）
    function commitSplitSizes(nid, a, b) {
        ShellStore.commitSplitSizes(nid, [a, b])
    }

    // F3s 夹具：侧栏宽写入（落点归整在 Main.qml 消费端绑定）
    function setSidebarWidth(w) {
        ShellStore.sidebarWidth = w
    }

    // 在指定组追加一个 thinking 页（自检夹具：同组双 thinking 页分屏）
    function addThinkingTo(nid) {
        return ShellStore.instantiate("thinking", nid)
    }

    // ---- Pi 会话桥用例（src/selftest.cpp 的 P 组）----

    // 新建一个带「对话」sheet 的容器
    function setupSession() {
        ShellStore.createContainerWithPage("", "session")
    }

    // 切页签走产品路径（SC 组的隐藏/切回夹具用）
    function activateTab(nid, idx) { ShellStore.activateTab(nid, idx) }
    function toggleZoomProbe(nid) { ShellStore.toggleZoom(nid) }
    function splitWithNewProbe(nid, side, kind) { ShellStore.splitWithNew(nid, side, kind) }

    function sheetKind(sheetId) { return ShellStore.handleFor(sheetId).kind }
    // 属性上报协议读侧探针：sheet 当前标题与图标（W 组用）
    function sheetTitle(sheetId) { return ShellStore.handleFor(sheetId).title }
    function sheetIcon(sheetId) { return ShellStore.handleFor(sheetId).icon }
    // Pi 的进程级句柄（qink-plugin-shell 单实例；进程在首条出站帧到达时才拉起，
    // 这里只是取句柄）。C++ 自检经它 findChannel / running / stop / helloReply
    function piLink() {
        return SidecarPlugin.instance(AppRegistry.surfaceSpec("session").appId)
    }

    // open 失败通知路径的夹具：对地址「fail-xyz」的频道（桩对该地址的 open 故意回
    // ok:false），不进任何 WebChannel，只为验证宿主把控制应答失败转告页面
    //（频道的 openFailed）。process 属性的类型工具局限同 WebAppSheet，局部豁免
    SidecarChannel {
        id: openFailChannel
        // qmllint disable missing-type
        process: selfTestRoot.piLink()
        // qmllint enable missing-type
        address: "fail-xyz"
    }
    function failBridge() { return openFailChannel }

    // 附着进度转发路径的夹具：地址「boot-xyz」的频道，不进任何 WebChannel——独立
    // 探针频道的记录器只看本频道信号，与页面会话的断言互不干扰（桩对每次 open 都
    // 回 progress，幂等早退除外）。只为验证 progress → 状态报告 → open ok 后保留现值
    SidecarChannel {
        id: bootProbeChannel
        // qmllint disable missing-type
        process: selfTestRoot.piLink()
        // qmllint enable missing-type
        address: "boot-xyz"
    }
    function bootBridge() { return bootProbeChannel }

    // 常驻 body 层当前持有的 sheetId 列表
    function openSheetIdsJson() {
        let ids = []
        for (let i = 0; i < ShellStore.openSheetsModel.count; i++)
            ids.push(ShellStore.openSheetsModel.get(i).sheetId)
        return JSON.stringify(ids)
    }

    // 关闭根组的唯一 sheet（走产品路径 closeTab）
    function closeOnlySheet() {
        ShellStore.closeTab(ShellStore.layout.nid, 0)
    }

    function sheetContainerId(sheetId) { return ShellStore.sheetContainer[sheetId] || "" }

    // ---- 页面冒烟探针（src/selftest.cpp 的 P 组）----

    // JS 控制台错误计数与最近一条（attachJsProbe 之后由视图回调推进）。
    // 计数跨 attach 累计：视图隐藏/切回会销毁重建并重新 attach（S5），清零会
    // 丢掉前一实例的错误，SC10 断言的是全程累计量。最近一条只描述当前实例，
    // 每次 attach 重置
    property int jsErrorCount: 0
    property string jsLastError: ""
    // runJavaScript 的结果与完成标志（runJs 之后由回调异步推进）
    property string jsResult: ""
    property bool jsDone: false

    // 给会话视图挂上探针：收集控制台错误（level 2 = ErrorMessageLevel）。
    // 要在页面 JS 开始执行前调用——视图一创建就来，晚到会漏掉装载期的错误
    function attachJsProbe(view) {
        jsLastError = ""
        view.javaScriptConsoleMessage.connect(function (level, message) {
            if (level === 2) {
                jsErrorCount++
                jsLastError = message
            }
        })
    }

    // 在页面里执行一段 JS，结果落进 jsResult（回调异步，C++ 侧轮询 jsDone）
    function runJs(view, script) {
        jsDone = false
        view.runJavaScript(script, function (result) {
            jsResult = String(result)
            jsDone = true
        })
        return true
    }
    // ---- 持久化用例（src/selftest.cpp 的 X/Y 组）----

    function containerCount() { return ShellStore.containersModel.count }
    function sheetGated(sheetId) { return ShellStore.isGated(sheetId) }
    function liftGate(sheetId) { return ShellStore.liftGate(sheetId) }
    function closeSheet(sheetId) { return ShellStore.closeSheetById(sheetId) }
    function instantiateSession() { ShellStore.instantiate("session", ShellStore.activeNodeNid, {}) }
    function archiveContainer(cid) { return ShellStore.archiveContainer(cid) }
    // 二次确认路（容器行原地「确认」按钮的产品路径）：drain 裁决相自动继续
    // 不弹模态。独立探针而非可选参：QML 函数按全参个数登记元方法，
    // 加参会让既有 argc=1 的 invokeMethod 全部找不到方法
    function archiveContainerConfirmed(cid) { return ShellStore.archiveContainer(cid, true) }
    // 磁盘上的 v1 布局读回（落盘断言走它，不经内存布局）
    function persistedLayoutJson(cid) {
        return JSON.stringify(Workspaces.loadContainerLayout(cid))
    }
    // 不驱逐 × 回场用例：新起容器、按 id 回场、读活动容器 id
    function setupOneWeb() { ShellStore.createContainerWithPage("", "web") }
    function activeContainerId() { return ShellStore.activeContainerId }
    function parkedOrderJson() { return JSON.stringify(ShellStore.parkedOrder) }
    function layoutsKeysJson() { return JSON.stringify(Object.keys(ShellStore.layouts)) }
    function openContainerById(cid) { ShellStore.openContainer(cid) }

    // ---- 终止契约用例（src/selftest.cpp 的 TERMINATE 组）----
    // 指定 sheet id 建会话容器（busy-/crash-/neverclose- 前缀驱动桩探针）
    function setupSessionId(sid) { ShellStore.createContainerWithPage("", "session", sid) }
    function drainPhase() { return ShellStore.drain.phase }
    function drainContinue() { ShellStore.drain.continueDrain() }
    function drainCancel() { ShellStore.drain.cancelDrain() }
    function archivedCount() { return ShellStore.archivedModel.count }
    function isArchived(cid) { return ShellStore.archivedIndexOf(cid) >= 0 }
    function unarchive(cid) { ShellStore.unarchiveContainer(cid) }

    // ---- 项目软删除用例（src/selftest.cpp 的 PJ 组）----
    // 与 ProjectDialog.onCreated 同款：后端写盘成功后补内存行（产品路径）
    function createProject(name, dir) {
        const rec = Workspaces.createProject(name, dir)
        if (!rec.error)
            ShellStore.projectsModel.append({
                id: rec.id, name: rec.name, path: rec.path, roots: rec.roots || [],
                count: 0, deleted: false, deletedAt: 0
            })
        return JSON.stringify(rec)
    }
    // 多根创建（src/selftest.cpp 的 PJROOTS 组）：与 ProjectDialog.create()
    // 同款——全 rootsDraft 传后端（rootsJson 是 [{path, primary}...] 的 JSON）
    function createProjectRoots(name, rootsJson) {
        const rec = Workspaces.createProject(name, JSON.parse(rootsJson))
        if (!rec.error)
            ShellStore.projectsModel.append({
                id: rec.id, name: rec.name, path: rec.path, roots: rec.roots || [],
                count: 0, deleted: false, deletedAt: 0
            })
        return JSON.stringify(rec)
    }
    function createContainerWithPage(pid, kind) { ShellStore.createContainerWithPage(pid, kind) }
    function projectRowJson(pid) {
        const i = ShellStore.projectIndexOf(pid)
        return i >= 0 ? JSON.stringify(ShellStore.projectsModel.get(i)) : "{}"
    }
    // 项目行全量快照（X 组多根读侧投影断言用）
    function projectsRowsJson() {
        let rows = []
        for (let i = 0; i < ShellStore.projectsModel.count; i++)
            rows.push(ShellStore.projectsModel.get(i))
        return JSON.stringify(rows)
    }
    // 容器 cwd 快照（PJROOTS 组：新容器 cwd 取主根断言用）
    function containerCwd(cid) {
        const i = ShellStore.containerIndexOf(cid)
        return i >= 0 ? ShellStore.containersModel.get(i).cwd : ""
    }
    function projectLiveContainerIdsJson(pid) {
        let ids = []
        for (let i = 0; i < ShellStore.containersModel.count; i++) {
            const c = ShellStore.containersModel.get(i)
            if (c.projectId === pid)
                ids.push(c.id)
        }
        return JSON.stringify(ids)
    }
    function pendingProjectRemovalJson() { return JSON.stringify(ShellStore.pendingProjectRemoval) }
    function removeProject(pid) { ShellStore.removeProject(pid) }
    function cancelProjectRemoval() { ShellStore.cancelProjectRemoval() }
    function confirmProjectRemoval() { ShellStore.confirmProjectRemoval() }
    function projectRemovalError() { return ShellStore.projectRemovalError }

    // ---- 外壳通道用例（src/selftest.cpp 的 V 组）----

    // 新开浏览器页走产品路径；返回新 sheet id（"" 表示没有活动容器）
    function openBrowserWithUrl(url) { return ShellStore.openBrowserWithUrl(url) }

    // 页签句柄是否还在（V5 的「已关」判据：句柄随 syncOpenSheets 回收；
    // sheetContainer 是归属映射、关页签不清，不能拿来判）
    function hasSheet(sheetId) { return ShellStore.sheetHandles[sheetId] !== undefined }

    // 无活动容器路径的夹具：临时收走活动容器，调用后原样还原（不碰持久化）
    function openBrowserWithoutContainer(url) {
        let saved = ShellStore.activeContainerId
        ShellStore.activeContainerId = ""
        let id = ShellStore.openBrowserWithUrl(url)
        ShellStore.activeContainerId = saved
        return id
    }

    // ---- 浏览器上下文 Demo（浏览器侧选区/元素 → 有界 JSON；暂不接 agent）----

    // 建一个带浏览器页的容器并向右拆出 browsercontext Demo sheet；返回浏览器 sheetId
    function setupBrowserContextDemo(sheetId) {
        ShellStore.createContainerWithPage("", "web", sheetId)
        const tab = ShellDeriveLogic.locateSheetTab(ShellStore.layout, sheetId)
        if (tab.found)
            ShellStore.splitWithNew(String(tab.nid), "right", "browsercontext")
        return sheetId
    }

    // 在活动容器当前页签组新建一个终端 sheet（SHEET_API 自检用）
    function openTerminalSheetForApi(shellPath) {
        return ShellStore.instantiate("terminal", ShellStore.activeNodeNid,
            { shell: String(shellPath) })
    }

    // ---- 子代理只读页签用例（src/selftest.cpp 的 SUBSESSION 组）----

    // 经宿主侧唯一的开页签路径：ShellStore.openSubsessionSheet（B3 的名册行经
    // ShellBridge.subagentSheetRequested 同达这里）。返回页签 id（"" = 未打开）
    function openSubsessionSheet(captainId, runId, title) {
        return ShellStore.openSubsessionSheet(captainId, runId, title)
    }

    // sheet 的只读旗标（manifest surface readOnly：只读镜像页由它派生「不计 unread、
    // 终止不问用户」，页面从自己的后端读同一事实）；未登记 id 回 false
    function sheetReadOnly(sheetId) {
        return AppRegistry.surfaceSpec(ShellStore.handleFor(sheetId).kind).readOnly === true
    }

    // ---- 终端 sheet 用例（src/selftest.cpp 的 TERMINAL_SHEET 组）----

    // 铸一个无初始页的容器：终端组夹具不落 WebEngine（QT_QUICK_BACKEND=software
    // 组合下 WebEngineView 不参与，terminal-architecture.md §6.3），只走产品
    // 路径——Workspaces 铸持久容器、内存行 + 空布局、openContainer 打开
    function setupTerminalContainer() {
        let rec = Workspaces.createContainer("", "")
        if (!rec || rec.error)
            return ""
        ShellStore.containersModel.append({
            id: rec.id, projectId: "", name: "", title: "", cwd: "",
            branch: "", updatedAt: rec.updatedAt || Date.now(), sheetCount: 0,
            panelsJson: "[]", layoutActive: 0,
            runningCount: 0, waitingCount: 0, unreadCount: 0, errorCount: 0, lastActiveAt: 0
        })
        let l = Object.assign({}, ShellStore.layouts)
        l[rec.id] = { zoom: "", root: null, sheets: {} }
        ShellStore.layouts = l
        ShellStore.openContainer(rec.id)
        return rec.id
    }

    // 经入口同款路径（instantiate）实例化终端，返回新 sheet id；shell 非空时
    // 作描述符 params.shell 种子（body 创建时读取——夹具注 trap 脚本用）
    function setupTerminal(shell) {
        let params = shell ? { shell: String(shell) } : {}
        return ShellStore.instantiate("terminal", ShellStore.activeNodeNid, params)
    }

    // 代码空间夹具：空容器 + 指定 root 的 codespace sheet（自检驱动真桥读盘）
    function setupCodespace(root) {
        setupTerminalContainer()
        return ShellStore.instantiate("codespace", ShellStore.activeNodeNid, { root: String(root) })
    }

    // QuickIdea 自检夹具：无初始页容器 + 指定 root 的真 sheet（真实 controller/sidecar）
    function setupQuickIdea(root) {
        setupTerminalContainer()
        return ShellStore.instantiate("quickidea", ShellStore.activeNodeNid,
            { root: String(root) })
    }

    // kind 注册元数据探针（hosting/restore/termination/graceMs 断言）
    function sheetSpecJson(kind) { return JSON.stringify(AppRegistry.surfaceSpec(kind)) }

    // kindSpecs 裸直取守卫探针：web/subsession 恒有 base/glyph——manifest 驱动后
    // 声明可能缺项（schema 各自 Optional），ShellStore 直取点须恒有值（评审 th_PVERGC）
    function kindSpecsGuardJson() {
        return JSON.stringify({ web: ShellStore.kindSpecs.web, subsession: ShellStore.kindSpecs.subsession })
    }

    // 主题翻面探针（外观断言用）：Theme.dark 是可写测试缝
    //（AppearanceController 头注），自检经此读/写后自行复位
    function themeDark() { return Theme.dark }
    function setThemeDark(dark) { Theme.dark = dark }

    // 终止契约义务探针：forceHook 是否已登记（graceful kind 必须登记）
    function terminalForceHooked(sheetId) {
        let lc = ShellStore.lifecycleFor(sheetId)
        return lc && lc.forceHook !== null && lc.forceHook !== undefined
    }

    function hasOpenSheet(id) {
        for (let i = 0; i < ShellStore.openSheetsModel.count; i++)
            if (ShellStore.openSheetsModel.get(i).sheetId === id)
                return true
        return false
    }

    // ---- capabilities 声明==接线用例（src/selftest_capabilities.cpp 的 CAP 组）----

    // channel 注册面探针：从给定视觉树根（C++ 传 window.contentItem——SelfTest
    // 是独立根对象，没有 Window 附件）按 handle.sheetId 定位 body（常驻 body 层
    // 可能有前序容器的同名 body，按名找第一个不算数——findSheetBody 同款纪律），
    // 读其 registeredChannelIds()（WebChannel.id 名集；附件属性只在 QML 侧合法）。
    // body 未就位返回 ""（C++ 侧 waitUntil 轮询）
    function sheetChannelIdsJson(rootItem, sheetId) {
        if (!rootItem)
            return ""
        function walk(item) {
            if (typeof item.registeredChannelIds === "function"
                    && item.handle && item.handle.sheetId === sheetId)
                return item.registeredChannelIds()
            for (let i = 0; i < item.children.length; i++) {
                const hit = walk(item.children[i])
                if (hit !== "")
                    return hit
            }
            return ""
        }
        return walk(rootItem)
    }

    // ---- 容器行活态用例（src/selftest.cpp 的 STATUS 探针）----

    // 指定容器树里的第一个 sheet（聚合用例的写入目标）
    function firstSheetOfContainer(cid) {
        const ids = ShellStore.collectSheetsOf(cid)
        return ids.length > 0 ? ids[0] : ""
    }

    // 直接写 handle 的状态通道（不经 WebAppSheet/后端）：聚合与展开的纯 QML 探针
    function setSheetStatus(sheetId, statusJson) {
        const s = JSON.parse(statusJson)
        const h = ShellStore.handleFor(sheetId)
        h.busy = s.busy === true
        h.waiting = s.waiting === true
        h.unread = s.unread === true
        h.failed = s.failed === true
        h.lastActiveAt = Number(s.lastActiveAt) || 0
    }

    // 容器行的四列快照（ShellStore.updateStatusCounts 的产物）
    function containerStatusJson(cid) {
        const i = ShellStore.containerIndexOf(cid)
        if (i < 0)
            return "{}"
        const c = ShellStore.containersModel.get(i)
        return JSON.stringify({
            runningCount: c.runningCount, waitingCount: c.waitingCount || 0,
            unreadCount: c.unreadCount,
            errorCount: c.errorCount, lastActiveAt: c.lastActiveAt
        })
    }

    // 单个 sheet 的状态通道快照（channel.state → WebAppSheet → handle 的端到端探针）
    function sheetStatusJson(sheetId) {
        const h = ShellStore.handleFor(sheetId)
        return JSON.stringify({
            busy: h.busy, waiting: h.waiting, unread: h.unread, failed: h.failed,
            lastActiveAt: h.lastActiveAt
        })
    }

    // 状态行分段的独立探针：不依赖侧栏 ListView 是否创建了容器行委托
    Item {
        visible: false
        width: 220
        height: 90

        SidebarContainerRow {
            id: statusProbeRow
            width: 200
            title: "probe"
            cwd: "/tmp/probe"
            sheetCount: 1
            containerId: "probe"
            archived: false
            grouped: false
            groupFirst: false
            groupLast: false
            runningCount: 0
            waitingCount: 0
            unreadCount: 0
            errorCount: 0
            lastActiveAt: 0
        }
    }

    function setStatusProbe(statusJson) {
        const s = JSON.parse(statusJson)
        statusProbeRow.runningCount = Number(s.running) || 0
        statusProbeRow.waitingCount = Number(s.waiting) || 0
        statusProbeRow.unreadCount = Number(s.unread) || 0
        statusProbeRow.errorCount = Number(s.error) || 0
    }

    // 按 objectName 递归找视觉子项（状态行视觉不变量探针，issue_5）
    function findByName(item, name) {
        if (item.objectName === name)
            return item
        for (let i = 0; i < item.children.length; i++) {
            const hit = findByName(item.children[i], name)
            if (hit)
                return hit
        }
        return null
    }

    function statusProbeJson() {
        const runText = findByName(statusProbeRow, "runningCountText")
        const waitText = findByName(statusProbeRow, "waitingCountText")
        const unreadText = findByName(statusProbeRow, "unreadCountText")
        const errorText = findByName(statusProbeRow, "errorCountText")
        const unread = findByName(statusProbeRow, "unreadIndicator")
        const error = findByName(statusProbeRow, "errorIndicator")
        const icon = findByName(statusProbeRow, "sheetsIcon")
        // 四格四色直角身份色（issue_5）：格序对齐 Theme 色板、radius 0、
        // 不随状态 tint 变单色（色板互异由 tst_SheetsIcon 承跑）
        let iconQuadsOk = !!icon && icon.children.length === 4
        if (iconQuadsOk) {
            const want = [Theme.sheetsQuad1, Theme.sheetsQuad2, Theme.sheetsQuad3, Theme.sheetsQuad4]
            for (let i = 0; i < 4; i++) {
                const quad = icon.children[i]
                iconQuadsOk = iconQuadsOk && quad.radius === 0 && Qt.colorEqual(quad.color, want[i])
            }
        }
        return JSON.stringify({
            height: statusProbeRow.height,
            runningShown: statusProbeRow.statusRunningShown,
            waitingShown: statusProbeRow.statusWaitingShown,
            unreadShown: statusProbeRow.statusUnreadShown,
            errorShown: statusProbeRow.statusErrorShown,
            spinnerVariant: statusProbeRow.statusSpinnerVariant,
            runningText: runText ? runText.text : "",
            waitingText: waitText ? waitText.text : "",
            unreadText: unreadText ? unreadText.text : "",
            errorText: errorText ? errorText.text : "",
            // 未读=空心蓝圈 / 错误=实心红点（issue_5 不变量）。实心以填充
            // alpha 断言：Rectangle 未显式设 border 时读值为幻影默认
            // （width 1/黑）但不参与渲染，读 border.width 判不了实心
            unreadHollow: !!unread && unread.color.a === 0 && unread.border.width === 1.5,
            unreadRingInfo: !!unread && Qt.colorEqual(unread.border.color, Theme.info),
            errorSolid: !!error && error.color.a === 1
                && Qt.colorEqual(error.color, Theme.destructive),
            iconQuadsOk: iconQuadsOk
        })
    }

    // ---- 待答注意力与 ask 跳转（issue_14）----

    // sheet 后面有没有活页面（WebAppSheet 把信纸桥的 attached 绑到句柄：页面接上
    // 通道后置 true，视图卸载即复位）。待投通知只投给活页面——WAITFOCUS 的
    // 「曾加载页签隐藏后复位」与补投夹具用它
    function sheetPageAttached(sheetId) {
        return ShellStore.handleFor(sheetId).pageAttached
    }

    // 聚焦待答会话页签（toast 点击的同款落点）；返回命中的 sheetId（"" = 未命中）
    function focusSessionSheet(sessionId) {
        return ShellStore.focusSessionSheet(sessionId)
    }

    // 待投的跳转通知是否在表（目标页未附着时留下，补投前的探针）
    function pendingAskJump(sheetId) {
        const queued = ShellStore.pendingNotices[sheetId] || []
        for (let i = 0; i < queued.length; i++)
            if (queued[i].name === "steer.jumpToPending")
                return true
        return false
    }

    // 模拟目标 sheet 的补投路径（页面附着 / 频道 opened 时 WebAppSheet 调的同款）
    function flushNotices(sheetId) {
        ShellStore.flushNotices(sheetId)
    }

    // ---- 宿主级 toast 用例（src/selftest_shell.cpp 的 HOSTTOAST 组）----

    // 当前 toast 列表快照（不含函数句柄；动作看 key → 函数表）
    function hostToastsJson() {
        const out = []
        const model = ShellStore.hostToasts
        for (let i = 0; i < model.count; i++) {
            const t = model.get(i)
            out.push({
                key: t.key, message: t.message, actionLabel: t.actionLabel,
                severity: t.severity, sticky: t.sticky, dismissible: t.dismissible,
                durationMs: t.durationMs,
                hasAction: ShellStore.hostToastActions[t.key] !== undefined
            })
        }
        return JSON.stringify(out)
    }
    function showHostToast(optsJson) {
        const o = JSON.parse(optsJson)
        ShellStore.showHostToast({
            key: o.key,
            message: o.message,
            actionLabel: o.actionLabel || "",
            severity: o.severity || "",
            sticky: o.sticky === true,
            dismissible: o.dismissible !== false,
            durationMs: o.durationMs,
            action: o.probeAction === true ? function() { selfTestRoot.hostToastProbeActions++ } : null
        })
    }
    property int hostToastProbeActions: 0
    function hostToastProbeActionsCount() { return hostToastProbeActions }
    function activateHostToast(key) { ShellStore.activateHostToast(key) }
    function dismissHostToast(key) { ShellStore.dismissHostToast(key) }
    function dismissWaitingAttention(sheetId) { ShellStore.dismissWaitingAttention(sheetId) }
    function clearHostToasts() {
        const keys = []
        const model = ShellStore.hostToasts
        for (let i = 0; i < model.count; i++)
            keys.push(model.get(i).key)
        for (let i = 0; i < keys.length; i++)
            ShellStore.dismissHostToast(keys[i])
    }
    function hostWindowActive() { return ShellStore.windowActive }
    function setHostWindowActive(active) { ShellStore.windowActive = active === true }

    // ---- 宿主事件/事实面用例（issues-1208 issue_7；selftest_events.cpp 的 EVENTS
    // 组与 HOSTTOAST 组）----
    // 经 sheet 级 facade 发事件（appId 宿主按 kind 填、sheetId 自动）
    function publishSheetEvent(sheetId, name, summary) {
        const h = ShellStore.handleFor(sheetId)
        if (h === undefined)
            return
        h.publishEvent(name, summary !== "" ? { summary: summary } : {})
    }
    function attentionCount() { return AttentionRegistry.count() }
    function attentionHas(sheetId) { return AttentionRegistry.has(sheetId, "") }
    function attentionEntriesJson() { return JSON.stringify(AttentionRegistry.entriesList()) }
    function channelSourceCount() { return Object.keys(ShellStore.channelSourceMap).length }
    // 测试用频道来源登记（token = 本 SelfTest 对象身份，模拟 WebAppSheet 登记/注销）
    function registerTestChannelSource(address, sheetId) {
        ShellStore.registerChannelSource(address, sheetId, selfTestRoot)
        return ShellStore.channelSourceMap[address] !== undefined
    }
    function unregisterTestChannelSource(address, wrongToken) {
        ShellStore.unregisterChannelSource(address, wrongToken === true ? ShellStore : selfTestRoot)
    }
    function sheetIdForEventAddress(address) {
        return ShellStore.sheetIdForEvent({ address: address })
    }

    // ---- 系统通知用例（src/selftest_notify.cpp 的 NOTIFY 组，issues-1208 issue_6）----
    function clearNotifyRecords() { SystemNotifier.clearRecords() }
    function notifyRecordsJson() { return JSON.stringify(SystemNotifier.records()) }
    function simulateNotificationActivate(identifier) { SystemNotifier.simulateActivate(identifier) }
    function simulateNotificationReply(identifier, text) { SystemNotifier.simulateReply(identifier, text) }
    function notifyTerminal(sheetId, title, body) { HostNotifier.notifyTerminal(sheetId, title, body) }
    function hostNotifierActiveJson() { return JSON.stringify(HostNotifier.active) }
    function sheetShownInCanvas(sheetId) { return ShellStore.sheetShownInActiveCanvas(sheetId) }
    function focusSheetProbe(sheetId) { return ShellStore.focusSheet(sheetId) }
    function pendingNoticesJson(sheetId) {
        return JSON.stringify(ShellStore.pendingNotices[sheetId] || [])
    }

    // ---- dock 未读 badge 用例（src/selftest_badge.cpp 的 BADGE 组，issues-1207 issue_2）----
    function clearBadgeRecords() { DockBadge.clearRecords() }
    function badgeRecordsJson() { return JSON.stringify(DockBadge.records()) }

    // ---- thinking sheet 用例（src/selftest.cpp 的 THINKING_SHEET 组）----

    // 在指定项目里建 thinking 页（真实入口 createContainerWithPage；sid 可覆写
    // 供恢复演练同 sheetId 重开），返回 sheetId（默认铸造规则 thinking:<cid>-1）
    function setupThinkingSheetIn(pid, sid) {
        ShellStore.createContainerWithPage(pid, "thinking", sid)
        return sid !== "" && sid !== null && sid !== undefined
            ? String(sid)
            : "thinking:" + ShellStore.activeContainerId + "-1"
    }

    // ThinkingPort 探针（real 委派面，冻结契约单例；mockMode=false 断言用）
    function thinkingPort() { return ThinkingPort }

    // 活跃 thinking 会话数（C++ 单例；恢复演练的落定探针——槽位扫除完才为零）
    function thinkingActiveSessions() { return ThinkingLink.activeSessions() }

    // thinking 信号面计数器（THINKING_SHEET 组用）：wrapper 转发的真实信号流。
    // 连接挂本 Item（常驻自检驱动），C++ 经下面的读值函数轮询——Qt6 没有
    // 「QMetaMethod 信号 + functor」的 connect 重载，QML 侧记录是最省的探针
    property int thinkingEventCount: 0
    property var thinkingEventTypes: []
    property bool thinkingBusySeen: false
    property bool thinkingBusyGone: false
    property var thinkingSnapshotEntries: []

    function thinkingResetBusyProbe() {
        thinkingBusySeen = false
        thinkingBusyGone = false
        return true
    }
    function thinkingEventTypesJson() { return JSON.stringify(thinkingEventTypes) }
    function thinkingBusyJson() {
        return JSON.stringify({ seen: thinkingBusySeen, gone: thinkingBusyGone })
    }
    function thinkingSnapshotJson() { return JSON.stringify(thinkingSnapshotEntries) }

    Connections {
        target: ThinkingPort

        function onEvent(type, payload) {
            selfTestRoot.thinkingEventCount++
            selfTestRoot.thinkingEventTypes =
                selfTestRoot.thinkingEventTypes.concat([String(type)])
        }
        function onSnapshotReady(sessionId, entries) {
            selfTestRoot.thinkingSnapshotEntries = entries
        }
        function onStateChanged(busy, unread, failed) {
            if (busy)
                selfTestRoot.thinkingBusySeen = true
            else if (selfTestRoot.thinkingBusySeen)
                selfTestRoot.thinkingBusyGone = true
        }
    }
}

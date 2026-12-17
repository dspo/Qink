pragma Singleton
import QtQuick

// 工作台状态与操作：
//  - 侧栏真实数据来自 C++ 后端 Workspaces（~/.steer 的 registry/projects/layouts）；
//  - 画布布局是递归的 dock 树（对标 nsh DockAreaLayout）：
//      { type: "tabs",  nid, sheets: [sheetId...], active }
//      { type: "split", nid, axis: "h"|"v", sizes: [a, b], children: [node, node] }
//    页签激活状态存于 activeMap（按 nid），结构变更走不可变克隆 + 整树重赋值；
//    因而纯激活不重建委托（药丸/页签滑动动画得以保留）。
//  - 布局实时持久化（docs/canvas-persistence.md）：每容器落盘一份 v1 =
//    投影树（never 策略滤除 + 空组折叠）+ 该容器 sheet 描述符表（还原合同）+
//    激活态/缩放。装载时按描述符的 restore 策略裁决形态：auto 重建 body、
//    manual 挂恢复门（RestoreGateSheet）、never 已在保存侧滤除。
//  - 页面实例化：容器内页签栏「+」直接在当前容器实例化；项目行「+」先经
//    Workspaces 铸持久容器再实例化；新建项目对话框写 projects.json。
//  - 页签拖拽：组内重排、跨组移动、靠 panel 左/右/上/下边缘停靠（四向分屏）。
QtObject {
    id: store

    // ---- 外壳状态 ----
    property bool sidebarVisible: true
    property int sidebarWidth: 232
    readonly property int sidebarMin: 200
    readonly property int sidebarMax: 360
    property bool projectDialogOpen: false
    // 终端输入聚焦态（TerminalSheet 上报）：全局快捷键据此让路给 shell 键道
    property bool terminalInputFocused: false
    // 关于 Steer 对话框（macOS 应用菜单 About 角色项 / 侧栏入口唤起）
    property bool aboutOpen: false
    // 设置独立顶窗（侧栏底部齿轮 / 应用菜单唤起，docs/subapp-framework.md §6.4）
    property bool settingsOpen: false
    // 主窗口是否活跃（Main.qml 绑定 appWin.active）：宿主 toast 的「可见 + 活跃」
    // 聚焦页短路与 WebAppSheet.visibleActive 同口径（issues-1207 issue_7）
    property bool windowActive: true
    // 窗口活跃态变化 → 重算 dock 未读 badge（不可见口径，issues-1207 issue_2）
    onWindowActiveChanged: updateAttentionBadge()

    // ---- 活动画布 ----
    property string activeContainerId: ""
    property string zoomedNid: ""
    property string activeNodeNid: ""      // 最近激活的 tabs 节点（顶栏/空态实例化目标）
    property var activeMap: ({})           // nid → active index
    // 页签激活（activeMap）/ 缩放切换（zoomedNid）这两条路径不经过 updateCounts：
    // dock badge 重算挂这两个属性的变化（覆盖 activateTab / toggleZoom / TabGroup 对
    // zoomedNid 的直接写入；issues-1207 issue_2）
    onActiveMapChanged: updateAttentionBadge()
    onZoomedNidChanged: updateAttentionBadge()

    // sheet 注册表：id → SheetHandle（运行时表现句柄；body 按属性上报协议写入，
    // 读侧只读——docs/sheet-handle-protocol.md）
    property var sheetHandles: ({})
    // 兜底句柄：未登记 id（如拖拽幽灵无 drag 时）返回它，不抛错、不按需创建
    readonly property SheetHandle missingHandle: SheetHandle {
        sheetId: ""
        kind: "file"
        title: ""
        glyph: "file"
    }
    // 句柄工厂：父到 store（QtObject 非视觉 Item，singleton 作父不违反
    // 「不往 singleton 挂 Item」红线），杜绝动态对象被 GC
    property Component handleComp: Component { SheetHandle {} }

    // sheet 终止契约注册表：id → SheetLifecycle（控制通道，与表现句柄分离——
    // docs/sheet-termination-protocol.md）。所有权/注入/销毁与 handle 同款
    property var sheetLifecycles: ({})
    // 兜底契约：未登记 id 返回它（信号无人接，编排侧按 immediate 处理），不按需创建
    readonly property SheetLifecycle missingLifecycle: SheetLifecycle { sheetId: "" }
    property Component lifecycleComp: Component { SheetLifecycle {} }
    // 活动容器的 dock 树根（null = 空画布）
    property var layout: null
    // 侧栏真实数据
    property ListModel projectsModel: ListModel {}
    property ListModel containersModel: ListModel {}
    // 已归档容器（归档可逆的读侧；侧栏当前不渲染「已归档」分组，数据留给设置页）
    property ListModel archivedModel: ListModel {}

    // 项目软删除：待确认请求（null = 无）与失败报告（非空时宿主渲染错误对话框）
    property var pendingProjectRemoval: null
    property string projectRemovalError: ""

    // cid → { zoom, root, sheets: {sheetId → 描述符} }
    // 描述符 { kind, restore, titleCache, params } 是持久化还原合同（v1），
    // 唯一来源在容器登记表里，经 descriptorFor 按 sheet 归属查得
    property var layouts: ({})
    // 恢复门控：装载时按 manual 策略挂上的 sheetId 集合（运行时态，liftGate
    // 解除、sheet 摘除时消亡；不持久化——策略每次装载重新裁决）
    property var restoredGates: ({})

    // 终止编排（docs/sheet-termination-protocol.md）：archive/close/quit 共用，
    // kind-blind 两相 drain。Main.qml 以 Loader 绑 drain.phase 挂确认对话框
    property ContainerDrain drain: ContainerDrain {}

    // 计数器（本轮创建的对象均不持久化）
    property int nidCounter: 1

    // kind → 标题字形静态表：改读注册表（docs/subapp-framework.md §6.3）——
    // 元数据单源是 subapps manifest（经 AppRegistry 单例，启动后静态）。
    // title/glyph 各自 Optional、各自兜底（schema 语义）：按字段独立兜底，
    // 任一项声明即入表——base 缺省回落 kind 本身、glyph 缺省 "file"；
    // 两项都未声明的 kind（如 wasm）不入表，调用方的 id 前缀 base + "file"
    // glyph 兜底路径逐字保持。各 kind 决策理由注释随 manifest 声明。旧表以
    // qsTr 包源串：仓库无翻译管线（无 .ts 文件），qsTr 返回源串，直读等价。
    readonly property var kindSpecs: {
        const specs = {}
        const apps = AppRegistry.apps()
        for (const app of apps) {
            for (const surface of app.surfaces) {
                if (surface.title === undefined && surface.glyph === undefined)
                    continue
                specs[surface.kind] = {
                    base: surface.title !== undefined ? surface.title : surface.kind,
                    glyph: surface.glyph !== undefined ? surface.glyph : "file"
                }
            }
        }
        return specs
    }

    // ---- nid / 树工具 ----
    function newNid() {
        let id = "n" + nidCounter
        nidCounter++
        return id
    }

    function cloneTree(tree) {
        return JSON.parse(JSON.stringify(tree))
    }

    function nodeByNidIn(tree, nid) {
        if (!tree)
            return null
        if (tree.nid === nid)
            return tree
        if (tree.type === "split") {
            for (let i = 0; i < tree.children.length; i++) {
                let found = nodeByNidIn(tree.children[i], nid)
                if (found)
                    return found
            }
        }
        return null
    }

    function nodeByNid(nid) {
        return nodeByNidIn(layout, nid)
    }

    function findPathIn(tree, nid) {
        if (!tree)
            return null
        if (tree.nid === nid)
            return []
        if (tree.type === "split") {
            for (let i = 0; i < tree.children.length; i++) {
                let sub = findPathIn(tree.children[i], nid)
                if (sub)
                    return [i].concat(sub)
            }
        }
        return null
    }

    function nodeByPath(tree, path) {
        let n = tree
        for (let i = 0; i < path.length; i++)
            n = n.children[path[i]]
        return n
    }

    // 结构变更：整树深拷贝后原地修改，再重赋值触发渲染更新。
    // fn 可返回替换整棵树的根（如根级 split/置空），返回 undefined 表示仅原地修改。
    function mutateTree(fn) {
        let t = cloneTree(layout)
        let replacement = fn(t)
        layout = replacement !== undefined ? replacement : t
    }

    // 树中所有 tabs 节点的 sheet 总数；首个 sheet 标题
    function walkTree(tree, fn) {
        if (!tree)
            return
        if (tree.type === "tabs") {
            fn(tree)
            return
        }
        for (let i = 0; i < tree.children.length; i++)
            walkTree(tree.children[i], fn)
    }

    // 空组摘除：从父 split 删掉该孩子；若父 split 因此只剩单孩子（退化），
    // 用唯一孩子替身（父是根则根被替身，否则替身占父在祖父里的槽位——祖父
    // 孩子数不变，折叠到此为止）。返回新根（根被替身时）/ undefined（根不变）
    // / null（整树置空）。
    function removeEmptyGroupIn(t, nid) {
        let p = findPathIn(t, nid)
        if (!p)
            return undefined
        if (p.length === 0)
            return null
        let parent = nodeByPath(t, p.slice(0, -1))
        parent.children.splice(p[p.length - 1], 1)
        if (parent.sizes)
            parent.sizes.splice(p[p.length - 1], 1)
        if (parent.children.length !== 1)
            return parent.children.length === 0 ? null : undefined
        let only = parent.children[0]
        if (p.length === 1)
            return only
        nodeByPath(t, p.slice(0, -2)).children[p[p.length - 2]] = only
        return undefined
    }

    // ---- sheet 注册表 ----
    function handleFor(id) {
        let h = sheetHandles[id]
        return h !== undefined ? h : missingHandle
    }

    function lifecycleFor(id) {
        let l = sheetLifecycles[id]
        return l !== undefined ? l : missingLifecycle
    }

    // SheetHandle.title 上报的派生回调：重算侧栏容器行等读侧派生量
    function handleTitleChanged(sheetId) {
        updateCounts()
    }

    // SheetHandle 状态上报（busy/unread/failed/lastActiveAt）的派生回调：
    // 只重算容器行四列，不碰布局（状态不是持久化布局的一部分）。注意力 toast 的
    // 事件驱动改走 AttentionRegistry（issues-1208 issue_7），不再在这条回调上
    function handleStatusChanged(sheetId) {
        updateStatusCounts()
    }

    // 终端 OSC 9/777 桌面通知（§4.7 parity）：body → 本店信号 → 窗口层
    // 托盘气泡（Main.qml）。payload 卫生已在 TerminalSession 集中做，这里
    // 纯转发——通知是窗口级关注，不落 handle（不是页签元数据）
    signal trayMessageRequested(string title, string body)
    function requestTrayMessage(title, body) {
        trayMessageRequested(String(title), String(body))
    }

    // sheet → container 归属（SheetHost 投影需要）
    property var sheetContainer: ({})
    // 常驻 body 层的打开 sheet 列表（增量同步，保 body 不重生）
    property ListModel openSheetsModel: ListModel {}
    // 切容器中间态挂起：openContainer 期间 layout 与 activeContainerId 短暂
    // 不一致（loadLayout 先换树、后换 active 名），标题上报等派生回调会在此
    // 窗口触发 updateCounts/persistTimer——syncOpenSheets 会把旧容器 sheet 误判
    // 移出常驻集合而回收句柄（占位回归），persistContainer 会把新树写进旧容器
    // 磁盘布局（串布局）。窗口内两者一律挂起，openContainer 收尾统一对账
    property bool transitioning: false
    // 被搁置画布的访问史（无上限）：访问过的容器 body 常驻，视图管理永不终止
    // 工作（定案见 docs/sheet-termination-protocol.md §6）。harness runtime 按
    // 空闲休眠收敛；session/codespace 渲染按可见性装载，web 页面保活是已接受
    // 的代价——不靠数量上限
    property var parkedOrder: []

    function ensureSheet(id, kind, title, glyph, containerId) {
        if (sheetHandles[id])
            return
        let h = handleComp.createObject(store, {
            sheetId: id, kind: String(kind), title: String(title), glyph: String(glyph)
        })
        sheetHandles = Object.assign({}, sheetHandles, {[id]: h})
        // 终止契约对象与句柄同生（同一生命周期终点销毁）
        let l = lifecycleComp.createObject(store, { sheetId: id })
        sheetLifecycles = Object.assign({}, sheetLifecycles, {[id]: l})
        sheetContainer = Object.assign({}, sheetContainer, {[id]: containerId || ""})
    }

    function containerIndexOf(cid) {
        for (let i = 0; i < containersModel.count; i++) {
            if (containersModel.get(i).id === cid)
                return i
        }
        return -1
    }

    function containerOf(cid) {
        let i = containerIndexOf(cid)
        return i >= 0 ? containersModel.get(i)
            : { id: "", projectId: "", title: "", cwd: "", updatedAt: 0, sheetCount: 0,
                panelsJson: "[]", layoutActive: 0,
                runningCount: 0, waitingCount: 0, unreadCount: 0, errorCount: 0, lastActiveAt: 0 }
    }

    function archivedIndexOf(cid) {
        for (let i = 0; i < archivedModel.count; i++) {
            if (archivedModel.get(i).id === cid)
                return i
        }
        return -1
    }

    // 取消归档：registry 清位（C++），重 append 活动行并打开（loadLayout 从磁盘
    // 重建原布局），摘已归档行。归档时布局文件保留，故恢复即原样
    function unarchiveContainer(cid) {
        let ai = archivedIndexOf(cid)
        let row = ai >= 0 ? archivedModel.get(ai) : null
        let rec = Workspaces.unarchiveContainer(cid)
        if (!rec || rec.error)
            return
        if (ai >= 0)
            archivedModel.remove(ai)
        if (containerIndexOf(cid) < 0) {
            containersModel.append({
                id: cid, projectId: row ? row.projectId : "", name: row ? row.title : "",
                title: row ? row.title : "", cwd: row ? row.cwd : "", branch: "",
                updatedAt: Date.now(), sheetCount: row ? row.sheetCount : 0,
                panelsJson: "[]", layoutActive: 0,
                runningCount: 0, waitingCount: 0, unreadCount: 0, errorCount: 0, lastActiveAt: 0
            })
        }
        openContainer(cid)
        updateCounts()
    }

    // ---- 真实数据装载（异步，随 Workspaces.stateReady 流入；按 id 增量合并）----
    function projectIndexOf(pid) {
        for (let i = 0; i < projectsModel.count; i++) {
            if (projectsModel.get(i).id === pid)
                return i
        }
        return -1
    }

    function applyState(state) {
        state.projects.forEach(function(p) {
            if (projectIndexOf(p.id) < 0)
                projectsModel.append({
                    id: p.id, name: p.name, path: p.path, roots: p.roots || [], count: 0,
                    deleted: p.deleted === true, deletedAt: p.deletedAt || 0
                })
        })
        state.containers.forEach(function(c) {
            if (containerIndexOf(c.id) < 0)
                containersModel.append({
                    id: c.id, projectId: c.projectId || "", name: c.title, title: c.title,
                    cwd: c.cwd, branch: "", updatedAt: c.updatedAt, sheetCount: c.sheetCount,
                    panelsJson: c.panelsJson || "[]", layoutActive: c.layoutActive || 0,
                    runningCount: 0, waitingCount: 0, unreadCount: 0, errorCount: 0, lastActiveAt: 0
                })
        })
        ;(state.archivedContainers || []).forEach(function(c) {
            if (archivedIndexOf(c.id) < 0)
                archivedModel.append({
                    id: c.id, projectId: c.projectId || "", name: c.title, title: c.title,
                    cwd: c.cwd, updatedAt: c.updatedAt, sheetCount: c.sheetCount
                })
        })
        updateCounts()
        if (activeContainerId === "") {
            let target = state.activeContainerId
            if (containerIndexOf(target) < 0)
                target = containersModel.count > 0 ? containersModel.get(0).id : ""
            openContainer(target)
        }
    }

    Component.onCompleted: {
        // 总装互换（接线篇 §11）：app 里 ThinkingPort 委派 C++ ThinkingLink（同一
        // 冻结契约）。bench（script/ThinkingBench.qml）不实例化本 store，mock
        // 时间线保留；自检经 Main 装载本 store，同样走 real 委派。
        ThinkingPort.mockMode = false
        updateCounts()
    }

    property Connections ws: Connections {
        target: Workspaces
        function onStateReady(state) {
            store.applyState(state)
        }
    }

    // ---- sheet 描述符（持久化还原合同，docs/canvas-persistence.md）----
    // 描述符唯一来源：layouts[cid].sheets[id]；body 经 updateSheetParams 回写
    // 参数，SheetHost 经此取恢复种子。未装载/未知 id 返回 null
    function descriptorFor(id) {
        let cid = sheetContainer[id]
        let entry = cid !== undefined && cid !== "" ? layouts[cid] : null
        return entry && entry.sheets ? (entry.sheets[id] || null) : null
    }

    // 新建 sheet 的描述符登记（描述符表 ≡ 树可达的创建侧半边；摘除侧由
    // persistContainer 按树可达收集 GC，无需簿记）。params 是持久化还原合同
    // 的种子（web 的 url、终端的 shell 覆盖等，形状归各 kind 自释义）
    function addSheetDescriptor(cid, id, kind, title, params) {
        let l = Object.assign({}, layouts)
        let entry = l[cid] || { zoom: "", root: null, sheets: {} }
        let sheets = Object.assign({}, entry.sheets || {})
        sheets[id] = {
            kind: kind,
            restore: AppRegistry.surfaceSpec(kind).restore,
            titleCache: title,
            params: params || {}
        }
        entry = Object.assign({}, entry, { sheets: sheets })
        l[cid] = entry
        layouts = l
    }

    // 描述符补齐字段：实例 restore 缺失/非法时落 kind 默认（未登记 kind 的
    // 兜底 manual 来自 AppRegistry.surfaceSpec——不认识的内容物不做 auto 决定）
    function normalizeDescriptor(d, id) {
        let kind = d.kind || String(id).split(":")[0]
        let legal = ["auto", "manual", "never"]
        let base = kindSpecs[kind] ? kindSpecs[kind].base : String(id).split(":")[0]
        return {
            kind: kind,
            restore: legal.indexOf(d.restore) >= 0 ? d.restore : AppRegistry.surfaceSpec(kind).restore,
            titleCache: d.titleCache || qsTr("%1 · %2").arg(base, String(id).slice(-8)),
            params: d.params || {}
        }
    }

    // 树里有而描述符缺（旧版文件/手改）：kind 从 id 前缀推，策略取 kind 默认
    function synthesizeDescriptor(id, fallbackTitle) {
        let kind = String(id).split(":")[0]
        let base = kindSpecs[kind] ? kindSpecs[kind].base : String(id).split(":")[0]
        return {
            kind: kind,
            restore: AppRegistry.surfaceSpec(kind).restore,
            titleCache: fallbackTitle || qsTr("%1 · %2").arg(base, String(id).slice(-8)),
            params: {}
        }
    }

    // 装载登记（磁盘路径）：描述符 → handle（titleCache 作初值，body 就绪后
    // 按上报协议覆盖）；manual 恢复挂门（RestoreGateSheet 承载，liftGate
    // 解除），auto 不挂门、body 直接真装载
    function registerSheets(cid) {
        let entry = layouts[cid]
        let gates = {}
        walkTree(layout, function(node) {
            node.sheets.forEach(function(id) {
                let d = (entry && entry.sheets && entry.sheets[id])
                    || synthesizeDescriptor(id, "")
                let spec = AppRegistry.surfaceSpec(d.kind)
                let gl = kindSpecs[d.kind] ? kindSpecs[d.kind].glyph : "file"
                ensureSheet(id, d.kind, d.titleCache, gl, cid)
                if (d.restore === "manual" && spec.hosting !== "qml")
                    gates[id] = true
            })
        })
        restoredGates = Object.assign({}, restoredGates, gates)
    }

    // ---- 恢复门控（manual 策略的占位与解除）----
    function isGated(id) {
        return restoredGates[id] === true
    }

    function liftGate(id) {
        if (restoredGates[id] !== true)
            return
        let g = Object.assign({}, restoredGates)
        delete g[id]
        restoredGates = g
    }

    // 恢复占位上的「关闭」：定位 sheet 所在组后走产品路径 closeTab（含立即持久化）
    function closeSheetById(id) {
        let found = null
        walkTree(layout, function(node) {
            let idx = node.sheets.indexOf(id)
            if (idx >= 0)
                found = { nid: node.nid, idx: idx }
        })
        if (found)
            closeTab(found.nid, found.idx)
    }

    // 宿主侧的标题写入点：句柄（运行时权威，读侧即刻看到）+ 描述符 titleCache
    // （恢复初值）。persistContainer 只把 handle 现值写进落盘投影、不回写内存里的
    // 描述符表，所以内存这一份要在这里自己跟上，两处不再各说各话。
    // 卫生（控制字符/截断）仍在 SheetHandle 写入口，这里取它处理后的现值
    function setSheetTitle(id, title) {
        let h = sheetHandles[id]
        if (h)
            h.title = title
        let clean = h ? h.title : String(title)
        let cid = String(sheetContainer[id] || "")
        let entry = cid !== "" ? layouts[cid] : null
        if (!entry || !entry.sheets || !entry.sheets[id] || entry.sheets[id].titleCache === clean)
            return
        let sheets = Object.assign({}, entry.sheets)
        sheets[id] = Object.assign({}, entry.sheets[id], { titleCache: clean })
        layouts = Object.assign({}, layouts, {[cid]: Object.assign({}, entry, { sheets: sheets })})
    }

    // body → 描述符的状态回写（浅合并）：web 的导航地址等。params 形状归各
    // kind 自释义；落盘跟随常规写点（标题上报/切容器/退出 flush）
    function updateSheetParams(id, patch) {
        let cid = sheetContainer[id]
        let entry = cid !== undefined && cid !== "" ? layouts[cid] : null
        if (!entry || !entry.sheets || !entry.sheets[id])
            return
        let d = entry.sheets[id]
        let sheets = Object.assign({}, entry.sheets)
        sheets[id] = Object.assign({}, d, { params: Object.assign({}, d.params || {}, patch) })
        layouts = Object.assign({}, layouts, {[cid]: Object.assign({}, entry, { sheets: sheets })})
    }

    // ---- 实时持久化（docs/canvas-persistence.md）----
    // 写点矩阵：结构/激活/缩放/标题上报等变更汇入 schedulePersist（250ms 尾沿
    // 合并，高频信号不至于每帧写盘）；用户明确意图的离散操作（关闭、实例化、
    // 拖拽落子、切容器）与退出路径走 flushPersist 立即写——崩溃也不能让已关
    // 页签复活。文件 KB 级，同步写不构成卡顿
    // 落盘合并器：QtObject 不能直接挂子对象，Timer 以属性承载
    property Timer persistTimer: Timer {
        interval: 250
        onTriggered: ShellStore.persistContainer(ShellStore.activeContainerId)
    }

    function schedulePersist() {
        if (activeContainerId !== "")
            persistTimer.restart()
    }

    // 退出/关闭前的同步落盘：活动容器立即写（红绿灯走 Main.qml onClosing，
    // Cmd+Q 与程序性退出走 main.cpp 的 aboutToQuit 直调）；被搁置画布在切走
    // 时已落盘，这里只需活动画布
    function flushPersist() {
        persistTimer.stop()
        persistContainer(activeContainerId)
    }

    // 持久化投影：滤 never 策略 + 空组折叠/退化 split 替身（与运行时折叠同
    // 语义，作用在投影上、不动活树）；描述符按树可达收集（关闭/删除的 GC
    // 同步发生），titleCache 从活 handle 刷新。落盘经 Workspaces（QSaveFile 原子写）
    function persistContainer(cid) {
        if (transitioning)
            return
        if (cid === undefined || cid === "")
            return
        let entry = layouts[cid]
        // 从未装载且非活动的容器没有内存态可投影——此时落盘会把磁盘上真实的
        // 布局抹成空画布（如归档一个本轮从未打开的容器），必须拒绝
        if (cid !== activeContainerId && !entry)
            return
        let rootTree = (cid === activeContainerId) ? layout : (entry.root || null)
        // 空画布也要写：root null 的 v1 是合法态——全关后重启不得复活旧布局
        let projected = rootTree ? projectTree(rootTree) : null
        let active = {}
        let sheets = {}
        walkTree(projected, function(node) {
            if (node.sheets.length === 0)
                return
            if (activeMap[node.nid] !== undefined)
                active[node.nid] = Math.min(activeMap[node.nid], node.sheets.length - 1)
            node.sheets.forEach(function(id) {
                let d = (entry && entry.sheets && entry.sheets[id]) || synthesizeDescriptor(id, "")
                if (sheetHandles[id])
                    d = Object.assign({}, d, { titleCache: sheetHandles[id].title })
                sheets[id] = d
            })
        })
        let zoom = (cid === activeContainerId) ? zoomedNid : (entry ? entry.zoom : "")
        if (zoom !== "" && (!projected || !nodeByNidIn(projected, zoom)))
            zoom = ""
        Workspaces.saveContainerLayout(cid, {
            v: 1, root: projected, active: active, zoom: zoom, sheets: sheets
        })
    }

    // 持久化投影树：滤 never 策略 sheet；空组折叠、单孩退化 split 替身
    function projectTree(node) {
        if (node.type === "tabs") {
            let sheets = []
            node.sheets.forEach(function(id) {
                let d = descriptorFor(id)
                if (!d || d.restore !== "never")
                    sheets.push(id)
            })
            return sheets.length > 0 ? { type: "tabs", nid: node.nid, sheets: sheets } : null
        }
        let children = []
        let sizes = []
        for (let i = 0; i < node.children.length; i++) {
            let c = projectTree(node.children[i])
            if (c) {
                children.push(c)
                if (node.sizes && i < node.sizes.length)
                    sizes.push(node.sizes[i])
            }
        }
        if (children.length === 0)
            return null
        if (children.length === 1)
            return children[0]
        return { type: "split", nid: node.nid, axis: node.axis, sizes: sizes, children: children }
    }

    // ---- 布局装载/保存 ----
    // 内存快照：切容器时把活树收进 layouts（搁置画布回场保 body 不重生，与
    // 磁盘投影互不相干——快照是未投影的活树）
    function saveLayout(cid) {
        let l = Object.assign({}, layouts)
        let prev = l[cid] || {}
        l[cid] = { zoom: zoomedNid, root: layout, sheets: prev.sheets || {} }
        layouts = l
    }

    function loadLayout(cid) {
        // 1) 本轮内存快照：搁置画布回场（body 与句柄常驻不重生，恢复门状态
        // 原样保留，已解除的不再挂）
        let entry = layouts[cid]
        if (entry) {
            layout = entry.root ? cloneTree(entry.root) : null
            zoomedNid = (entry.zoom && nodeByNid(entry.zoom)) ? entry.zoom : ""
            syncActiveNodeNid()
            return
        }
        // 2) 磁盘 v1：投影树 + 描述符（restore 策略在这里裁决形态）
        let payload = Workspaces.loadContainerLayout(cid)
        if (payload && payload.v === 1) {
            adoptLayout(cid, payload)
            return
        }
        // 3) 旧版扁平 panels（Zu/）：单组重建 + 合成描述符，首次保存即升级 v1
        let ci = containerIndexOf(cid)
        let c = ci >= 0 ? containersModel.get(ci) : null
        let panels = c && c.panelsJson ? JSON.parse(c.panelsJson) : []
        if (panels.length > 0) {
            let sheets = {}
            panels.forEach(function(id) {
                sheets[id] = synthesizeDescriptor(id, "")
            })
            layout = { type: "tabs", nid: newNid(), sheets: panels, active: 0 }
            let active = {}
            active[layout.nid] = Math.min(c.layoutActive || 0, panels.length - 1)
            activeMap = Object.assign({}, activeMap, active)
            zoomedNid = ""
            activeNodeNid = layout.nid
            let l = Object.assign({}, layouts)
            l[cid] = { zoom: zoomedNid, root: layout, sheets: sheets }
            layouts = l
            registerSheets(cid)
            return
        }
        // 4) 无持久布局：空画布（空态提供实例化入口）
        layout = null
        zoomedNid = ""
        activeNodeNid = ""
    }

    // 磁盘 v1 采用：nid 重铸（不同容器的落盘 nid 可能撞号，重铸顺带消除），
    // active/zoom 按旧→新映射跟着走；描述符缺的 sheet 当场合成兜底；
    // 手改/外部工具写出的畸形节点按空节点处理（返回 null），装载不崩
    function adoptLayout(cid, payload) {
        let nidMap = {}
        let sheets = {}
        // QVariantMap→JS 转换里嵌套的 QVariantList 不是真 Array（Array.isArray
        // 为 false），但支持 length 与下标——按鸭子类型复制成真数组；字符串
        // 也有 length，排除掉（手改文件把数组写成串时不拆成单字符伪 sheet）
        function asArray(v) {
            if (!v || typeof v === "string" || v.length === undefined)
                return []
            let out = []
            for (let i = 0; i < v.length; i++)
                out.push(v[i])
            return out
        }
        function adopt(node) {
            if (!node || typeof node !== "object")
                return null
            if (node.type === "tabs") {
                let fresh = { type: "tabs", nid: newNid(), sheets: asArray(node.sheets) }
                nidMap[node.nid] = fresh.nid
                fresh.sheets.forEach(function(id) {
                    let d = payload.sheets ? payload.sheets[id] : null
                    sheets[id] = d ? normalizeDescriptor(d, id) : synthesizeDescriptor(id, "")
                })
                return fresh
            }
            if (node.type !== "split")
                return null
            let children = []
            let sizes = []
            let src = asArray(node.sizes)
            let kids = asArray(node.children)
            for (let i = 0; i < kids.length; i++) {
                let c = adopt(kids[i])
                if (c) {
                    children.push(c)
                    if (i < src.length)
                        sizes.push(src[i])
                }
            }
            if (children.length === 0)
                return null
            if (children.length === 1)
                return children[0]
            return { type: "split", nid: newNid(), axis: node.axis, sizes: sizes, children: children }
        }
        let rootTree = adopt(payload.root)
        let active = {}
        let srcActive = payload.active || {}
        for (let oldNid in srcActive) {
            if (nidMap[oldNid] !== undefined)
                active[nidMap[oldNid]] = srcActive[oldNid]
        }
        let zoom = (payload.zoom && nidMap[payload.zoom] !== undefined) ? nidMap[payload.zoom] : ""
        layout = rootTree
        zoomedNid = zoom !== "" && nodeByNid(zoom) ? zoom : ""
        activeMap = Object.assign({}, activeMap, active)
        let l = Object.assign({}, layouts)
        l[cid] = { zoom: zoomedNid, root: layout, sheets: sheets }
        layouts = l
        activeNodeNid = ""
        syncActiveNodeNid()
        registerSheets(cid)
    }

    // 活动节点兜底：根的第一个 tabs 节点
    function syncActiveNodeNid() {
        if (activeNodeNid && nodeByNid(activeNodeNid))
            return
        let first = null
        walkTree(layout, function(n) {
            if (!first)
                first = n.nid
        })
        activeNodeNid = first || ""
    }

    function markParked(cid) {
        if (cid === "")
            return
        let arr = parkedOrder.filter(function(x) { return x !== cid })
        arr.push(cid)
        parkedOrder = arr
    }

    function openContainer(cid) {
        if (cid === undefined)
            return
        if (cid === activeContainerId)
            return
        if (activeContainerId !== "") {
            saveLayout(activeContainerId)        // 内存快照（回场保 body）
            persistContainer(activeContainerId)  // 磁盘投影（切走立即落盘）
            markParked(activeContainerId)
        }
        transitioning = true
        loadLayout(cid)
        activeContainerId = cid
        let i = containerIndexOf(cid)
        if (i >= 0) {
            containersModel.setProperty(i, "updatedAt", Date.now())
            // 开合写穿：registry 的 updatedAt 与 activeContainerId 一次写出
            Workspaces.touchContainer(cid)
        }
        transitioning = false
        updateCounts()
    }

    // ---- 归档容器 ----
    // 先对容器内常驻 sheet 走终止 drain（优雅退出，busy 时询问用户），全部 settled
    // 后再 finalizeArchive 置位摘内存。body 常驻无逐出，归档是这些 sheet 的唯一
    // 非显式关闭终点，drain 按各自 kind 的契约裁决。
    // confirmed=true：调用方已完成二次确认（容器行归档按钮的原地「确认」态），
    // drain 裁决相自动继续、不再弹模态（避免双重确认）；默认 false 保持
    // 直调（自检等）的既有语义。返回 drain.start 的结果：false = busy 忽略。
    function archiveContainer(cid, confirmed) {
        let c = containerOf(cid)
        let name = c.title || c.name || c.cwd
        let title = qsTr("归档“%1”？").arg(name)
        // drain busy（已有终止在跑）时忽略本次请求；空容器 drain 平凡，直接 finalize
        return drain.start(collectSheetsOf(cid), "archive", title, function() {
            finalizeArchive(cid)
        }, confirmed === true)
    }

    // registry 置位（C++ 写回），客户端摘列表行/搁置画布/内存布局；
    // layouts/<cid>.json 保留（归档可逆）。归档的是活动容器 → 切到下一个或空
    function finalizeArchive(cid) {
        let rec = Workspaces.archiveContainer(cid)
        if (!rec || rec.error)
            return
        // 先落盘再摘内存：归档可逆，取消归档要原样回来，不能丢尾沿变更
        persistContainer(cid)
        let i = containerIndexOf(cid)
        if (i >= 0) {
            // 移入归档数据（可恢复；侧栏当前不渲染该分组）：摘活动行前先收下行数据
            let c = containersModel.get(i)
            if (archivedIndexOf(cid) < 0)
                archivedModel.append({
                    id: cid, projectId: c.projectId, name: c.title, title: c.title,
                    cwd: c.cwd, updatedAt: Date.now(), sheetCount: c.sheetCount
                })
            containersModel.remove(i)
        }
        parkedOrder = parkedOrder.filter(function(x) { return x !== cid })
        let l = Object.assign({}, layouts)
        delete l[cid]
        layouts = l
        if (activeContainerId === cid) {
            activeContainerId = ""
            layout = null
            zoomedNid = ""
            let next = containersModel.count > 0 ? containersModel.get(0).id : ""
            if (next !== "")
                openContainer(next)
            else
                Workspaces.setActiveContainer("")
        }
        updateCounts()
        // 门条目清算：容器已归档，其 sheet 的门没有未来（syncOpenSheets 摘
        // body 时也会清门，这里先行显式摘掉）
        let gates = Object.assign({}, restoredGates)
        let changed = false
        for (let sid in gates) {
            if (sheetContainer[sid] === cid) {
                delete gates[sid]
                changed = true
            }
        }
        if (changed)
            restoredGates = gates
    }

    // ---- 项目软删除（侧栏项目头右键「移除项目…」）----
    // 语义：archive 该项目下全部容器（各自 kind 的终止契约回收运行时），
    // registry 归档 + projects.json 标记 deleted；membership 与布局文件保留，
    // 归档数据进 archivedModel 供未来设置页。确认框在 drain 之前——用户没确认
    // 不动任何资源；drain 已忙时忽略请求（一次只有一个终止在跑）。
    function projectContainerIds(pid) {
        let ids = []
        for (let i = 0; i < containersModel.count; i++) {
            let c = containersModel.get(i)
            if (c.projectId === pid)
                ids.push(c.id)
        }
        return ids
    }

    function removeProject(pid) {
        if (drain.phase !== "idle")
            return
        let pi = projectIndexOf(pid)
        if (pi < 0)
            return
        let p = projectsModel.get(pi)
        if (p.deleted === true)
            return
        let cids = projectContainerIds(pid)
        let ids = []
        cids.forEach(function(cid) {
            ids = ids.concat(collectSheetsOf(cid))
        })
        let seen = {}, uniq = []
        ids.forEach(function(id) {
            if (!seen[id]) {
                seen[id] = true
                uniq.push(id)
            }
        })
        pendingProjectRemoval = {
            id: pid, name: p.name, path: p.path,
            containerIds: cids, sheetIds: uniq
        }
    }

    function cancelProjectRemoval() {
        pendingProjectRemoval = null
    }

    function dismissProjectRemovalError() {
        projectRemovalError = ""
    }

    // 确认后才开始 drain：一次覆盖项目内全部常驻 sheet，reason 进各 sheet 的
    // 终止策略（session 问到在跑的 turn 时仍走批量确认框）
    function confirmProjectRemoval() {
        let req = pendingProjectRemoval
        pendingProjectRemoval = null
        if (!req)
            return
        let started = drain.start(req.sheetIds, "project-removal",
            qsTr("移除项目“%1”？").arg(req.name), function() {
                finalizeProjectRemoval(req)
            })
        if (!started)
            pendingProjectRemoval = req   // drain 忙：保留请求，让用户稍后重试
    }

    // 全部 settled 后：逐容器落盘（布局保留可回溯）→ 后端软删除 → 本地摘行/
    // 归档数据补行/恢复门清算/活动容器一次性切换。后端失败则 UI 原样并报错。
    function finalizeProjectRemoval(req) {
        req.containerIds.forEach(function(cid) {
            persistContainer(cid)
        })
        let rec = Workspaces.deleteProject(req.id)
        if (!rec || rec.error) {
            projectRemovalError = rec && rec.error
                ? String(rec.error) : qsTr("无法移除项目。")
            return
        }
        let wasActive = req.containerIds.indexOf(activeContainerId) >= 0
        let l = Object.assign({}, layouts)
        let gates = Object.assign({}, restoredGates)
        let gatesChanged = false
        req.containerIds.forEach(function(cid) {
            let ci = containerIndexOf(cid)
            if (ci >= 0) {
                let c = containersModel.get(ci)
                if (archivedIndexOf(cid) < 0)
                    archivedModel.append({
                        id: cid, projectId: c.projectId, name: c.title, title: c.title,
                        cwd: c.cwd, updatedAt: Date.now(), sheetCount: c.sheetCount
                    })
                containersModel.remove(ci)
            }
            delete l[cid]
            parkedOrder = parkedOrder.filter(function(x) { return x !== cid })
            // 门条目清算：容器已归档，其 sheet 的门没有未来（syncOpenSheets
            // 摘 body 时也会清门，这里先行显式摘掉）
            for (let sid in gates) {
                if (sheetContainer[sid] === cid) {
                    delete gates[sid]
                    gatesChanged = true
                }
            }
        })
        layouts = l
        if (gatesChanged)
            restoredGates = gates
        if (wasActive) {
            activeContainerId = ""
            layout = null
            zoomedNid = ""
            activeNodeNid = ""
            let next = containersModel.count > 0 ? containersModel.get(0).id : ""
            if (next !== "")
                openContainer(next)
            else
                Workspaces.setActiveContainer("")
        }
        let pi = projectIndexOf(req.id)
        if (pi >= 0) {
            projectsModel.setProperty(pi, "deleted", true)
            projectsModel.setProperty(pi, "deletedAt", Date.now())
            projectsModel.setProperty(pi, "count", 0)
        }
        updateCounts()
    }

    // ---- 退出 drain ----
    // 关窗前对全部常驻 sheet（活动 + 全部搁置）走 quit 终止（短宽限，busy 时询问），
    // settled 后调 cb（落盘 + 放行关窗）。drain busy 时直接 cb（不阻塞退出）
    function prepareQuit(cb) {
        let ids = []
        if (activeContainerId !== "")
            ids = ids.concat(collectSheetsOf(activeContainerId))
        parkedOrder.forEach(function(pc) { ids = ids.concat(collectSheetsOf(pc)) })
        let seen = {}, uniq = []
        ids.forEach(function(id) {
            if (!seen[id]) { seen[id] = true; uniq.push(id) }
        })
        if (!drain.start(uniq, "quit", qsTr("退出 Steer？"), cb))
            cb()
    }

    // ---- 计数与标题派生 ----
    function updateCounts() {
        for (let i = 0; i < containersModel.count; i++) {
            let c = containersModel.get(i)
            let tree = (c.id === activeContainerId) ? layout : ((layouts[c.id] || {}).root || null)
            let n = 0, t = ""
            walkTree(tree, function(node) {
                node.sheets.forEach(function(s) {
                    n++
                    if (!t)
                        t = handleFor(s).title
                })
            })
            containersModel.setProperty(i, "sheetCount", n)
            containersModel.setProperty(i, "title", t || c.name)
        }
        for (let j = 0; j < projectsModel.count; j++) {
            let p = projectsModel.get(j)
            // 已软删除的项目不参与展示计数（Sidebar 也不渲染它）
            if (p.deleted === true) {
                projectsModel.setProperty(j, "count", 0)
                continue
            }
            let pc = 0
            for (let k = 0; k < containersModel.count; k++) {
                if (containersModel.get(k).projectId === p.id)
                    pc++
            }
            projectsModel.setProperty(j, "count", pc)
        }
        dataVersion++
        syncOpenSheets()
        schedulePersist()
        updateStatusCounts()
    }

    property int dataVersion: 0

    // ---- 容器行活态（busy/waiting/unread/failed/lastActiveAt 的聚合）----
    // 写侧是各 sheet 的 body（SheetHandle 状态通道）；这里只读 handle、按容器汇总。
    // 聚合只影响读侧：不 schedulePersist（状态不是布局的一部分），用 statusVersion
    // 驱动侧栏行重建，避免借 dataVersion 触发画布几何重算。
    // 两个版本号刻意分开：计数（spinner/未读/红点）变化即时刷；lastActiveAt 是
    // 每秒都在动的活态时间，若也即时重建侧栏会每秒重置一遍列表——它只写行数据，
    // 另用 activityVersion 以 ≥30s 的低频驱动「最近」分组的排序刷新。
    property int statusVersion: 0
    property int activityVersion: 0
    property real activityVersionAt: 0
    // lastActiveAt 前进时按容器节流写 registry 的 updatedAt（低频心跳；不复用
    // touchContainer——它会顺手改 activeContainerId）
    property var activityTouchAt: ({})     // cid → 上次写盘时刻
    property var activityTouchStamp: ({})  // cid → 上次写盘覆盖的 lastActiveAt

    function maybeTouchActivity(cid, lastActiveAt) {
        if (cid === "" || lastActiveAt <= 0)
            return
        if (lastActiveAt <= (activityTouchStamp[cid] || 0))
            return
        const now = Date.now()
        if (now - (activityTouchAt[cid] || 0) < 10000)
            return
        activityTouchAt = Object.assign({}, activityTouchAt, {[cid]: now})
        activityTouchStamp = Object.assign({}, activityTouchStamp, {[cid]: lastActiveAt})
        Workspaces.touchActivity(cid)
    }

    function updateStatusCounts() {
        let countsDirty = false
        let activityChanged = false
        for (let i = 0; i < containersModel.count; i++) {
            const c = containersModel.get(i)
            const tree = (c.id === activeContainerId) ? layout : ((layouts[c.id] || {}).root || null)
            let running = 0, waiting = 0, unread = 0, error = 0
            // lastActiveAt 只增不减：行保留最近活动供 recent 排序（真正的活动
            // 会以更大的时间戳重新覆盖）
            let last = c.lastActiveAt || 0
            walkTree(tree, function(node) {
                node.sheets.forEach(function(sid) {
                    const h = handleFor(sid)
                    // 展示态优先级（issue_14，与 contracts foldSessionState 同款）：
                    // error > waiting > running——一个 sheet 只进一个桶，阻塞待答
                    // 不算「在跑」；unread 是独立的事件沿，不参与互斥
                    if (h.failed)
                        error++
                    else if (h.waiting)
                        waiting++
                    else if (h.busy)
                        running++
                    if (h.unread)
                        unread++
                    if (h.lastActiveAt > last)
                        last = h.lastActiveAt
                })
            })
            if (c.runningCount !== running) {
                containersModel.setProperty(i, "runningCount", running)
                countsDirty = true
            }
            if ((c.waitingCount || 0) !== waiting) {
                containersModel.setProperty(i, "waitingCount", waiting)
                countsDirty = true
            }
            if (c.unreadCount !== unread) {
                containersModel.setProperty(i, "unreadCount", unread)
                countsDirty = true
            }
            if (c.errorCount !== error) {
                containersModel.setProperty(i, "errorCount", error)
                countsDirty = true
            }
            if (c.lastActiveAt !== last) {
                containersModel.setProperty(i, "lastActiveAt", last)
                activityChanged = true
            }
            maybeTouchActivity(c.id, last)
        }
        if (countsDirty)
            statusVersion++
        if (activityChanged) {
            const now = Date.now()
            // 首次活动立即刷一次；之后 ≤30s 一次，只在「最近」分组里有意义
            if (now - activityVersionAt >= 30000) {
                activityVersionAt = now
                activityVersion++
            }
        }
        reconcileHostToasts()
        updateAttentionBadge()
    }

    // ---- 宿主级 toast（issues-1207 issue_7）----
    // 状态单源在这里：窗口级常驻层（HostToastLayer，挂 Main.qml）只负责画。
    // 条目是 ListModel 行（Repeater 原生增量增删/改行，不因别条变更重建全部
    // delegate——其余卡片不重放入场动画、autoDismiss 计时不被 churn 重置）；
    // 动作回调不属可序列化角色，存 key → 函数表 hostToastActions。
    // 角色（调用方可覆盖行为参数，视觉/动效令牌归宿主）：
    //   key / seq（每次展示/替换递增；卡片据此重装计时，非 QML 属性名冲突）/
    //   message / actionLabel / severity（"warn"|"info"|""）/
    //   durationMs（默认 4000；非有限值回落 4000；<=0 不自动消失）/
    //   sticky / dismissible
    property ListModel hostToasts: ListModel {}
    property var hostToastActions: ({})
    property int hostToastSeq: 0
    // attention toast 同时最多 3 条（逐条堆叠；超出撤最旧，容器行/页签的 waiting
    // 外显不受影响；被撤会话的注意力登记未删，下一轮 cleared→attention 才是新轮次）
    readonly property int maxAttentionToasts: 3

    function hostToastIndex(key) {
        const k = String(key)
        for (let i = 0; i < hostToasts.count; i++) {
            if (String(hostToasts.get(i).key) === k)
                return i
        }
        return -1
    }

    // 展示或替换一条宿主 toast（同 key 原地更新行）；返回 key
    function showHostToast(options) {
        const opts = options || {}
        const seq = hostToastSeq + 1
        hostToastSeq = seq
        const key = opts.key !== undefined && String(opts.key) !== ""
            ? String(opts.key) : "toast:" + seq
        const rawDuration = opts.durationMs === undefined ? 4000 : Number(opts.durationMs)
        const row = {
            key: key,
            seq: seq,
            message: String(opts.message || ""),
            actionLabel: opts.actionLabel ? String(opts.actionLabel) : "",
            severity: opts.severity === "warn" || opts.severity === "info" ? opts.severity : "",
            sticky: opts.sticky === true,
            dismissible: opts.dismissible !== false,
            durationMs: Number.isFinite(rawDuration) ? rawDuration : 4000
        }
        const at = hostToastIndex(key)
        if (at >= 0) {
            // 原地更新（ListModel 行 dataChanged → 对应 delegate 复用，seq 最后
            // 写让计时在载荷落定后重置一次）
            const roles = ["key", "message", "actionLabel", "severity", "sticky",
                           "dismissible", "durationMs", "seq"]
            for (let i = 0; i < roles.length; i++)
                hostToasts.setProperty(at, roles[i], row[roles[i]])
        } else {
            hostToasts.append(row)
        }
        if (typeof opts.action === "function")
            hostToastActions = Object.assign({}, hostToastActions, {[key]: opts.action})
        else if (hostToastActions[key] !== undefined) {
            const next = Object.assign({}, hostToastActions)
            delete next[key]
            hostToastActions = next
        }
        return key
    }

    function dismissHostToast(key) {
        const k = String(key)
        const at = hostToastIndex(k)
        if (at < 0)
            return
        hostToasts.remove(at)
        if (hostToastActions[k] !== undefined) {
            const next = Object.assign({}, hostToastActions)
            delete next[k]
            hostToastActions = next
        }
    }

    // 点击主操作：先撤再执行（回调里可能再弹一条，如撤销被拒后的提示）
    function activateHostToast(key) {
        const k = String(key)
        if (hostToastIndex(k) < 0)
            return
        const action = hostToastActions[k]
        dismissHostToast(k)
        if (typeof action === "function")
            action()
    }

    // ---- 频道来源登记（issues-1208 issue_7，宿主事件/事实面）----
    // sidecar 事件只带频道地址（address）：WebAppSheet 建频道时把 sheetId 派生的
    // 地址登记进来，宿主据此解析回 sheetId。token = WebAppSheet 根对象身份（同
    // sheetId 新旧实例交替销毁时不会误删新登记）。
    property var channelSourceMap: ({})
    function registerChannelSource(address, sheetId, token) {
        const a = String(address)
        const sid = String(sheetId)
        if (a === "" || sid === "")
            return
        channelSourceMap = Object.assign({}, channelSourceMap, {
            [a]: { sheetId: sid, token: token }
        })
    }
    function unregisterChannelSource(address, token) {
        const a = String(address)
        const cur = channelSourceMap[a]
        if (cur === undefined || cur.token !== token)
            return
        const next = Object.assign({}, channelSourceMap)
        delete next[a]
        channelSourceMap = next
        // 频道关了：同时清掉该地址可能残存的 channel: 条目（与 §8 同步；入口已不再
        // 为解析不到 sheet 的 address 建条目，这里是双保险）
        AttentionRegistry.dropAddress(a)
    }
    // 事件来源 → sheetId：进程内子应用由宿主 facade 填 sheetId；sidecar 事件按
    // 频道地址查登记表。查不到返回 ""
    function sheetIdForEvent(ev) {
        if (ev.sheetId !== undefined && String(ev.sheetId) !== "")
            return String(ev.sheetId)
        const addr = ev.address !== undefined ? String(ev.address) : ""
        if (addr === "")
            return ""
        const e = channelSourceMap[addr]
        return e !== undefined ? e.sheetId : ""
    }

    // ---- 阻塞待答注意力（issues-1207 issue_7；issues-1208 issue_7 迁到事件+登记）----
    // 事实来源：steer.attention / steer.attentionCleared 事件（框架级可对账边沿，
    // Pi 的 waiting 电平边沿）——宿主把来源解析为 sheetId 后写入 AttentionRegistry
    // （宿主唯一的注意力投影）；toast 只是它的呈现策略之一：该 sheet 非「可见 +
    // 活跃」时弹（聚焦页不弹），解除/失败/关闭撤下。不再读 handle.waiting 电平
    // （电平仍供容器行/页签/终止询问）。手动关闭只关本次展示（登记未删、电平不变
    // 时来源不会再发 attention），cleared 后再 attention 才是新的一轮。
    // 解析不到 sheet 的 attention 不入登记（无呈现对象、也无法与 cleared 配对；
    // 频道注销后的晚到事件因此不会残留条目）。
    function onFrameworkEvent(ev) {
        if (ev.name === "steer.attention") {
            const sid = sheetIdForEvent(ev)
            if (sid === "")
                return
            AttentionRegistry.raise(String(ev.appId), sid,
                                    ev.address !== undefined ? String(ev.address) : "")
        } else if (ev.name === "steer.attentionCleared") {
            AttentionRegistry.clear(sheetIdForEvent(ev),
                                    ev.address !== undefined ? String(ev.address) : "")
        }
        // 系统通知策略消费同一事件（issues-1208 issue_6）：HostNotifier 是 lazy
        // 单例，经此处转发顺带保证它已实例化（其 Connections 随之生效）
        HostNotifier.onFrameworkEvent(ev)
    }

    property Connections eventBusConn: Connections {
        target: EventBus
        function onPublished(ev) { ShellStore.onFrameworkEvent(ev) }
    }

    function onAttentionRaised(entry) {
        const sid = String(entry.sheetId || "")
        if (sid === "")
            return
        // 后台 + 系统通知落地可用（macOS）：交 HostNotifier 发系统通知，不弹 toast
        //（同一事实不双弹，issues-1208 issue_6）；其余（前台 / 非 macOS）按现状弹 toast
        if (!windowActive && SystemNotifier.supported)
            return
        if (!sheetAttentionVisibleActive(sid)) {
            showWaitingAttention(sid)
            // 本轮已弹过 toast：窗口活跃态来回切换不再由 HostNotifier 补弹（手动关闭不重弹）
            HostNotifier.markToastShown(sid)
        }
    }
    function onAttentionCleared(entry) {
        const sid = String(entry.sheetId || "")
        if (sid !== "")
            dismissWaitingAttention(sid)
    }

    property Connections attentionConn: Connections {
        target: AttentionRegistry
        function onRaised(entry) { ShellStore.onAttentionRaised(entry) }
        function onCleared(entry) { ShellStore.onAttentionCleared(entry) }
        function onChanged() { ShellStore.updateAttentionBadge() }
    }

    // sheet 是否在活动画布上处于显示位置（活动容器 + 非空画布 + 缩放组 + 所在
    // tabs 组的活页签）：与 SheetHost 投影 place===0 同口径
    function sheetShownInActiveCanvas(sheetId) {
        if ((sheetContainer[sheetId] || "") !== activeContainerId)
            return false
        const viewRoot = zoomedNid !== "" ? (nodeByNid(zoomedNid) || layout) : layout
        if (!viewRoot)
            return false
        let shown = false
        function walk(node) {
            if (!node || shown)
                return
            if (node.type === "tabs") {
                const idx = node.sheets.indexOf(sheetId)
                if (idx >= 0 && idx === activeFor(node.nid))
                    shown = true
                return
            }
            for (let i = 0; i < node.children.length; i++)
                walk(node.children[i])
        }
        walk(viewRoot)
        return shown
    }

    // 「可见 + 活跃」：sheet 在活动画布可见且主窗口活跃（与 WebAppSheet
    // visibleActive 同口径）
    function sheetAttentionVisibleActive(sheetId) {
        return windowActive && sheetShownInActiveCanvas(sheetId)
    }

    // ---- dock 未读 badge（issues-1207 issue_2，docs/subapp-framework.md §5.10）----
    // 纯派生投影（不新增状态）：AttentionRegistry 中「当前对用户不可见」的注意力
    // 条目数——即 !sheetAttentionVisibleActive（窗口活跃 && 来源页在活动画布可见）。
    // 于是：应用后台全部计入；前台且来源页可见不计入；前台但来源页在别的页签/
    // 容器仍计入。0 清除；>99 由平台层显示「99+」（DockBadge.setCount）。清除沿用
    // AttentionRegistry（attentionCleared / 来源关闭 / 对账 dropSheet），不另立已读状态。
    function attentionBadgeCount() {
        const list = AttentionRegistry.entriesList()
        let n = 0
        for (let i = 0; i < list.length; i++) {
            const e = list[i]
            const sid = String(e.sheetId || "")
            if (sid === "")
                continue
            if (!sheetAttentionVisibleActive(sid))
                n++
        }
        return n
    }

    function updateAttentionBadge() {
        DockBadge.setCount(attentionBadgeCount())
    }

    // attention toast 上限：新会话 toast 到来前若已满 3 条，先撤最旧的一条
    //（逐条不聚合；仅当新 key 尚未在场时修剪，同 key 替换不误删别的）
    function trimAttentionToastsForNew(key) {
        if (hostToastIndex(key) >= 0)
            return
        const attentionKeys = []
        for (let i = 0; i < hostToasts.count; i++) {
            const k = String(hostToasts.get(i).key)
            if (k.startsWith("attention:"))
                attentionKeys.push(k)
        }
        while (attentionKeys.length >= maxAttentionToasts)
            dismissHostToast(attentionKeys.shift())
    }

    function showWaitingAttention(sheetId) {
        const h = sheetHandles[sheetId]
        if (h === undefined || h.failed)
            return
        const title = h.title !== "" ? h.title : sheetId
        const key = "attention:" + sheetId
        trimAttentionToastsForNew(key)
        showHostToast({
            key: key,
            message: qsTr("会话「%1」待你回答").arg(title),
            actionLabel: qsTr("去回答"),
            severity: "warn",
            sticky: true,
            dismissible: true,
            action: function() { focusAttentionSheet(sheetId) }
        })
    }

    function dismissWaitingAttention(sheetId) {
        dismissHostToast("attention:" + String(sheetId))
    }

    // 注意力 toast 点击落点：聚焦 sheet 本身，再请求跳到首张待答卡（页面不在
    // 时经 pendingNotices 补投）
    function focusAttentionSheet(sheetId) {
        const hit = focusSheet(sheetId)
        if (hit !== "")
            requestAskJump(hit)
    }

    // 兜底对账（updateStatusCounts 每次跑）：注意力登记的来源没了就删——sheet 句柄
    // 已销毁或 failed（WebAppSheet 可能没来得及收 cleared：后端崩、transport 失败、
    // 页关）；无 sheet 可解析的 channel: 条目在地址登记已注销时删（频道关了，不会
    // 再有 cleared）。
    function reconcileHostToasts() {
        const entries = AttentionRegistry.entriesList()
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i]
            if (e.sheetId !== "") {
                const h = sheetHandles[e.sheetId]
                if (h === undefined || h.failed) {
                    AttentionRegistry.dropSheet(e.sheetId)
                    dismissWaitingAttention(e.sheetId)
                }
            } else if (e.address !== "" && channelSourceMap[e.address] === undefined) {
                AttentionRegistry.dropAddress(e.address)
            }
        }
        // 系统通知对账（issues-1208 issue_6）：句柄消失 / failed 的 sheet 撤下其
        // work:/terminal: 通知（attention 已由上循环 dropSheet → cleared 撤过）
        HostNotifier.reconcile()
    }

    // ---- 跨 sheet 跳转通知（issue_14 余下的 ask 跳转面）----

    // 待投通知表：sheetId → [{ name, data }]。宿主 → 页面的通知经 handle 的
    // noticeRequested 发出，但只有活页面收得到（WebAppSheet 转给 sheet 桥，页面
    // 隐藏即卸载）：目标页没附着时先入表，WebAppSheet 在页面附着 / 频道 opened
    // 时调 flushNotices 补投；sheet 真关闭时随句柄消亡（syncOpenSheets）
    property var pendingNotices: ({})

    // 聚焦待答 sheet 后请求跳到首张待答 ask 卡（注意力 toast 点击 / 旧
    // focusSessionSheet 调）：页面活着立即投，否则入表等补投
    function requestAskJump(sheetId) {
        queueNotice(sheetId, "steer.jumpToPending", {})
    }

    // 入表并尝试投出（页面活着即投即清）
    function queueNotice(sheetId, name, data) {
        const queued = pendingNotices[sheetId] || []
        pendingNotices = Object.assign({}, pendingNotices,
            {[sheetId]: queued.concat([{ name: name, data: data }])})
        flushNotices(sheetId)
    }

    // 把该 sheet 的待投通知按序全部投出；页面没附着则原样留着，等下一次
    function flushNotices(sheetId) {
        const queued = pendingNotices[sheetId]
        if (queued === undefined)
            return
        const h = handleFor(sheetId)
        if (!h.pageAttached)
            return
        const next = Object.assign({}, pendingNotices)
        delete next[sheetId]
        pendingNotices = next
        for (let i = 0; i < queued.length; i++)
            h.noticeRequested(queued[i].name, queued[i].data)
    }

    // 聚焦一个已存在的 sheet 页签：开其所属容器 + 活页签 + 退出占屏缩放；
    // 查不到归属就返回 ""，不猜不新建
    function focusSheet(sheetId) {
        if (!sheetHandles[sheetId])
            return ""
        const ownCid = String(sheetContainer[sheetId] || "")
        if (ownCid !== "" && ownCid !== activeContainerId)
            openContainer(ownCid)
        let nid = ""
        let idx = -1
        walkTree(layout, function(node) {
            const at = node.sheets.indexOf(sheetId)
            if (at >= 0 && nid === "") {
                nid = node.nid
                idx = at
            }
        })
        if (nid === "")
            return ""
        // 被别的组缩放占屏时先退缩放，否则目标页签活而不可见
        if (zoomedNid !== "" && zoomedNid !== nid)
            zoomedNid = ""
        setActive(nid, idx)
        updateCounts()
        flushPersist()   // 聚焦是明确意图：照 openSubsessionSheet 的落盘纪律
        return sheetId
    }

    // 聚焦一个待答会话的页签（旧入口，保留给自检与既有调用）：落定后请求跳到
    // 首张待答 ask 卡（页面不在时经 pendingNotices 补投）
    function focusSessionSheet(sessionId) {
        const id = "session:" + String(sessionId)
        const hit = focusSheet(id)
        if (hit !== "")
            requestAskJump(id)
        return hit
    }

    // 常驻 body 集合 = 活动画布 + 全部被搁置画布的 sheet；增量同步保 body。
    // 活动容器读活树、搁置容器读快照；切容器中途的中间态由 transitioning
    // 挂起 syncOpenSheets/persistContainer 免疫（见 openContainer）
    function collectSheetsOf(cid) {
        let tree = cid === activeContainerId ? layout : ((layouts[cid] || {}).root || null)
        let ids = []
        walkTree(tree, function(node) {
            node.sheets.forEach(function(s) { ids.push(s) })
        })
        return ids
    }

    function syncOpenSheets() {
        if (transitioning)
            return
        const before = openSheetsModel.count
        let want = []
        if (activeContainerId !== "")
            want = want.concat(collectSheetsOf(activeContainerId))
        parkedOrder.forEach(function(pc) {
            want = want.concat(collectSheetsOf(pc))
        })
        let seen = {}, uniq = []
        want.forEach(function(id) {
            if (!seen[id]) {
                seen[id] = true
                uniq.push(id)
            }
        })
        let i = 0
        while (i < openSheetsModel.count) {
            let cur = openSheetsModel.get(i).sheetId
            if (uniq.indexOf(cur) < 0) {
                // 移出常驻集合 = sheet 被真正关闭（页签关闭/容器归档/项目移除）：
                // 终止已由 drain 优雅释放（busy 询问用户），这里只回收 body 与
                // 句柄。视图管理（容器切换）永不终止工作——没有逐出捷径。
                // subsession 同理：镜像表项只由显式 close 释放（Q46），body 常驻
                // 不再被逐出，故无需在此补一条 close
                openSheetsModel.remove(i)
                // body 卸载后销毁句柄：同一生命周期终点（docs/sheet-handle-protocol.md §3）
                let gone = sheetHandles[cur]
                if (gone) {
                    let m = Object.assign({}, sheetHandles)
                    delete m[cur]
                    sheetHandles = m
                    gone.destroy()
                }
                // 终止契约对象与句柄同终点销毁
                let goneLc = sheetLifecycles[cur]
                if (goneLc) {
                    let lm = Object.assign({}, sheetLifecycles)
                    delete lm[cur]
                    sheetLifecycles = lm
                    goneLc.destroy()
                }
                // 门条目随真关闭消亡（仍挂的门靠条目原样补回门体，已解除的
                // 条目已删，不会误挂）
                if (restoredGates[cur] !== undefined) {
                    let g = Object.assign({}, restoredGates)
                    delete g[cur]
                    restoredGates = g
                }
                // 待投通知随真关闭消亡（页都没了，投无可投）
                if (pendingNotices[cur] !== undefined) {
                    let n = Object.assign({}, pendingNotices)
                    delete n[cur]
                    pendingNotices = n
                }
                // 注意力登记 / toast / 系统通知随真关闭消亡
                AttentionRegistry.dropSheet(cur)
                dismissWaitingAttention(cur)
                HostNotifier.dropSheet(cur)
                continue
            }
            i++
        }
        uniq.forEach(function(id) {
            let found = false
            for (let r = 0; r < openSheetsModel.count; r++)
                if (openSheetsModel.get(r).sheetId === id) {
                    found = true
                    break
                }
            if (!found)
                openSheetsModel.append({ sheetId: id })
        })
        // 内存观测（轻量诊断）：常驻 body 无上限增长，harness runtime 按空闲
        // 休眠收敛；真出现压力时再引入压力驱动的视图回收（只丢视图不丢工作）
        if (openSheetsModel.count > before)
            console.debug("SheetHost 常驻 body:", openSheetsModel.count, "（容器", containersModel.count, "）")
    }

    // ---- 页签激活（不改树结构，保住滑动动画）----
    function activeFor(nid) {
        return activeMap[nid] !== undefined ? activeMap[nid] : 0
    }

    function setActive(nid, idx) {
        activeMap = Object.assign({}, activeMap, {[nid]: idx})
        activeNodeNid = nid
        schedulePersist()   // 激活态属于布局（随树持久化）
    }

    function activateTab(nid, idx) {
        let node = nodeByNid(nid)
        if (!node || idx < 0 || idx >= node.sheets.length)
            return
        setActive(nid, idx)
    }

    function toggleZoom(nid) {
        zoomedNid = zoomedNid === nid ? "" : nid
        schedulePersist()
    }

    // ---- sheet 操作（结构变更走 mutateTree）----
    // 关闭页签先走终止 drain（在跑时询问用户），settled 后再按 id 摘除。
    // drain busy 时忽略本次关闭（已有终止在跑）
    function closeTab(nid, idx) {
        let node = nodeByNid(nid)
        if (!node || idx < 0 || idx >= node.sheets.length)
            return
        let id = node.sheets[idx]
        let title = qsTr("关闭“%1”？").arg(handleFor(id).title)
        drain.start([id], "close", title, function() { removeSheetById(id) })
    }

    // 按稳定 id 重定位摘除（异步 drain 期间下标可能漂移）；摘除后活动容器树变空
    // 即自动归档（可逆，配 unarchive 入口）。仅 closeTab 路径触发自动归档
    function removeSheetById(id) {
        let found = null
        walkTree(layout, function(node) {
            let idx = node.sheets.indexOf(id)
            if (idx >= 0)
                found = { nid: node.nid, idx: idx }
        })
        if (found)
            spliceTab(found.nid, found.idx)
        if (layout === null && activeContainerId !== "")
            archiveContainer(activeContainerId)
    }

    function spliceTab(nid, idx) {
        let node = nodeByNid(nid)
        if (!node || idx < 0 || idx >= node.sheets.length)
            return
        mutateTree(function(t) {
            let n = nodeByNidIn(t, nid)
            let arr = n.sheets
            arr.splice(idx, 1)
            if (arr.length > 0) {
                n.sheets = arr
                let a = activeMap[nid] || 0
                if (a >= arr.length)
                    a = arr.length - 1
                setActive(nid, a)
                return
            }
            // 空组：连同退化父 split 一起折叠
            return removeEmptyGroupIn(t, nid)
        })
        if (zoomedNid !== "" && !nodeByNid(zoomedNid))
            zoomedNid = ""
        syncActiveNodeNid()
        updateCounts()
        flushPersist()   // 关闭是明确意图：立即落盘，崩溃不留复活
    }

    function closeOtherTabs(nid, idx) {
        let node = nodeByNid(nid)
        if (!node || idx < 0 || idx >= node.sheets.length)
            return
        let keep = node.sheets[idx]
        let removed = node.sheets.filter(function(s) { return s !== keep })
        drain.start(removed, "close", qsTr("关闭其他页签？"), function() {
            let found = null
            walkTree(layout, function(n) {
                let i = n.sheets.indexOf(keep)
                if (i >= 0)
                    found = { nid: n.nid, idx: i }
            })
            if (!found)
                return
            mutateTree(function(t) {
                nodeByNidIn(t, found.nid).sheets = [keep]
            })
            setActive(found.nid, 0)
            updateCounts()
            flushPersist()
        })
    }

    // 铸 sheet id：地址型 kind（session）用「kind:<地址>」——地址 = sheet 的
    // 持久身份，重开应用后靠它找回会话文件（docs/pi-harness-architecture.md
    // §6），先铸后开频道；uuid 由插件铸（QML 没有 uuid 函数；进程句柄懒建，
    // 不拉起进程）。插件给不出句柄（manifest 未声明 singleton sidecar，原因在
    // SidecarPlugin.lastError）时退回时间戳 + 随机串——sheet 仍能以无频道形态
    // 打开，不让一个铸 id 的 TypeError 把实例化整条路打崩。其余 kind 沿用
    //「kind:容器-序号」（容器 id 现为持久 id，sheet id 随之稳定）
    function castSheetId(kind, cid) {
        if (kind === "session") {
            const process = SidecarPlugin.instance(String(AppRegistry.surfaceSpec(kind).appId || ""))
            if (process !== null)
                return "session:" + process.mintAddress()
            console.warn("SheetStore.castSheetId：插件给不出进程句柄，会话地址退回时间戳——", SidecarPlugin.lastError)
            return "session:" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
        }
        let n = 0
        let ids = Object.keys(sheetHandles)
        for (let i = 0; i < ids.length; i++) {
            let e = sheetHandles[ids[i]]
            if (e.kind === kind && ids[i].indexOf(":" + cid + "-") > 0)
                n++
        }
        // 计数+1 在「关过中间页签」后会撞上现存 id（ensureSheet 幂等跳过 →
        // 新请求落到旧页签、正在看的页被导航走）。递增探到空位为止：
        // 每请求必铸新页签（issue_3 的每链接新页签语义依赖这条）
        let id = kind + ":" + cid + "-" + (n + 1)
        while (sheetHandles[id]) {
            n++
            id = kind + ":" + cid + "-" + (n + 1)
        }
        return id
    }

    // kind 在容器内的现有 sheet 数（铸标题用；session 的 id 不带容器号，按归属表数）
    function kindCountInContainer(kind, cid) {
        let n = 0
        let ids = Object.keys(sheetHandles)
        for (let i = 0; i < ids.length; i++) {
            let e = sheetHandles[ids[i]]
            if (e.kind === kind && sheetContainer[ids[i]] === cid)
                n++
        }
        return n
    }

    // 页面实例化：kind → 新 sheet 追加到目标 tabs 节点并显示（每次按下都新建
    // 实例）。extraParams 作描述符 params 种子（终端的 shell 覆盖等）；返回新
    // sheet id（菜单与自检的探针落点）
    function instantiate(kind, nodeNid, extraParams) {
        let cid = activeContainerId
        let spec = kindSpecs[kind] || { base: kind, glyph: "file" }
        let id = castSheetId(kind, cid)
        let n = kindCountInContainer(kind, cid)
        let title = qsTr("%1 %2").arg(spec.base, String(n + 1))
        ensureSheet(id, kind, title, spec.glyph, cid)
        addSheetDescriptor(cid, id, kind, title, extraParams || {})

        if (!nodeNid || !nodeByNid(nodeNid)) {
            // 无目标节点（空容器）：新 sheet 成为根
            layout = { type: "tabs", nid: newNid(), sheets: [id], active: 0 }
            setActive(layout.nid, 0)
        } else {
            mutateTree(function(t) {
                let node = nodeByNidIn(t, nodeNid)
                node.sheets.push(id)
            })
            setActive(nodeNid, nodeByNid(nodeNid).sheets.length - 1)
        }
        updateCounts()
        flushPersist()   // 实例化是明确意图：立即落盘
        return id
    }

    // 外壳通道（Q37）的落点：在活动容器的活动组新开一个浏览器页并装载 url。
    // 创建路径与 instantiate 相同（铸 id、登记描述符、入树、激活、立即落盘），
    // 只多一步把 url 写进描述符 params——恢复时 WebSheet.initialUrl 读它。
    // scheme 白名单在 ShellBridge 一处收口，这里原样收下
    function openBrowserWithUrl(url) {
        if (activeContainerId === "")
            return ""
        let cid = activeContainerId
        let spec = kindSpecs.web || { base: "web", glyph: "file" }
        let id = castSheetId("web", cid)
        let n = kindCountInContainer("web", cid)
        let title = qsTr("%1 %2").arg(spec.base, String(n + 1))
        ensureSheet(id, "web", title, spec.glyph, cid)
        addSheetDescriptor(cid, id, "web", title)
        updateSheetParams(id, { url: String(url) })

        if (!activeNodeNid || !nodeByNid(activeNodeNid)) {
            // 无目标节点（空容器）：新 sheet 成为根
            layout = { type: "tabs", nid: newNid(), sheets: [id], active: 0 }
            setActive(layout.nid, 0)
        } else {
            mutateTree(function(t) {
                nodeByNidIn(t, activeNodeNid).sheets.push(id)
            })
            setActive(activeNodeNid, nodeByNid(activeNodeNid).sheets.length - 1)
        }
        updateCounts()
        flushPersist()   // 打开浏览器页是明确意图：立即落盘
        return id
    }

    // ---- 子代理只读页签（docs/pi-harness-decisions.md Q46）----
    // 镜像地址段的合法性：与 pi-harness/src/subagent-mirror.ts 的
    // parseSubagentMirrorAddress 同一套纪律——非空、不含 ':' '/' 空白、不是 '.'/'..'
    // （前两者是地址分隔符，空白破「按第一个空格切路由」，后两者会让数据源把
    // 别处的目录当成某个 captain 的子代理根）。地址由宿主自己拼，分隔符不进页面
    function subsessionSegmentOk(seg) {
        if (seg === undefined || seg === null)
            return false
        const s = String(seg)
        if (s === "" || s === "." || s === "..")
            return false
        return !/[:/\s]/.test(s)
    }

    // 打开（或聚焦）一个子代理的只读页签。sheetId 就是镜像地址
    // `subsession:<captainId>/<runId>`：WebAppSheet 的地址 = sheet id 去 kind 前缀，
    // 对它原样透传，故 id 即路由事实（描述符 params 里的 captainId/runId 只是
    // 给 body 的便利种子）。focus-or-create：同一条 run 恒一个页签——频道按
    // 地址 1:1，地址撞车会被插件告警拒（SidecarChannel 地址 1:1 纪律）。
    // 落点：captain 页签所在容器的同一个 tabs 组（查不到归属容器就返回 ""，不猜
    // 活动容器——查看器开在被查看者旁边才是语义）。返回页签 id（"" = 未打开）
    function openSubsessionSheet(captainId, runId, title) {
        if (!subsessionSegmentOk(captainId) || !subsessionSegmentOk(runId))
            return ""
        const id = "subsession:" + String(captainId) + "/" + String(runId)
        const spec = kindSpecs.subsession || { base: "subsession", glyph: "file" }
        const caption = String(title === undefined || title === null ? "" : title)

        // 已有页签：激活它（必要时先开它所在容器），不新建
        if (sheetHandles[id]) {
            let ownCid = String(sheetContainer[id] || "")
            if (ownCid !== "" && ownCid !== activeContainerId)
                openContainer(ownCid)
            let nid = ""
            let idx = -1
            walkTree(layout, function(node) {
                let at = node.sheets.indexOf(id)
                if (at >= 0 && nid === "") {
                    nid = node.nid
                    idx = at
                }
            })
            if (nid !== "")
                setActive(nid, idx)
            // 「最新非空 title 同步」：空值维持上一值（属性上报协议 §4 的写侧语义）
            if (caption !== "")
                setSheetTitle(id, caption)
            updateCounts()
            flushPersist()   // 与新建同规格：明确意图立即落盘
            return id
        }

        // 新建：目标容器 = captain 的容器，目标节点 = 装着 captain 页签的 tabs 组
        let captainSheetId = "session:" + String(captainId)
        let cid = String(sheetContainer[captainSheetId] || "")
        if (cid === "")
            return ""
        if (cid !== activeContainerId)
            openContainer(cid)
        let targetNid = ""
        walkTree(layout, function(node) {
            if (targetNid === "" && node.sheets.indexOf(captainSheetId) >= 0)
                targetNid = node.nid
        })
        if (targetNid === "" || !nodeByNid(targetNid))
            targetNid = activeNodeNid

        const initialTitle = caption !== "" ? caption : spec.base
        ensureSheet(id, "subsession", initialTitle, spec.glyph, cid)
        // params 带两段 id：restore never 使它们不落盘，但运行期内存里仍在（B3 的
        // 只读形态可直接读 seed.captainId/runId）；权威仍是 id 本身
        addSheetDescriptor(cid, id, "subsession", initialTitle,
            { captainId: String(captainId), runId: String(runId) })

        if (!targetNid || !nodeByNid(targetNid)) {
            // 无目标节点（captain 页签已被拖出内存树）：新 sheet 成为根
            layout = { type: "tabs", nid: newNid(), sheets: [id], active: 0 }
            setActive(layout.nid, 0)
        } else {
            mutateTree(function(t) {
                nodeByNidIn(t, targetNid).sheets.push(id)
            })
            setActive(targetNid, nodeByNid(targetNid).sheets.length - 1)
        }
        updateCounts()
        flushPersist()   // 开页签是明确意图：照 instantiate 的落盘纪律
        return id
    }

    // 分隔柄拖完：把最终份额写回树（flex 语义，读取端归一化）
    function commitSplitSizes(nid, arr) {
        if (!arr)
            return
        mutateTree(function(t) {
            let node = nodeByNidIn(t, nid)
            if (node)
                node.sizes = arr.slice()
        })
        schedulePersist()
    }

    // 页签右键「向右拆分」：新 split 组实例化 Web 浏览器
    function splitWithNew(nid, side, kind) {
        let cid = activeContainerId
        let spec = kindSpecs[kind] || { base: kind, glyph: "file" }
        let id = castSheetId(kind, cid)
        let n = kindCountInContainer(kind, cid)
        let title = qsTr("%1 %2").arg(spec.base, String(n + 1))
        ensureSheet(id, kind, title, spec.glyph, cid)
        addSheetDescriptor(cid, id, kind, title)
        let nn = splitNode(nid, side)
        if (nn) {
            mutateTree(function(t) {
                nodeByNidIn(t, nn).sheets.push(id)
            })
            setActive(nn, 0)
        }
        updateCounts()
        flushPersist()
    }

    // 把 nid 组沿 side 方向分屏（对齐 Zed PaneGroup::split 的 N 元模型）：
    // 父 split 同轴 → 新组作为兄弟插到目标组前/后，整轴尺寸重置均分；
    // 异轴（或目标是根）→ 包一层二元 split。返回新组 nid（""=未变）。
    // 新组为空，由调用方搬入页签——split 先于 move，源组回收后空间按份额均摊。
    function splitNode(nid, side) {
        let created = ""
        mutateTree(function(t) {
            let path = findPathIn(t, nid)
            if (!path)
                return
            let axis = (side === "left" || side === "right") ? "h" : "v"
            let increasing = (side === "right" || side === "bottom")
            let newNode = { type: "tabs", nid: newNid(), sheets: [], active: 0 }
            created = newNode.nid
            let anchorParent = path.length > 0 ? nodeByPath(t, path.slice(0, -1)) : t
            if (anchorParent.type === "split" && anchorParent.axis === axis) {
                let at = (path.length > 0 ? path[path.length - 1] : 0) + (increasing ? 1 : 0)
                anchorParent.children.splice(at, 0, newNode)
                let eq = []
                for (let i = 0; i < anchorParent.children.length; i++)
                    eq.push(1 / anchorParent.children.length)
                anchorParent.sizes = eq
                return
            }
            let node = nodeByPath(t, path)
            let split = { type: "split", nid: newNid(), axis: axis, sizes: [0.5, 0.5],
                          children: increasing ? [node, newNode] : [newNode, node] }
            if (path.length === 0)
                return split
            nodeByPath(t, path.slice(0, -1)).children[path[path.length - 1]] = split
        })
        return created
    }

    // 项目行「+」菜单：先经 C++ 铸持久容器（registry + membership 落盘），
    // 再在其中实例化页面。「聊天」分组在侧栏里的伪 id 是 "__chats__"，
    // 落 registry 时回归「membership 缺席即聊天」的约定
    function createContainerWithPage(projectId, kind, sheetIdOverride) {
        let pid = projectId === "__chats__" ? "" : projectId
        let cwd = "~/.steer/__chat__"
        for (let i = 0; i < projectsModel.count; i++) {
            let p = projectsModel.get(i)
            if (p.id === pid)
                cwd = p.path
        }
        let rec = Workspaces.createContainer(pid, cwd)
        if (!rec || rec.error)
            return
        let cid = rec.id

        let spec = kindSpecs[kind] || { base: kind, glyph: "file" }
        let sid = sheetIdOverride || (kind === "session"
            ? castSheetId(kind, cid)
            : kind + ":" + cid + "-1")
        ensureSheet(sid, kind, spec.base, spec.glyph, cid)

        containersModel.append({
            id: cid, projectId: pid, name: "", title: "",
            cwd: cwd, branch: "", updatedAt: rec.updatedAt || Date.now(), sheetCount: 1,
            panelsJson: "[]", layoutActive: 0,
            runningCount: 0, waitingCount: 0, unreadCount: 0, errorCount: 0, lastActiveAt: 0
        })

        let l = Object.assign({}, layouts)
        let entry = { zoom: "", root: { type: "tabs", nid: newNid(), sheets: [sid], active: 0 }, sheets: {} }
        entry.sheets[sid] = {
            kind: kind, restore: AppRegistry.surfaceSpec(kind).restore,
            titleCache: spec.base,
            // thinking：workspaceRoot（容器 cwd）；会话身份由 body 按 sheetId 后缀
            // 派生（restore auto 载入同 id 即走快照续跑），此处不再种 sessionId
            params: kind === "codespace" ? { root: cwd }
                : kind === "thinking" ? { workspaceRoot: cwd } : {}
        }
        l[cid] = entry
        layouts = l

        openContainer(cid)
        flushPersist()
    }

    // ---- 页签拖拽停靠 ----
    // 从 nid 节点摘下第 idx 个 sheet；空组连同退化父 split 一并折叠；返回 sheetId（""=未取到）
    function takeTab(nid, idx) {
        let id = ""
        mutateTree(function(t) {
            let path = findPathIn(t, nid)
            if (!path)
                return
            let node = nodeByPath(t, path)
            if (idx < 0 || idx >= node.sheets.length)
                return
            id = node.sheets.splice(idx, 1)[0]
            if (node.sheets.length > 0) {
                let a = activeMap[nid] || 0
                if (a >= node.sheets.length)
                    a = node.sheets.length - 1
                setActive(nid, a)
                return
            }
            return removeEmptyGroupIn(t, nid)
        })
        if (zoomedNid !== "" && !nodeByNid(zoomedNid))
            zoomedNid = ""
        syncActiveNodeNid()
        return id
    }

    // spec: { mode: "bar"|"center"|"split", nid, index, side }
    // split 先于 move（对齐 Zed）：先靠边插好空组，再搬页签——源组消散时，
    // 剩余兄弟按份额继承空间，新组位置不受折叠影响
    function performDrop(fromNid, fromIdx, spec) {
        // 唯一页签落回自身组：组会随摘除而消散，一律取消落子（页签原地不动，
        // 其余面板不受扰——曾经的兜底会在此重建单页签根，清空整个画布）
        let fromNode = nodeByNid(fromNid)
        if (fromNode && fromNode.sheets.length === 1 && spec.nid === fromNid)
            return
        let target = ""
        if (spec.mode === "split") {
            target = splitNode(spec.nid, spec.side)
            if (!target)
                return
        }
        let id = takeTab(fromNid, fromIdx)
        if (!id) {
            if (target) {
                // 无页签可搬：撤掉刚插的空组
                mutateTree(function(t) {
                    return removeEmptyGroupIn(t, target)
                })
            }
            return
        }
        if (target) {
            mutateTree(function(t) {
                nodeByNidIn(t, target).sheets.push(id)
            })
            setActive(target, 0)
        } else if (spec.mode === "bar") {
            let idx = spec.index
            if (spec.nid === fromNid && idx > fromIdx)
                idx--
            mutateTree(function(t) {
                let node = nodeByNidIn(t, spec.nid)
                idx = Math.max(0, Math.min(idx, node.sheets.length))
                node.sheets.splice(idx, 0, id)
            })
            setActive(spec.nid, idx)
        } else if (spec.mode === "center") {
            if (spec.nid === fromNid) {
                // 落回源组中央：按原下标放回原位（组尾跳变是误拖感的主要来源）
                mutateTree(function(t) {
                    let node = nodeByNidIn(t, spec.nid)
                    let back = Math.max(0, Math.min(fromIdx, node.sheets.length))
                    node.sheets.splice(back, 0, id)
                })
                setActive(spec.nid, fromIdx)
            } else {
                mutateTree(function(t) {
                    nodeByNidIn(t, spec.nid).sheets.push(id)
                })
                setActive(spec.nid, nodeByNid(spec.nid).sheets.length - 1)
            }
        }
        zoomedNid = ""
        updateCounts()
        flushPersist()   // 拖拽落子是明确意图：立即落盘
    }
}

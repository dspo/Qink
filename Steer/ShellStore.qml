pragma Singleton
import QtQuick

// 工作台状态与操作：
//  - 侧栏真实数据来自 C++ 后端 Workspaces（~/.steer 的 registry/projects/layouts）；
//  - 画布布局是递归的 dock 树（对标 nsh DockAreaLayout）：
//      { type: "tabs",  nid, sheets: [sheetId...], active } 
//      { type: "split", nid, axis: "h"|"v", sizes: [a, b], children: [node, node] }
//    页签激活状态存于 activeMap（按 nid），结构变更走不可变克隆 + 整树重赋值；
//    因而纯激活不重建委托（药丸/页签滑动动画得以保留）。
//  - 页面实例化：容器内页签栏「+」直接在当前容器实例化；项目行「+」先创建
//    SessionContainer 再实例化；新建项目对话框写 projects.json（对标 ）。
//  - 页签拖拽：组内重排、跨组移动、靠 panel 左/右/上/下边缘停靠（四向分屏）。
QtObject {
    id: store

    // ---- 外壳状态 ----
    property bool sidebarVisible: true
    property int sidebarWidth: 232
    readonly property int sidebarMin: 200
    readonly property int sidebarMax: 360
    property bool projectDialogOpen: false

    // ---- 活动画布 ----
    property string activeContainerId: ""
    property string zoomedNid: ""
    property string activeNodeNid: ""      // 最近激活的 tabs 节点（顶栏/空态实例化目标）
    property var activeMap: ({})           // nid → active index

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
    // 活动容器的 dock 树根（null = 空画布）
    property var layout: null
    // 侧栏真实数据
    property ListModel projectsModel: ListModel {}
    property ListModel containersModel: ListModel {}

    // cid → { zoom, root: tree }
    property var layouts: ({})

    // 计数器（本轮创建的对象均不持久化）
    property int localContainerCounter: 1
    property int nidCounter: 1

    readonly property var kindSpecs: ({
        web: { base: qsTr("Web 浏览器"), glyph: "globe" },
        session: { base: qsTr("对话"), glyph: "chat" }
    })

    // ---- nid / 树工具 ----
    function newNid() {
        var id = "n" + nidCounter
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
            for (var i = 0; i < tree.children.length; i++) {
                var found = nodeByNidIn(tree.children[i], nid)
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
            for (var i = 0; i < tree.children.length; i++) {
                var sub = findPathIn(tree.children[i], nid)
                if (sub)
                    return [i].concat(sub)
            }
        }
        return null
    }

    function nodeByPath(tree, path) {
        var n = tree
        for (var i = 0; i < path.length; i++)
            n = n.children[path[i]]
        return n
    }

    // 结构变更：整树深拷贝后原地修改，再重赋值触发渲染更新。
    // fn 可返回替换整棵树的根（如根级 split/置空），返回 undefined 表示仅原地修改。
    function mutateTree(fn) {
        var t = cloneTree(layout)
        var replacement = fn(t)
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
        for (var i = 0; i < tree.children.length; i++)
            walkTree(tree.children[i], fn)
    }

    // 空组摘除：从父 split 删掉该孩子；若父 split 因此只剩单孩子（退化），
    // 用唯一孩子替身（父是根则根被替身，否则替身占父在祖父里的槽位——祖父
    // 孩子数不变，折叠到此为止）。返回新根（根被替身时）/ undefined（根不变）
    // / null（整树置空）。
    function removeEmptyGroupIn(t, nid) {
        var p = findPathIn(t, nid)
        if (!p)
            return undefined
        if (p.length === 0)
            return null
        var parent = nodeByPath(t, p.slice(0, -1))
        parent.children.splice(p[p.length - 1], 1)
        if (parent.sizes)
            parent.sizes.splice(p[p.length - 1], 1)
        if (parent.children.length !== 1)
            return parent.children.length === 0 ? null : undefined
        var only = parent.children[0]
        if (p.length === 1)
            return only
        nodeByPath(t, p.slice(0, -2)).children[p[p.length - 2]] = only
        return undefined
    }

    // ---- sheet 注册表 ----
    function handleFor(id) {
        var h = sheetHandles[id]
        return h !== undefined ? h : missingHandle
    }

    // SheetHandle.title 上报的派生回调：重算侧栏容器行等读侧派生量
    function handleTitleChanged(sheetId) {
        updateCounts()
    }

    // sheet → container 归属（SheetHost 投影需要）
    property var sheetContainer: ({})
    // 常驻 body 层的打开 sheet 列表（增量同步，保 body 不重生）
    property ListModel openSheetsModel: ListModel {}
    // 被搁置画布的 LRU（nsh PARKED_CANVASES = 4）
    property var parkedOrder: []

    function ensureSheet(id, kind, title, glyph, containerId) {
        if (sheetHandles[id])
            return
        var h = handleComp.createObject(store, {
            sheetId: id, kind: String(kind), title: String(title), glyph: String(glyph)
        })
        sheetHandles = Object.assign({}, sheetHandles, {[id]: h})
        sheetContainer = Object.assign({}, sheetContainer, {[id]: containerId || ""})
    }

    function containerIndexOf(cid) {
        for (var i = 0; i < containersModel.count; i++) {
            if (containersModel.get(i).id === cid)
                return i
        }
        return -1
    }

    function containerOf(cid) {
        var i = containerIndexOf(cid)
        return i >= 0 ? containersModel.get(i)
            : { id: "", projectId: "", title: "", cwd: "", updatedAt: 0, sheetCount: 0,
                panelsJson: "[]", layoutActive: 0 }
    }

    // ---- 真实数据装载（异步，随 Workspaces.stateReady 流入；按 id 增量合并）----
    function projectIndexOf(pid) {
        for (var i = 0; i < projectsModel.count; i++) {
            if (projectsModel.get(i).id === pid)
                return i
        }
        return -1
    }

    function applyState(state) {
        state.projects.forEach(function(p) {
            if (projectIndexOf(p.id) < 0)
                projectsModel.append({ id: p.id, name: p.name, path: p.path, count: 0 })
        })
        state.containers.forEach(function(c) {
            if (containerIndexOf(c.id) < 0)
                containersModel.append({
                    id: c.id, projectId: c.projectId || "", name: c.title, title: c.title,
                    cwd: c.cwd, branch: "", updatedAt: c.updatedAt, sheetCount: c.sheetCount,
                    panelsJson: c.panelsJson || "[]", layoutActive: c.layoutActive || 0
                })
        })
        updateCounts()
        if (activeContainerId === "") {
            var target = state.activeContainerId
            if (containerIndexOf(target) < 0)
                target = containersModel.count > 0 ? containersModel.get(0).id : ""
            openContainer(target)
        }
    }

    Component.onCompleted: updateCounts()

    property Connections ws: Connections {
        target: Workspaces
        function onStateReady(state) {
            store.applyState(state)
        }
    }

    // ---- 布局装载/保存 ----
    function saveLayout(cid) {
        var l = Object.assign({}, layouts)
        l[cid] = { zoom: zoomedNid, root: layout }
        layouts = l
    }

    function loadLayout(cid) {
        var entry = layouts[cid]
        if (!entry) {
            // 无本地快照：用容器持久化布局（layouts/<cid>.json 的真实 panels）
            var ci = containerIndexOf(cid)
            var c = ci >= 0 ? containersModel.get(ci) : null
            var panels = c && c.panelsJson ? JSON.parse(c.panelsJson) : []
            if (panels.length > 0) {
                registerPanels(panels, cid)
                var active = Math.min(c.layoutActive || 0, panels.length - 1)
                layout = { type: "tabs", nid: newNid(), sheets: panels, active: active }
                activeMap = Object.assign({}, activeMap, {[layout.nid]: active})
                activeNodeNid = layout.nid
                zoomedNid = ""
                var l = Object.assign({}, layouts)
                l[cid] = { zoom: zoomedNid, root: layout }
                layouts = l
                return
            }
            // 无持久布局：空画布（空态提供实例化入口）
            layout = null
            zoomedNid = ""
            activeNodeNid = ""
            return
        }
        layout = entry.root ? cloneTree(entry.root) : null
        zoomedNid = (entry.zoom && nodeByNid(entry.zoom)) ? entry.zoom : ""
        syncActiveNodeNid()
    }

    // 持久化布局里的真实 panel → sheet（未实现 kind 落到占位页）
    function registerPanels(panels, cid) {
        panels.forEach(function(id) {
            var kind = String(id).split(":")[0]
            var spec = kindSpecs[kind] || { base: kind, glyph: "file" }
            var title = qsTr("%1 · %2").arg(spec.base, String(id).slice(-8))
            ensureSheet(id, kind, title, spec.glyph, cid)
        })
    }

    // 活动节点兜底：根的第一个 tabs 节点
    function syncActiveNodeNid() {
        if (activeNodeNid && nodeByNid(activeNodeNid))
            return
        var first = null
        walkTree(layout, function(n) {
            if (!first)
                first = n.nid
        })
        activeNodeNid = first || ""
    }

    function markParked(cid) {
        if (cid === "")
            return
        var arr = parkedOrder.filter(function(x) { return x !== cid })
        arr.push(cid)
        while (arr.length > 4)
            arr.shift()
        parkedOrder = arr
    }

    function openContainer(cid) {
        if (cid === undefined)
            return
        if (cid === activeContainerId)
            return
        if (activeContainerId !== "") {
            saveLayout(activeContainerId)
            markParked(activeContainerId)
        }
        loadLayout(cid)
        activeContainerId = cid
        var i = containerIndexOf(cid)
        if (i >= 0)
            containersModel.setProperty(i, "updatedAt", Date.now())
        updateCounts()
    }

    // ---- 计数与标题派生 ----
    function updateCounts() {
        for (var i = 0; i < containersModel.count; i++) {
            var c = containersModel.get(i)
            var tree = (c.id === activeContainerId) ? layout : ((layouts[c.id] || {}).root || null)
            var n = 0, t = ""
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
        for (var j = 0; j < projectsModel.count; j++) {
            var p = projectsModel.get(j)
            var pc = 0
            for (var k = 0; k < containersModel.count; k++) {
                if (containersModel.get(k).projectId === p.id)
                    pc++
            }
            projectsModel.setProperty(j, "count", pc)
        }
        dataVersion++
        syncOpenSheets()
    }

    property int dataVersion: 0

    // 常驻 body 集合 = 活动画布 + 被搁置画布（LRU）的全部 sheet；增量同步保 body
    function collectSheetsOf(cid) {
        var tree = cid === activeContainerId ? layout : ((layouts[cid] || {}).root || null)
        var ids = []
        walkTree(tree, function(node) {
            node.sheets.forEach(function(s) { ids.push(s) })
        })
        return ids
    }

    function syncOpenSheets() {
        var want = []
        if (activeContainerId !== "")
            want = want.concat(collectSheetsOf(activeContainerId))
        parkedOrder.forEach(function(pc) {
            want = want.concat(collectSheetsOf(pc))
        })
        var seen = {}, uniq = []
        want.forEach(function(id) {
            if (!seen[id]) {
                seen[id] = true
                uniq.push(id)
            }
        })
        var i = 0
        while (i < openSheetsModel.count) {
            var cur = openSheetsModel.get(i).sheetId
            if (uniq.indexOf(cur) < 0) {
                // 会话 sheet 被用户显式关闭/逐出：立即向后端释放会话（协议 §4.2）
                if (handleFor(cur).kind === "session")
                    PiSessionLink.close(String(cur).substring("session:".length))
                openSheetsModel.remove(i)
                // body 卸载后销毁句柄：同一生命周期终点（docs/sheet-handle-protocol.md §3）
                var gone = sheetHandles[cur]
                if (gone) {
                    var m = Object.assign({}, sheetHandles)
                    delete m[cur]
                    sheetHandles = m
                    gone.destroy()
                }
                continue
            }
            i++
        }
        uniq.forEach(function(id) {
            var found = false
            for (var r = 0; r < openSheetsModel.count; r++)
                if (openSheetsModel.get(r).sheetId === id) {
                    found = true
                    break
                }
            if (!found)
                openSheetsModel.append({ sheetId: id })
        })
    }

    // ---- 页签激活（不改树结构，保住滑动动画）----
    function activeFor(nid) {
        return activeMap[nid] !== undefined ? activeMap[nid] : 0
    }

    function setActive(nid, idx) {
        activeMap = Object.assign({}, activeMap, {[nid]: idx})
        activeNodeNid = nid
    }

    function activateTab(nid, idx) {
        var node = nodeByNid(nid)
        if (!node || idx < 0 || idx >= node.sheets.length)
            return
        setActive(nid, idx)
    }

    function toggleZoom(nid) {
        zoomedNid = zoomedNid === nid ? "" : nid
    }

    // ---- sheet 操作（结构变更走 mutateTree）----
    function closeTab(nid, idx) {
        var node = nodeByNid(nid)
        if (!node || idx < 0 || idx >= node.sheets.length)
            return
        mutateTree(function(t) {
            var n = nodeByNidIn(t, nid)
            var arr = n.sheets
            arr.splice(idx, 1)
            if (arr.length > 0) {
                n.sheets = arr
                var a = activeMap[nid] || 0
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
    }

    function closeOtherTabs(nid, idx) {
        var node = nodeByNid(nid)
        if (!node || idx < 0 || idx >= node.sheets.length)
            return
        mutateTree(function(t) {
            var n = nodeByNidIn(t, nid)
            n.sheets = [n.sheets[idx]]
        })
        setActive(nid, 0)
        updateCounts()
    }

    // 铸 sheet id：session 用「session:<uuid>」（uuid 由客户端先铸，是持久身份，
    // 重开应用后靠它找回会话文件——docs/pi-harness-architecture.md §6）；
    // 其余 kind 沿用「kind:容器-序号」
    function castSheetId(kind, cid) {
        if (kind === "session")
            return "session:" + PiSessionLink.newSessionId()
        var n = 0
        var ids = Object.keys(sheetHandles)
        for (var i = 0; i < ids.length; i++) {
            var e = sheetHandles[ids[i]]
            if (e.kind === kind && ids[i].indexOf(":" + cid + "-") > 0)
                n++
        }
        return kind + ":" + cid + "-" + (n + 1)
    }

    // kind 在容器内的现有 sheet 数（铸标题用；session 的 id 不带容器号，按归属表数）
    function kindCountInContainer(kind, cid) {
        var n = 0
        var ids = Object.keys(sheetHandles)
        for (var i = 0; i < ids.length; i++) {
            var e = sheetHandles[ids[i]]
            if (e.kind === kind && sheetContainer[ids[i]] === cid)
                n++
        }
        return n
    }

    // 页面实例化：kind → 新 sheet 追加到目标 tabs 节点并显示（每次按下都新建实例）
    function instantiate(kind, nodeNid) {
        var cid = activeContainerId
        var spec = kindSpecs[kind] || { base: kind, glyph: "file" }
        var id = castSheetId(kind, cid)
        var n = kindCountInContainer(kind, cid)
        ensureSheet(id, kind, qsTr("%1 %2").arg(spec.base, String(n + 1)), spec.glyph, cid)

        if (!nodeNid || !nodeByNid(nodeNid)) {
            // 无目标节点（空容器）：新 sheet 成为根
            layout = { type: "tabs", nid: newNid(), sheets: [id], active: 0 }
            setActive(layout.nid, 0)
        } else {
            mutateTree(function(t) {
                var node = nodeByNidIn(t, nodeNid)
                node.sheets.push(id)
            })
            setActive(nodeNid, nodeByNid(nodeNid).sheets.length - 1)
        }
        updateCounts()
    }

    // 分隔柄拖完：把最终份额写回树（flex 语义，读取端归一化）
    function commitSplitSizes(nid, arr) {
        if (!arr)
            return
        mutateTree(function(t) {
            var node = nodeByNidIn(t, nid)
            if (node)
                node.sizes = arr.slice()
        })
    }

    // 页签右键「向右拆分」：新 split 组实例化 Web 浏览器
    function splitWithNew(nid, side, kind) {
        var cid = activeContainerId
        var spec = kindSpecs[kind] || { base: kind, glyph: "file" }
        var id = castSheetId(kind, cid)
        var n = kindCountInContainer(kind, cid)
        ensureSheet(id, kind, qsTr("%1 %2").arg(spec.base, String(n + 1)), spec.glyph, cid)
        var nn = splitNode(nid, side)
        if (nn) {
            mutateTree(function(t) {
                nodeByNidIn(t, nn).sheets.push(id)
            })
            setActive(nn, 0)
        }
        updateCounts()
    }

    // 把 nid 组沿 side 方向分屏（对齐 Zed PaneGroup::split 的 N 元模型）：
    // 父 split 同轴 → 新组作为兄弟插到目标组前/后，整轴尺寸重置均分；
    // 异轴（或目标是根）→ 包一层二元 split。返回新组 nid（""=未变）。
    // 新组为空，由调用方搬入页签——split 先于 move，源组回收后空间按份额均摊。
    function splitNode(nid, side) {
        var created = ""
        mutateTree(function(t) {
            var path = findPathIn(t, nid)
            if (!path)
                return
            var axis = (side === "left" || side === "right") ? "h" : "v"
            var increasing = (side === "right" || side === "bottom")
            var newNode = { type: "tabs", nid: newNid(), sheets: [], active: 0 }
            created = newNode.nid
            var anchorParent = path.length > 0 ? nodeByPath(t, path.slice(0, -1)) : t
            if (anchorParent.type === "split" && anchorParent.axis === axis) {
                var at = (path.length > 0 ? path[path.length - 1] : 0) + (increasing ? 1 : 0)
                anchorParent.children.splice(at, 0, newNode)
                var eq = []
                for (var i = 0; i < anchorParent.children.length; i++)
                    eq.push(1 / anchorParent.children.length)
                anchorParent.sizes = eq
                return
            }
            var node = nodeByPath(t, path)
            var split = { type: "split", nid: newNid(), axis: axis, sizes: [0.5, 0.5],
                          children: increasing ? [node, newNode] : [newNode, node] }
            if (path.length === 0)
                return split
            nodeByPath(t, path.slice(0, -1)).children[path[path.length - 1]] = split
        })
        return created
    }

    // 项目行「+」菜单：先创建 SessionContainer，再在其中实例化页面
    function createContainerWithPage(projectId, kind) {
        var cid = "local:" + localContainerCounter
        localContainerCounter++

        var cwd = "~/.steer/__chat__"
        for (var i = 0; i < projectsModel.count; i++) {
            var p = projectsModel.get(i)
            if (p.id === projectId)
                cwd = p.path
        }

        var spec = kindSpecs[kind] || { base: kind, glyph: "file" }
        var sid = kind === "session"
            ? castSheetId(kind, cid)
            : kind + ":" + cid + "-1"
        ensureSheet(sid, kind, spec.base, spec.glyph, cid)

        containersModel.append({
            id: cid, projectId: projectId, name: "", title: "",
            cwd: cwd, branch: "", updatedAt: Date.now(), sheetCount: 1,
            panelsJson: JSON.stringify([sid]), layoutActive: 0
        })

        var l = Object.assign({}, layouts)
        l[cid] = { zoom: "", root: { type: "tabs", nid: newNid(), sheets: [sid], active: 0 } }
        layouts = l

        openContainer(cid)
    }

    // ---- 页签拖拽停靠 ----
    // 从 nid 节点摘下第 idx 个 sheet；空组连同退化父 split 一并折叠；返回 sheetId（""=未取到）
    function takeTab(nid, idx) {
        var id = ""
        mutateTree(function(t) {
            var path = findPathIn(t, nid)
            if (!path)
                return
            var node = nodeByPath(t, path)
            if (idx < 0 || idx >= node.sheets.length)
                return
            id = node.sheets.splice(idx, 1)[0]
            if (node.sheets.length > 0) {
                var a = activeMap[nid] || 0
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
        var fromNode = nodeByNid(fromNid)
        if (fromNode && fromNode.sheets.length === 1 && spec.nid === fromNid)
            return
        var target = ""
        if (spec.mode === "split") {
            target = splitNode(spec.nid, spec.side)
            if (!target)
                return
        }
        var id = takeTab(fromNid, fromIdx)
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
            var idx = spec.index
            if (spec.nid === fromNid && idx > fromIdx)
                idx--
            mutateTree(function(t) {
                var node = nodeByNidIn(t, spec.nid)
                idx = Math.max(0, Math.min(idx, node.sheets.length))
                node.sheets.splice(idx, 0, id)
            })
            setActive(spec.nid, idx)
        } else if (spec.mode === "center") {
            if (spec.nid === fromNid) {
                // 落回源组中央：按原下标放回原位（组尾跳变是误拖感的主要来源）
                mutateTree(function(t) {
                    var node = nodeByNidIn(t, spec.nid)
                    var back = Math.max(0, Math.min(fromIdx, node.sheets.length))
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
    }
}

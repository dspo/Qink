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

    // sheet 注册表：id → {kind, title, glyph}
    property ListModel sheetsModel: ListModel {}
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
        web: { base: qsTr("Web 浏览器"), glyph: "globe" }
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

    // ---- sheet 注册表 ----
    function sheetInfo(id) {
        for (var i = 0; i < sheetsModel.count; i++) {
            var e = sheetsModel.get(i)
            if (e.id === id)
                return e
        }
        return { id: id, kind: "file", title: id, glyph: "file" }
    }

    // sheet → container 归属（SheetHost 投影需要）
    property var sheetContainer: ({})
    // 常驻 body 层的打开 sheet 列表（增量同步，保 body 不重生）
    property ListModel openSheetsModel: ListModel {}
    // 被搁置画布的 LRU（nsh PARKED_CANVASES = 4）
    property var parkedOrder: []

    function ensureSheet(id, kind, title, glyph, containerId) {
        for (var i = 0; i < sheetsModel.count; i++) {
            if (sheetsModel.get(i).id === id)
                return
        }
        sheetsModel.append({ id: id, kind: kind, title: title, glyph: glyph })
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
                        t = sheetInfo(s).title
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
                openSheetsModel.remove(i)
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
            // 空组：从父 split 摘除；单子 split 折叠
            var path = findPathIn(t, nid)
            if (path.length === 0)
                return null
            var parent = nodeByPath(t, path.slice(0, -1))
            parent.children.splice(path[path.length - 1], 1)
            if (parent.sizes)
                parent.sizes.splice(path[path.length - 1], 1)
            if (parent.children.length === 1) {
                var only = parent.children[0]
                if (path.length === 1)
                    t = only
                else
                    nodeByPath(t, path.slice(0, -2)).children[path[path.length - 2]] = only
            }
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

    // 页面实例化：kind → 新 sheet 追加到目标 tabs 节点并显示（每次按下都新建实例）
    function instantiate(kind, nodeNid) {
        var cid = activeContainerId
        var spec = kindSpecs[kind] || { base: kind, glyph: "file" }
        var n = 0
        for (var i = 0; i < sheetsModel.count; i++) {
            var e = sheetsModel.get(i)
            if (e.kind === kind && e.id.indexOf(":" + cid + "-") > 0)
                n++
        }
        var id = kind + ":" + cid + "-" + (n + 1)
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

    // 页签右键「向右拆分」：新 split 组实例化 Web 浏览器
    function splitWithNew(nid, side, kind) {
        var cid = activeContainerId
        var spec = kindSpecs[kind] || { base: kind, glyph: "file" }
        var n = 0
        for (var i = 0; i < sheetsModel.count; i++) {
            var e = sheetsModel.get(i)
            if (e.kind === kind && e.id.indexOf(":" + cid + "-") > 0)
                n++
        }
        var id = kind + ":" + cid + "-" + (n + 1)
        ensureSheet(id, kind, qsTr("%1 %2").arg(spec.base, String(n + 1)), spec.glyph, cid)
        splitNode(nid, side, id)
        updateCounts()
    }

    // 把 sheet 靠到某 tabs 节点的左/右/上/下：该节点升级为 split
    function splitNode(nid, side, sheetId) {
        mutateTree(function(t) {
            var path = findPathIn(t, nid)
            var node = nodeByPath(t, path)
            var newNode = { type: "tabs", nid: newNid(), sheets: [sheetId], active: 0 }
            var axis = (side === "left" || side === "right") ? "h" : "v"
            var split = {
                type: "split", nid: newNid(), axis: axis, sizes: [0.5, 0.5],
                children: (side === "left" || side === "top") ? [newNode, node]
                    : [node, newNode]
            }
            if (path.length === 0)
                return split
            nodeByPath(t, path.slice(0, -1)).children[path[path.length - 1]] = split
        })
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
        var sid = kind + ":" + cid + "-1"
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
    // 从 nid 节点摘下第 idx 个 sheet；空组摘除、单子 split 折叠；返回 {id}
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
            var path2 = findPathIn(t, nid)
            if (path2.length === 0)
                return null
            var parent = nodeByPath(t, path2.slice(0, -1))
            parent.children.splice(path2[path2.length - 1], 1)
            if (parent.sizes)
                parent.sizes.splice(path2[path2.length - 1], 1)
            if (parent.children.length === 1) {
                var only = parent.children[0]
                if (path2.length === 1)
                    t = only
                else
                    nodeByPath(t, path2.slice(0, -2)).children[path2[path2.length - 2]] = only
            }
        })
        if (zoomedNid !== "" && !nodeByNid(zoomedNid))
            zoomedNid = ""
        syncActiveNodeNid()
        return id
    }

    // spec: { mode: "bar"|"center"|"split", nid, index, side }
    function performDrop(fromNid, fromIdx, spec) {
        var id = takeTab(fromNid, fromIdx)
        if (!id)
            return
        var toNode = nodeByNid(spec.nid)
        if (!toNode) {
            // 目标组随源组一起被摘除（同组单页签）：sheet 回归为唯一根
            layout = { type: "tabs", nid: newNid(), sheets: [id], active: 0 }
            setActive(layout.nid, 0)
            updateCounts()
            return
        }
        if (spec.mode === "bar") {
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
            mutateTree(function(t) {
                nodeByNidIn(t, spec.nid).sheets.push(id)
            })
            setActive(spec.nid, nodeByNid(spec.nid).sheets.length - 1)
        } else {
            splitNode(spec.nid, spec.side, id)
        }
        zoomedNid = ""
        updateCounts()
    }
}

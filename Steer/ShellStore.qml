pragma Singleton
import QtQuick

// 工作台状态与操作：
//  - 侧栏真实数据来自 C++ 后端 Workspaces（~/.steer 的 registry/projects/layouts）；
//  - 布局是「分组（tabs）→ sheet」的树，存于 groupsModel（活动容器），
//    其余容器的布局快照保存在 layouts；
//  - 页面实例化：容器内页签栏「+」直接在当前容器实例化；项目行「+」先创建
//    SessionContainer 再实例化；新建项目对话框写 projects.json（对标 ）。
// 除新建项目外，本轮创建的容器/页面均不持久化。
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
    property int zoomedGroup: -1

    // sheet 注册表：id → {kind, title, glyph}
    property ListModel sheetsModel: ListModel {}
    // 活动容器的分组：sheets(JSON 数组字符串) / active / size
    property ListModel groupsModel: ListModel {}
    // 侧栏真实数据
    property ListModel projectsModel: ListModel {}
    property ListModel containersModel: ListModel {}

    // cid → { zoom, groups: [{sheets, active, size}] }
    property var layouts: ({})

    // 本轮创建的（不持久化）容器计数
    property int localContainerCounter: 1

    readonly property var kindSpecs: ({
        web: { base: qsTr("Web 浏览器"), glyph: "globe" }
    })

    // ---- sheet 注册表 ----
    function sheetInfo(id) {
        for (var i = 0; i < sheetsModel.count; i++) {
            var e = sheetsModel.get(i)
            if (e.id === id)
                return e
        }
        return { id: id, kind: "file", title: id, glyph: "file" }
    }

    function ensureSheet(id, kind, title, glyph) {
        for (var i = 0; i < sheetsModel.count; i++) {
            if (sheetsModel.get(i).id === id)
                return
        }
        sheetsModel.append({ id: id, kind: kind, title: title, glyph: glyph })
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

    // 当前 groupsModel 的 JS 快照
    function currentRows() {
        var rows = []
        for (var i = 0; i < groupsModel.count; i++) {
            var r = groupsModel.get(i)
            rows.push({ sheets: JSON.parse(r.sheets), active: r.active, size: r.size })
        }
        return rows
    }

    // ---- 真实数据装载（异步，随 Workspaces.stateReady 流入）----
    // stateReady 可能晚于用户操作到达（Chromium 初始化会阻塞首帧数秒），
    // 因此按 id 增量合并而不是整表重置；仅在尚未打开容器时才做首次打开。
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
        l[cid] = { zoom: zoomedGroup, groups: currentRows() }
        layouts = l
    }

    function loadLayout(cid) {
        groupsModel.clear()
        var entry = layouts[cid]
        if (!entry) {
            // 无本地快照：用容器持久化布局（layouts/<cid>.json 的真实 panels）
            var ci = containerIndexOf(cid)
            var c = ci >= 0 ? containersModel.get(ci) : null
            var panels = c && c.panelsJson ? JSON.parse(c.panelsJson) : []
            if (panels.length > 0) {
                registerPanels(panels)
                groupsModel.append({
                    sheets: JSON.stringify(panels),
                    active: Math.min(c.layoutActive || 0, panels.length - 1),
                    size: 1
                })
                var l = Object.assign({}, layouts)
                l[cid] = { zoom: -1, groups: currentRows() }
                layouts = l
                zoomedGroup = -1
                return
            }
            // 无持久布局：空画布（空态提供实例化入口）
            zoomedGroup = -1
            return
        }
        entry.groups.forEach(function(g) {
            groupsModel.append({ sheets: JSON.stringify(g.sheets), active: g.active, size: g.size })
        })
        zoomedGroup = entry.zoom || -1
    }

    // 持久化布局里的真实 panel → sheet（未实现 kind 落到占位页）
    function registerPanels(panels) {
        panels.forEach(function(id) {
            var kind = kindOf(id)
            var spec = kindSpecs[kind] || { base: kind, glyph: "file" }
            var title = qsTr("%1 · %2").arg(spec.base, String(id).slice(-8))
            ensureSheet(id, kind, title, spec.glyph)
        })
    }

    function kindOf(panelId) {
        return String(panelId).split(":")[0]
    }

    function openContainer(cid) {
        if (cid === undefined)
            return
        if (cid === activeContainerId)
            return
        if (activeContainerId !== "")
            saveLayout(activeContainerId)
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
            var rows = (c.id === activeContainerId) ? currentRows() : ((layouts[c.id] || {}).groups || [])
            var n = 0, t = ""
            rows.forEach(function(g) {
                g.sheets.forEach(function(s) {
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
    }

    property int dataVersion: 0

    // ---- sheet 操作 ----
    function activateSheet(gi, si) {
        if (gi < 0 || gi >= groupsModel.count)
            return
        var g = groupsModel.get(gi)
        if (si < 0 || si >= JSON.parse(g.sheets).length)
            return
        groupsModel.setProperty(gi, "active", si)
    }

    function closeSheet(gi, si) {
        if (gi < 0 || gi >= groupsModel.count)
            return
        var arr = JSON.parse(groupsModel.get(gi).sheets)
        if (si < 0 || si >= arr.length)
            return
        arr.splice(si, 1)
        if (arr.length === 0) {
            groupsModel.remove(gi)
            zoomedGroup = -1
        } else {
            groupsModel.setProperty(gi, "sheets", JSON.stringify(arr))
            var active = groupsModel.get(gi).active
            if (active >= arr.length)
                groupsModel.setProperty(gi, "active", arr.length - 1)
        }
        updateCounts()
    }

    function closeOtherTabs(gi, si) {
        if (gi < 0 || gi >= groupsModel.count)
            return
        var keep = JSON.parse(groupsModel.get(gi).sheets)[si]
        groupsModel.setProperty(gi, "sheets", JSON.stringify([keep]))
        groupsModel.setProperty(gi, "active", 0)
        updateCounts()
    }

    function toggleZoom(gi) {
        zoomedGroup = zoomedGroup === gi ? -1 : gi
    }

    function normalizeSizes() {
        var n = groupsModel.count
        if (n === 0)
            return
        for (var i = 0; i < n; i++)
            groupsModel.setProperty(i, "size", 1.0 / n)
    }

    // 页面实例化：kind → 新 sheet 加进 gi 组并显示；画布为空时先建组
    function instantiate(kind, gi) {
        var cid = activeContainerId
        var spec = kindSpecs[kind] || { base: kind, glyph: "file" }
        var n = 0
        for (var i = 0; i < sheetsModel.count; i++) {
            var e = sheetsModel.get(i)
            if (e.kind === kind && e.id.indexOf(":" + cid + "-") > 0)
                n++
        }
        var id = kind + ":" + cid + "-" + (n + 1)
        var numbered = ["web"].indexOf(kind) >= 0
        ensureSheet(id, kind, numbered ? qsTr("%1 %2").arg(spec.base, String(n + 1)) : spec.base, spec.glyph)

        // 已存在 → 就地激活
        for (var g = 0; g < groupsModel.count; g++) {
            var arr = JSON.parse(groupsModel.get(g).sheets)
            var at = arr.indexOf(id)
            if (at >= 0) {
                groupsModel.setProperty(g, "active", at)
                updateCounts()
                return
            }
        }
        if (groupsModel.count === 0) {
            groupsModel.append({ sheets: JSON.stringify([id]), active: 0, size: 1 })
        } else {
            if (gi < 0 || gi >= groupsModel.count)
                gi = groupsModel.count - 1
            var cur = JSON.parse(groupsModel.get(gi).sheets)
            cur.push(id)
            groupsModel.setProperty(gi, "sheets", JSON.stringify(cur))
            groupsModel.setProperty(gi, "active", cur.length - 1)
        }
        updateCounts()
    }

    // 页签右键「向右拆分」：新组实例化 Web 浏览器
    function splitRight(gi) {
        instantiate("web", gi + 1)
        normalizeSizes()
        updateCounts()
    }

    // 项目行「+」菜单：先创建 SessionContainer，再在其中实例化页面
    function createContainerWithPage(projectId, kind) {
        var cid = "local:" + localContainerCounter
        localContainerCounter++

        // cwd：项目主根；聊天则工作区目录
        var cwd = "~/.steer/__chat__"
        for (var i = 0; i < projectsModel.count; i++) {
            var p = projectsModel.get(i)
            if (p.id === projectId)
                cwd = p.path
        }

        var spec = kindSpecs[kind] || { base: kind, glyph: "file" }
        var sid = kind + ":" + cid + "-1"
        ensureSheet(sid, kind, spec.base, spec.glyph)

        containersModel.append({
            id: cid, projectId: projectId, name: "", title: "",
            cwd: cwd, branch: "", updatedAt: Date.now(), sheetCount: 1,
            panelsJson: JSON.stringify([sid]), layoutActive: 0
        })

        var l = Object.assign({}, layouts)
        l[cid] = { zoom: -1, groups: [ { sheets: [sid], active: 0, size: 1 } ] }
        layouts = l

        openContainer(cid)
    }

    // ---- 页签拖拽停靠 ----
    // 从组 gi 的第 si 个位置摘下 sheet；组空则连组一起移除
    function detachSheet(gi, si) {
        var arr = JSON.parse(groupsModel.get(gi).sheets)
        var id = arr.splice(si, 1)[0]
        if (arr.length === 0) {
            groupsModel.remove(gi)
            return { id: id, groupRemoved: true }
        }
        groupsModel.setProperty(gi, "sheets", JSON.stringify(arr))
        var a = groupsModel.get(gi).active
        if (a >= arr.length)
            groupsModel.setProperty(gi, "active", arr.length - 1)
        return { id: id, groupRemoved: false }
    }

    // 插入 sheet；si = -1 追加并显示；目标组不存在则新建组
    function insertSheetAt(gi, si, sheetId) {
        if (groupsModel.count === 0 || gi >= groupsModel.count) {
            groupsModel.append({ sheets: JSON.stringify([sheetId]), active: 0, size: 1 })
            return
        }
        if (gi < 0)
            gi = 0
        var arr = JSON.parse(groupsModel.get(gi).sheets)
        si = si < 0 ? arr.length : Math.max(0, Math.min(si, arr.length))
        arr.splice(si, 0, sheetId)
        groupsModel.setProperty(gi, "sheets", JSON.stringify(arr))
        groupsModel.setProperty(gi, "active", si)
    }

    // spec: { mode: "bar"|"content"|"splitBefore"|"splitAfter", gi, index }
    function performDrop(fromGi, fromSi, spec) {
        var res = detachSheet(fromGi, fromSi)
        var id = res.id
        // 源组被移除时，其后各组的索引左移一位
        var gi = spec.gi - ((res.groupRemoved && spec.gi > fromGi) ? 1 : 0)
        if (spec.mode === "bar") {
            var idx = spec.index
            if (spec.gi === fromGi && !res.groupRemoved && idx > fromSi)
                idx--
            insertSheetAt(gi, idx, id)
        } else if (spec.mode === "content") {
            insertSheetAt(gi, -1, id)
        } else if (spec.mode === "splitBefore") {
            groupsModel.insert(Math.max(0, gi),
                { sheets: JSON.stringify([id]), active: 0, size: 1 })
        } else if (spec.mode === "splitAfter") {
            groupsModel.insert(Math.min(groupsModel.count, gi + 1),
                { sheets: JSON.stringify([id]), active: 0, size: 1 })
        } else {
            groupsModel.append({ sheets: JSON.stringify([id]), active: 0, size: 1 })
        }
        normalizeSizes()
        zoomedGroup = -1
        updateCounts()
    }
}

pragma Singleton
import QtQuick

// 工作台状态与操作：
//  - 侧栏真实数据来自 C++ 后端 Workspaces（git 项目 → worktree 容器）；
//  - 布局是「分组（tabs）→ sheet」的树，存于 groupsModel（活动容器），
//    其余容器的布局快照保存在 layouts；
//  - 支持页签激活/关闭/拖拽移动/分屏停靠/缩放。
// 纯表面复刻：sheet 内容不接线任何真实功能。
QtObject {
    id: store

    // ---- 外壳状态 ----
    property bool sidebarVisible: true
    property int sidebarWidth: 232
    readonly property int sidebarMin: 200
    readonly property int sidebarMax: 360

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
    property int helloContainerCounter: 1

    // 侧栏数据的版本号：containersModel/projectsModel 变化时递增，
    // 驱动依赖它的只读绑定重估（ListModel 的行级变化不触发属性绑定）
    property int dataVersion: 0

    // scratch 临时画布（不属于任何容器；Entry 初始页先落在这里）
    readonly property string scratchKey: "::__scratch__"

    readonly property var kindSpecs: ({
        entry:    { base: qsTr("初始页"), glyph: "pi" },
        hello:    { base: qsTr("Hello"), glyph: "chat" },
        session:  { base: qsTr("会话"), glyph: "chat" },
        :    { base: qsTr("对话"), glyph: "chat" },
        terminal: { base: qsTr("终端"), glyph: "terminal" },
        browser:  { base: qsTr("浏览器"), glyph: "globe" },
        claude:   { base: qsTr("Claude Code"), glyph: "claude" },
        codex:    { base: qsTr("Codex"), glyph: "codex" },
        copilot:  { base: qsTr("GitHub Copilot"), glyph: "copilot" },
        pi:       { base: qsTr("Pi"), glyph: "terminal" },
        files:    { base: qsTr("文件"), glyph: "tree" },
        changes:  { base: qsTr("更改"), glyph: "branch" },
        history:  { base: qsTr("历史"), glyph: "commit" },
        problems: { base: qsTr("问题"), glyph: "alert" },
        "pi-session":        { base: qsTr("Pi 会话"), glyph: "chat" },
        "external:terminal": { base: qsTr("终端"), glyph: "terminal" },
        "external:claude":   { base: qsTr("Claude Code"), glyph: "claude" },
        "external:codex":    { base: qsTr("Codex"), glyph: "codex" },
        "external:copilot":  { base: qsTr("GitHub Copilot"), glyph: "copilot" },
        "external:shell":    { base: qsTr("Shell"), glyph: "terminal" },
        "external:pi":       { base: qsTr("Pi"), glyph: "terminal" }
    })

    // 真实 panel id → kind（home/session/pi-session/external:<tool>/...）
    function kindOf(panelId) {
        var seg = String(panelId).split(":")
        if (seg[0] === "external" && seg.length > 1)
            return "external:" + seg[1]
        if (seg[0] === "home")
            return "entry"
        return seg[0]
    }

    // 把持久化布局里的真实 panel 注册成 sheet（title 用 kind 基名 + id 尾段）
    function registerPanels(panels) {
        panels.forEach(function(id) {
            var kind = kindOf(id)
            var spec = kindSpecs[kind] || { base: kind, glyph: "file" }
            var title = kind === "entry"
                ? spec.base
                : qsTr("%1 · %2").arg(spec.base, String(id).slice(-8))
            ensureSheet(id, kind, title, spec.glyph)
        })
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

    function ensureSheet(id, kind, title, glyph, pinnedProjectId) {
        for (var i = 0; i < sheetsModel.count; i++) {
            if (sheetsModel.get(i).id === id)
                return
        }
        sheetsModel.append({
            id: id, kind: kind, title: title, glyph: glyph,
            pinnedProjectId: pinnedProjectId || ""
        })
    }

    function containerOf(cid) {
        var i = containerIndexOf(cid)
        return i >= 0 ? containersModel.get(i)
            : { id: "", projectId: "", title: "", cwd: "", updatedAt: 0, sheetCount: 0,
                panelsJson: "[]", layoutActive: 0 }
    }

    function containerIndexOf(cid) {
        for (var i = 0; i < containersModel.count; i++) {
            if (containersModel.get(i).id === cid)
                return i
        }
        return -1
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
    function applyState(state) {
        state.projects.forEach(function(p) {
            projectsModel.append({ id: p.id, name: p.name, path: p.path, count: 0 })
        })
        state.containers.forEach(function(c) {
            containersModel.append({
                id: c.id, projectId: c.projectId || "", name: c.title, title: c.title,
                cwd: c.cwd, branch: "", updatedAt: c.updatedAt, sheetCount: c.sheetCount,
                panelsJson: c.panelsJson || "[]", layoutActive: c.layoutActive || 0
            })
        })
        updateCounts()
        var target = state.activeContainerId
        if (containerIndexOf(target) < 0)
            target = containersModel.count > 0 ? containersModel.get(0).id : ""
        openContainer(target)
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
        var key = cid === "" ? scratchKey : cid
        if (groupsModel.count === 0 && layouts[key] === undefined)
            return
        var l = Object.assign({}, layouts)
        l[key] = { zoom: zoomedGroup, groups: currentRows() }
        layouts = l
    }

    function loadLayout(cid) {
        groupsModel.clear()
        var entry = layouts[cid]
        if (!entry) {
            // Entry sheet id 以容器 id（scratch 为空串）命名，保持与 instantiate 一致
            var cidForEntry = cid === scratchKey ? "" : cid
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
            // 无持久布局：从 Entry 初始页开始
            var homeId = "entry:" + cidForEntry
            ensureSheet(homeId, "entry", kindSpecs.entry.base, kindSpecs.entry.glyph)
            groupsModel.append({ sheets: JSON.stringify([homeId]), active: 0, size: 1 })
            var l = Object.assign({}, layouts)
            l[cid] = { zoom: -1, groups: currentRows() }
            layouts = l
            zoomedGroup = -1
            return
        }
        entry.groups.forEach(function(g) {
            groupsModel.append({ sheets: JSON.stringify(g.sheets), active: g.active, size: g.size })
        })
        zoomedGroup = entry.zoom || -1
    }

    function openContainer(cid) {
        if (cid === undefined)
            return
        if (cid === "") {
            if (activeContainerId === "")
                return
            saveLayout(activeContainerId)
            loadLayout(scratchKey)
            activeContainerId = ""
            updateCounts()
            return
        }
        if (cid === activeContainerId)
            return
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
                    if (s.indexOf("home:") === 0 || s.indexOf("entry:") === 0)
                        return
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
                if (containersModel.get(k).projectId === p.path)
                    pc++
            }
            projectsModel.setProperty(j, "count", pc)
        }
        dataVersion++
    }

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

    // 起始页 tile 实例化：kind → 新 sheet 加进 gi 组并显示；画布为空时先建组
    function instantiate(kind, gi) {
        var cid = activeContainerId
        var spec = kindSpecs[kind] || { base: kind, glyph: "file" }
        var id
        var pinned = arguments.length > 2 ? arguments[2] : ""
        if (kind === "entry") {
            id = "entry:" + cid
            ensureSheet(id, "entry", kindSpecs.entry.base, kindSpecs.entry.glyph, pinned)
        } else {
            var n = 0
            for (var i = 0; i < sheetsModel.count; i++) {
                var e = sheetsModel.get(i)
                if (e.kind === kind && e.id.indexOf(":" + cid + "-") > 0)
                    n++
            }
            id = kind + ":" + cid + "-" + (n + 1)
            var numbered = ["session", "", "terminal", "browser"].indexOf(kind) >= 0
            ensureSheet(id, kind, numbered ? qsTr("%1 %2").arg(spec.base, String(n + 1)) : spec.base, spec.glyph, pinned)
        }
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

    function openEntry(gi) {
        instantiate("entry", gi)
    }

    // 顶栏「新建」/⌘N：scratch 画布上的初始页（不创建容器）
    function openEntryPage() {
        openContainer("")
        instantiate("entry", -1)
    }

    // 项目行「+」：scratch 画布上的初始页，钉住该项目（不创建容器）
    function openEntryForProject(projectId) {
        openContainer("")
        instantiate("entry", -1, projectId)
    }

    // EntryPage 的主按钮：创建一个（不持久化的）SessionContainer，并在其中创建一个 Hello tab
    function createHelloContainer(pinnedProjectId) {
        var cid = "local:" + helloContainerCounter
        helloContainerCounter++
        var projectId = pinnedProjectId || ""

        // cwd：项目主根；聊天则工作区目录
        var cwd = "~/.steer/__chat__"
        for (var i = 0; i < projectsModel.count; i++) {
            var p = projectsModel.get(i)
            if (p.id === projectId)
                cwd = p.path
        }

        var hid = "hello:" + cid + "-1"
        ensureSheet(hid, "hello", qsTr("Hello"), "chat")

        containersModel.append({
            id: cid, projectId: projectId, name: qsTr("Hello"), title: qsTr("Hello"),
            cwd: cwd, branch: "", updatedAt: Date.now(), sheetCount: 1,
            panelsJson: JSON.stringify([hid]), layoutActive: 0
        })

        var l = Object.assign({}, layouts)
        l[cid] = { zoom: -1, groups: [ { sheets: [hid], active: 0, size: 1 } ] }
        layouts = l

        openContainer(cid)
    }

    // 页签右键「向右拆分」：新组带初始页
    function splitRight(gi) {
        var homeId = "entry:" + activeContainerId
        ensureSheet(homeId, "entry", kindSpecs.entry.base, kindSpecs.entry.glyph)
        for (var g = 0; g < groupsModel.count; g++) {
            var arr = JSON.parse(groupsModel.get(g).sheets)
            var at = arr.indexOf(homeId)
            if (at >= 0) {
                groupsModel.setProperty(g, "active", at)
                return
            }
        }
        groupsModel.insert(Math.min(gi + 1, groupsModel.count),
            { sheets: JSON.stringify([homeId]), active: 0, size: 1 })
        normalizeSizes()
        updateCounts()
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

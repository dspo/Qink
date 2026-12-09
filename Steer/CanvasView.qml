pragma ComponentBehavior: Bound
import QtQuick

// 画布：渲染活动容器的 dock 树（扁平化投影，避免 QML 类型递归），提供
// sheet 投影与页签拖拽停靠（组内重排 / 跨组移动 / 靠 panel 左、右、上、下四向分屏）。
Item {
    id: canvasView
    objectName: "canvasView"

    readonly property var root: ShellStore.zoomedNid !== ""
        ? (ShellStore.nodeByNid(ShellStore.zoomedNid) || ShellStore.layout)
        : ShellStore.layout
    readonly property bool hasContent: root !== null
        && !(root.type === "tabs" && root.sheets.length === 0)

    // 页签拖拽状态：{sheetId, fromNid, fromIdx}（低频身份字段，拖拽期间不改）
    property var drag: null
    // 拖拽光标（高频）。必须用真实 point 属性承载：var 对象字段原地改不通知，
    // 依赖它的幽灵/指示会冻结在起点——这是上一版拖拽“看似没实现”的根因之一
    property point dragPos: Qt.point(-1, -1)
    // 拖拽落点（每次移动重算出新对象，保证绑定刷新）
    property var dropSpec: null
    // 拖拽中的 split 尺寸覆盖（nid → [a, b, ...]）
    property var sizeOverrides: ({})
    // 分隔柄拖拽中：body 尺寸冻结（WebEngine 每帧重排是卡顿/闪烁源），松手落定
    property bool sepDragging: false

    // ---- 结构化扁平投影（不含几何；几何走函数绑定，分隔柄拖拽不重建委托）----
    readonly property var flat: buildFlat()

    function buildFlat() {
        let nodes = [], seps = []
        function walk(node) {
            if (node.type === "tabs") {
                nodes.push({ nid: node.nid, node: node })
                return
            }
            for (let i = 0; i < node.children.length; i++) {
                walk(node.children[i])
                if (i < node.children.length - 1)
                    seps.push({ nid: node.nid, axis: node.axis, child: i })
            }
        }
        if (root)
            walk(root)
        return { nodes: nodes, seps: seps }
    }

    // ---- 设备像素网格（WebEngine 文本发糊的治本吸附）----
    // 网格数学归 PixelGrid 单例（WebSheet 内嵌偏移、侧栏落点同源）；dpr
    // 由本 Item 喂入——Screen 附着属性只在场景内 Item 上读得到真实窗口。
    // 权重保持小数（持久化不变），只吸附输出矩形；QML 自身渲染不受小数
    // 坐标影响，只有 WebEngine 承载面需要这份保证
    Binding { target: PixelGrid; property: "dpr"; value: Screen.devicePixelRatio }
    readonly property real dpr: PixelGrid.dpr
    readonly property real snapUnit: PixelGrid.snapUnit
    function snap(v) {
        // 拖拽期间 1/dpr 细网格跟手（body 本就冻结节流步进），落定归整单元
        return sepDragging ? Math.round(v * dpr) / dpr : PixelGrid.snap(v)
    }

    // ---- 几何（按 nid 求矩形；读取 sizeOverrides/layout/尺寸，绑定随动）----
    function nodeGeom(nid) {
        let res = { x: 0, y: 0, w: 0, h: 0 }
        let dataVersion = ShellStore.dataVersion
        let overrides = sizeOverrides
        let W = width
        let H = height
        let r = root
        function walk(node, x, y, w, h) {
            if (node.nid === nid) {
                res = { x: x, y: y, w: w, h: h }
                return true
            }
            if (node.type === "split") {
                let sizes = sizesFor(node)
                for (let i = 0; i < node.children.length; i++) {
                    let cg = childGeom(node, i, x, y, w, h, sizes)
                    if (walk(node.children[i], cg.x, cg.y, cg.w, cg.h))
                        return true
                }
            }
            return false
        }
        if (r)
            walk(r, 0, 0, snap(W), snap(H))
        return res
    }

    function nodeX(nid) { return nodeGeom(nid).x }
    function nodeY(nid) { return nodeGeom(nid).y }
    function nodeW(nid) { return nodeGeom(nid).w }
    function nodeH(nid) { return nodeGeom(nid).h }

    function childGeom(node, index, nx, ny, nw, nh, sizes) {
        const n = node.children.length
        const horizontal = node.axis === "h"
        const span = snap(horizontal ? nw : nh)
        const total = span - (n - 1) * 1
        const origin = horizontal ? nx : ny
        let off = 0
        for (let i = 0; i < index; i++)
            off += total * sizes[i] + 1
        // 起止两条边界各自吸附：原始边界差 1 逻辑像素，吸附后缝隙为 0 或一个
        // 吸附单元（相位决定；单元 ≥2 时面板可能紧贴，柄线仍压在其上）；末块
        // 终点 = origin + span 恰贴父级末端，误差不累积
        const start = snap(origin + off)
        const end = snap(origin + off + total * sizes[index])
        return horizontal
            ? { x: start, y: ny, w: end - start, h: nh }
            : { x: nx, y: start, w: nw, h: end - start }
    }

    // sizes 按 Zed flex 语义消费：只作相对权重，读取时归一化——
    // N 元增删成员后残留份额自动摊平，不再依赖调用方维护归一
    function normalized(arr) {
        let sum = 0
        for (let i = 0; i < arr.length; i++)
            sum += arr[i]
        if (sum <= 0)
            return equalSizes(arr.length)
        let out = []
        for (let j = 0; j < arr.length; j++)
            out.push(arr[j] / sum)
        return out
    }

    function equalSizes(n) {
        let eq = []
        let each = 1 / n
        for (let i = 0; i < n; i++)
            eq.push(each)
        return eq
    }

    function sizesFor(node) {
        let o = sizeOverrides[node.nid]
        if (o && o.length === node.children.length)
            return normalized(o)
        if (node.sizes && node.sizes.length === node.children.length)
            return normalized(node.sizes)
        return equalSizes(node.children.length)
    }

    function setOverride(nid, arr) {
        sizeOverrides = Object.assign({}, sizeOverrides, {[nid]: arr})
    }

    function overrideFor(nid) {
        return sizeOverrides[nid]
    }

    function commitSplitSizes(nid, arr) {
        if (!arr)
            return
        ShellStore.commitSplitSizes(nid, arr)
        let o = Object.assign({}, sizeOverrides)
        delete o[nid]
        sizeOverrides = o
    }

    // 页签内容起点：轨道左缘(margin) + 边框内距(contentInset)。药丸、页签、
    // 拖拽命中判定共用这一个值——各写各的必然漂移（上一版左侧紧贴轨道边框即此）
    readonly property real tabBaseX: Theme.swMargin + Theme.swContentInset

    // 页签宽度：均分、上限 240、下限 72（自左排布）
    function tabWidthFor(trackW, n) {
        let inner = trackW - 2 * Theme.swContentInset - Theme.swPlus
        let w = Math.max(Theme.swMinTab, (inner - Theme.swGap * Math.max(0, n - 1)) / Math.max(1, n))
        return Math.min(w, 240)
    }

    // ---- 拖拽落点计算 ----
    // fromIdx ≥ 0 表示同组拖拽：插入槽按“摘走源页签后的活口”显示
    function barIndexAt(hit, node, fromIdx) {
        let n = node.sheets.length
        let tw = tabWidthFor(hit.w - Theme.swMargin, n)
        let rel = hit.px - hit.x - tabBaseX
        let slot = tw + Theme.swGap
        let i = Math.floor((rel + Theme.swGap / 2) / slot + 0.5)
        i = Math.max(0, Math.min(n, i))
        let hole = (fromIdx >= 0 && i > fromIdx) ? i - 1 : i
        return { index: i,
                 lineX: hit.x + tabBaseX + hole * slot - Theme.swGap / 2 - 1 }
    }

    // 递归命中最深的 tabs 节点；返回 {nid, x, y, w, h, px, py}
    function hitTabs(node, x, y, w, h, px, py) {
        if (node.type === "tabs")
            return (px >= x && px <= x + w && py >= y && py <= y + h)
                ? { nid: node.nid, x: x, y: y, w: w, h: h, px: px, py: py } : null
        let sizes = sizesFor(node)
        for (let i = 0; i < node.children.length; i++) {
            let r = childGeom(node, i, x, y, w, h, sizes)
            let inX = px >= r.x - 0.5 && px <= r.x + r.w + 0.5
            let inY = py >= r.y - 0.5 && py <= r.y + r.h + 0.5
            let hitChild = node.axis === "h" ? (inX && py >= y && py <= y + h)
                : (inY && px >= x && px <= x + w)
            if (hitChild) {
                let res = hitTabs(node.children[i], r.x, r.y, r.w, r.h, px, py)
                if (res)
                    return res
            }
        }
        return null
    }

    function computeDrop(px, py) {
        if (px < 0 || py < 0 || px > width || py > height)
            return null
        if (!hasContent)
            return null
        let hit = hitTabs(root, 0, 0, width, height, px, py)
        if (!hit)
            return null
        if (py < hit.y + 38) {
            let node = ShellStore.nodeByNid(hit.nid)
            let fi = (drag != null && drag.fromNid === hit.nid) ? drag.fromIdx : -1
            let b = barIndexAt(hit, node, fi)
            let spec = { mode: "bar", nid: hit.nid, index: b.index, rect: hit }
            spec.lineX = b.lineX
            return spec
        }
        // 悬停组四缘 25% 区域即触发停靠（方案 A，nsh/VS Code 语义）；页签条
        // （顶部 38pt）优先按 bar 插入处理，故纵向热区从条底起算
        let ex = hit.w * 0.25
        let ey = (hit.h - 38) * 0.25
        if (px - hit.x < ex)
            return { mode: "split", side: "left", nid: hit.nid, rect: hit }
        if (hit.x + hit.w - px < ex)
            return { mode: "split", side: "right", nid: hit.nid, rect: hit }
        if (py - (hit.y + 38) < ey)
            return { mode: "split", side: "top", nid: hit.nid, rect: hit }
        if (hit.y + hit.h - py < ey)
            return { mode: "split", side: "bottom", nid: hit.nid, rect: hit }
        return { mode: "center", nid: hit.nid, rect: hit }
    }

    function performDrop() {
        if (!drag || !dropSpec) {
            clearDrag()
            return
        }
        ShellStore.performDrop(drag.fromNid, drag.fromIdx, dropSpec)
        clearDrag()
    }

    function clearDrag() {
        drag = null
        dropSpec = null
        dragPos = Qt.point(-1, -1)
    }

    // 拖拽中按 Esc 取消（页签回原位）
    Shortcut {
        sequence: "Esc"
        enabled: canvasView.drag != null
        onActivated: canvasView.clearDrag()
    }

    // ---- 渲染：页签组 + 分隔柄 ----
    Repeater {
        model: canvasView.flat.nodes

        delegate: TabGroup {
            required property var modelData

            canvas: canvasView
            node: modelData.node
            x: canvasView.nodeX(modelData.nid)
            y: canvasView.nodeY(modelData.nid)
            width: canvasView.nodeW(modelData.nid)
            height: canvasView.nodeH(modelData.nid)
        }
    }

    // ---- SheetHost 投影：sheet 在活动画布中的 frame 矩形与滑动位移 ----
    function findSheetProj(node, x, y, w, h, sheetId) {
        // 关掉最后一个页签后布局是 null，而 sheet 的 frame 还没被摘掉：
        // 此时查不到投影，走 projectionFor 的「不可见」分支
        if (!node)
            return null
        if (node.type === "tabs") {
            let idx = node.sheets.indexOf(sheetId)
            if (idx < 0)
                return null
            let place = idx - ShellStore.activeFor(node.nid)
            return { x: x, y: y, w: w, h: h, place: place }
        }
        let sizes = sizesFor(node)
        for (let i = 0; i < node.children.length; i++) {
            let r = childGeom(node, i, x, y, w, h, sizes)
            let res = findSheetProj(node.children[i], r.x, r.y, r.w, r.h, sheetId)
            if (res)
                return res
        }
        return null
    }

    function projectionFor(sheetId) {
        let cid = ShellStore.sheetContainer[sheetId] || ""
        if (cid !== ShellStore.activeContainerId)
            return { x: 0, y: 0, w: snap(width), h: snap(height), offset: 0, place: 0, near: false, shown: false, live: false }
        let found = findSheetProj(root, 0, 0, snap(width), snap(height), sheetId)
        if (!found)
            return { x: 0, y: 0, w: snap(width), h: snap(height), offset: 0, place: 0, near: false, shown: false, live: false }
        // 38pt 页签条带是整数逻辑值，分数 dpr 下自身不落在设备网格：顶/底
        // 各自吸附，底边由吸附后的节点底导出，保证 sheet 仍贴齐节点末端
        const top = snap(found.y + 38)
        const bottom = snap(found.y + found.h)
        return {
            x: found.x, y: top, w: found.w, h: bottom - top,
            offset: found.place * found.w, place: found.place,
            near: Math.abs(found.place) <= 1, shown: found.place === 0,
            live: true
        }
    }

    // ---- 空态 ----
    Column {
        visible: !canvasView.hasContent
        anchors.centerIn: parent
        spacing: Theme.space4

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: qsTr("这是一个空容器")
            font.pixelSize: Theme.uiLg
            font.weight: Theme.weightSemibold
            color: Theme.foreground
        }
        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            // 没选中容器时下面没有按钮，能走的只有项目行上的「+」
            text: ShellStore.activeContainerId !== ""
                ? qsTr("从这里开始：")
                : qsTr("把鼠标移到左侧的项目上，点它右侧出现的「+」。")
            font.pixelSize: Theme.uiSm
            color: Theme.mutedForeground
        }
        ActionButton {
            visible: ShellStore.activeContainerId !== ""
            anchors.horizontalCenter: parent.horizontalCenter
            label: qsTr("打开 Web 浏览器")
            onActivated: ShellStore.instantiate("web", ShellStore.activeNodeNid)
        }
        ActionButton {
            // 空容器页的「新建 Pi harness」；自检按这个名字查入口有没有漏
            objectName: "newSheetMenu.emptyState.chat"
            visible: ShellStore.activeContainerId !== ""
            anchors.horizontalCenter: parent.horizontalCenter
            label: qsTr("新建 Pi harness")
            onActivated: ShellStore.instantiate("session", ShellStore.activeNodeNid)
        }
        ActionButton {
            // 空容器页的「新建终端」；自检按这个名字查入口有没有漏
            objectName: "newSheetMenu.emptyState.terminal"
            visible: ShellStore.activeContainerId !== ""
            anchors.horizontalCenter: parent.horizontalCenter
            label: qsTr("新建终端")
            onActivated: ShellStore.instantiate("terminal", ShellStore.activeNodeNid)
        }
        ActionButton {
            // 空容器页的「新建 Thinking」；自检按这个名字查入口有没有漏。
            // workspaceRoot 种进描述符（body 的 open 面；对齐 createContainerWithPage）
            objectName: "newSheetMenu.emptyState.thinking"
            visible: ShellStore.activeContainerId !== ""
            anchors.horizontalCenter: parent.horizontalCenter
            label: qsTr("新建 Thinking")
            onActivated: ShellStore.instantiate("thinking", ShellStore.activeNodeNid,
                { workspaceRoot: ShellStore.containerOf(ShellStore.activeContainerId).cwd })
        }
    }
}

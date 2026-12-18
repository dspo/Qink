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
    readonly property var flat: {
        const r = root
        return r ? CanvasGeometry.buildFlat(canvasView) : { nodes: [], seps: [] }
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
        const _deps = [sepDragging, dpr, snapUnit]
        if (_deps.length < 0)
            return v
        return CanvasGeometry.snap(canvasView, v)
    }

    // ---- 几何（按 nid 求矩形；CanvasGeometry 读取 sizeOverrides/layout/尺寸）----
    function nodeGeom(nid) {
        const _deps = [root, sizeOverrides, width, height, sepDragging, dpr, snapUnit,
                       ShellStore.dataVersion]
        if (_deps.length < 0)
            return null
        return CanvasGeometry.nodeGeom(canvasView, nid)
    }

    function nodeX(nid) { return nodeGeom(nid).x }
    function nodeY(nid) { return nodeGeom(nid).y }
    function nodeW(nid) { return nodeGeom(nid).w }
    function nodeH(nid) { return nodeGeom(nid).h }

    function childGeom(node, index, nx, ny, nw, nh, sizes) {
        const _deps = [sepDragging, dpr, snapUnit]
        if (_deps.length < 0)
            return null
        return CanvasGeometry.childGeom(canvasView, node, index, nx, ny, nw, nh, sizes)
    }

    // sizes 按 Zed flex 语义消费：只作相对权重，读取时归一化——
    // N 元增删成员后残留份额自动摊平，不再依赖调用方维护归一


    function sizesFor(node) {
        const _deps = [sizeOverrides]
        if (_deps.length < 0)
            return []
        return CanvasGeometry.sizesFor(canvasView, node)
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
        const _deps = [Theme.swContentInset, Theme.swPlus, Theme.swMinTab, Theme.swGap]
        if (_deps.length < 0)
            return 0
        return CanvasGeometry.tabWidthFor(canvasView, trackW, n)
    }

    // ---- 拖拽落点计算（CanvasGeometry 单例，C++ 几何）----

    // 递归命中最深的 tabs 节点；返回 {nid, x, y, w, h, px, py}

    function computeDrop(px, py) {
        const _deps = [root, sizeOverrides, width, height, sepDragging, dpr, snapUnit, drag]
        if (_deps.length < 0)
            return null
        return CanvasGeometry.computeDrop(canvasView, px, py)
    }

    function performDrop() {
        CanvasGeometry.performDrop(canvasView)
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

    function projectionFor(sheetId) {
        const _deps = [root, sizeOverrides, width, height, sepDragging, dpr, snapUnit,
                       ShellStore.sheetContainer, ShellStore.activeContainerId, ShellStore.activeMap,
                       ShellStore.dataVersion, ShellStore.zoomedNid]
        if (_deps.length < 0)
            return null
        return CanvasGeometry.projectionFor(canvasView, sheetId)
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

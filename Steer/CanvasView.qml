pragma ComponentBehavior: Bound
import QtQuick

// 画布：渲染活动容器的 dock 树（扁平化投影，避免 QML 类型递归），提供
// sheet 投影与页签拖拽停靠（组内重排 / 跨组移动 / 靠 panel 左、右、上、下四向分屏）。
Item {
    id: canvasView

    readonly property var root: ShellStore.zoomedNid !== ""
        ? (ShellStore.nodeByNid(ShellStore.zoomedNid) || ShellStore.layout)
        : ShellStore.layout
    readonly property bool hasContent: root !== null
        && !(root.type === "tabs" && root.sheets.length === 0)

    // 页签拖拽状态：{sheetId, fromNid, fromIdx, x, y}
    property var drag: null
    // 拖拽落点
    property var dropSpec: null
    // 拖拽中的 split 尺寸覆盖（nid → [a, b, ...]）
    property var sizeOverrides: ({})

    // ---- 结构化扁平投影（不含几何；几何走函数绑定，分隔柄拖拽不重建委托）----
    readonly property var flat: buildFlat()

    function buildFlat() {
        var nodes = [], seps = []
        function walk(node) {
            if (node.type === "tabs") {
                nodes.push({ nid: node.nid, node: node })
                return
            }
            for (var i = 0; i < node.children.length; i++) {
                walk(node.children[i])
                if (i < node.children.length - 1)
                    seps.push({ nid: node.nid, axis: node.axis, index: i })
            }
        }
        if (root)
            walk(root)
        return { nodes: nodes, seps: seps }
    }

    // ---- 几何（按 nid 求矩形；读取 sizeOverrides/layout/尺寸，绑定随动）----
    function nodeGeom(nid) {
        var res = { x: 0, y: 0, w: 0, h: 0 }
        var dataVersion = ShellStore.dataVersion
        var overrides = sizeOverrides
        var W = width
        var H = height
        var r = root
        function walk(node, x, y, w, h) {
            if (node.nid === nid) {
                res = { x: x, y: y, w: w, h: h }
                return true
            }
            if (node.type === "split") {
                var sizes = sizesFor(node)
                for (var i = 0; i < node.children.length; i++) {
                    var cg = childGeom(node, i, x, y, w, h, sizes)
                    if (walk(node.children[i], cg.x, cg.y, cg.w, cg.h))
                        return true
                }
            }
            return false
        }
        if (r)
            walk(r, 0, 0, W, H)
        return res
    }

    function nodeX(nid) { return nodeGeom(nid).x }
    function nodeY(nid) { return nodeGeom(nid).y }
    function nodeW(nid) { return nodeGeom(nid).w }
    function nodeH(nid) { return nodeGeom(nid).h }

    function childGeom(node, index, nx, ny, nw, nh, sizes) {
        var n = node.children.length
        var total = (node.axis === "h" ? nw : nh) - (n - 1) * 1
        var off = 0
        for (var i = 0; i < index; i++)
            off += total * sizes[i] + 1
        var s = total * sizes[index]
        return node.axis === "h"
            ? { x: nx + off, y: ny, w: s, h: nh }
            : { x: nx, y: ny + off, w: nw, h: s }
    }

    function sizesFor(node) {
        var o = sizeOverrides[node.nid]
        if (o)
            return o
        if (node.sizes && node.sizes.length === node.children.length)
            return node.sizes
        var eq = []
        var each = 1 / node.children.length
        for (var i = 0; i < node.children.length; i++)
            eq.push(each)
        return eq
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
        var o = Object.assign({}, sizeOverrides)
        delete o[nid]
        sizeOverrides = o
    }

    // 页签宽度：均分、上限 240、下限 72（自左排布）
    function tabWidthFor(trackW, n) {
        var inner = trackW - 2 * Theme.swContentInset - Theme.swPlus
        var w = Math.max(Theme.swMinTab, (inner - Theme.swGap * Math.max(0, n - 1)) / Math.max(1, n))
        return Math.min(w, 240)
    }

    // ---- 拖拽落点计算 ----
    function barIndexAt(hit, node) {
        var n = node.sheets.length
        var tw = tabWidthFor(hit.w - Theme.swMargin, n)
        var rel = hit.px - hit.x - Theme.swContentInset
        var slot = tw + Theme.swGap
        var i = Math.floor((rel + Theme.swGap / 2) / slot + 0.5)
        i = Math.max(0, Math.min(n, i))
        return { index: i,
                 lineX: hit.x + Theme.swContentInset + i * slot - Theme.swGap / 2 - 1 }
    }

    // 递归命中最深的 tabs 节点；返回 {nid, x, y, w, h, px, py}
    function hitTabs(node, x, y, w, h, px, py) {
        if (node.type === "tabs")
            return (px >= x && px <= x + w && py >= y && py <= y + h)
                ? { nid: node.nid, x: x, y: y, w: w, h: h, px: px, py: py } : null
        var sizes = sizesFor(node)
        for (var i = 0; i < node.children.length; i++) {
            var r = childGeom(node, i, x, y, w, h, sizes)
            var inX = px >= r.x - 0.5 && px <= r.x + r.w + 0.5
            var inY = py >= r.y - 0.5 && py <= r.y + r.h + 0.5
            var hitChild = node.axis === "h" ? (inX && py >= y && py <= y + h)
                : (inY && px >= x && px <= x + w)
            if (hitChild) {
                var res = hitTabs(node.children[i], r.x, r.y, r.w, r.h, px, py)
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
        var hit = hitTabs(root, 0, 0, width, height, px, py)
        if (!hit)
            return null
        if (py < hit.y + 38) {
            var node = ShellStore.nodeByNid(hit.nid)
            var b = barIndexAt(hit, node)
            var spec = { mode: "bar", nid: hit.nid, index: b.index, rect: hit }
            spec.lineX = b.lineX
            return spec
        }
        var ex = Math.min(28, hit.w * 0.2)
        var ey = Math.min(28, hit.h * 0.2)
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

    Repeater {
        model: canvasView.flat.seps

        delegate: MouseArea {
            id: sep

            required property int index
            required property var modelData

            readonly property bool horizontal: modelData.axis === "h"
            readonly property var splitNode: ShellStore.nodeByNid(modelData.nid)

            x: {
                var before = splitItemGeom(sep.index)
                return horizontal ? before.x + before.w : 0
            }
            y: {
                var beforeY = splitItemGeom(sep.index)
                return horizontal ? 0 : beforeY.y + beforeY.h
            }
            width: horizontal ? 8 : canvasView.width
            height: horizontal ? canvasView.height : 8
            cursorShape: horizontal ? Qt.SizeHorCursor : Qt.SizeVerCursor

            function splitItemGeom(childIndex) {
                var sizes = canvasView.sizesFor(splitNode)
                var total = (horizontal ? canvasView.width : canvasView.height)
                    - (splitNode.children.length - 1)
                var off = 0
                for (var i = 0; i < childIndex; i++)
                    off += total * sizes[i] + 1
                var s = total * sizes[childIndex]
                return horizontal
                    ? { x: off, y: 0, w: s, h: canvasView.height }
                    : { x: 0, y: off, w: canvasView.width, h: s }
            }

            Rectangle {
                anchors.centerIn: parent
                width: sep.horizontal ? 1 : parent.width
                height: sep.horizontal ? parent.height : 1
                color: sep.pressed ? Theme.primary
                    : (sep.containsMouse ? Theme.line : "transparent")
                Behavior on color { ColorAnimation { duration: Theme.motionFast } }
            }

            property real pressPos
            property real pressBoundary
            property var pressSizes

            onPressed: function(mouse) {
                pressPos = horizontal ? mouse.x : mouse.y
                var before = splitItemGeom(index)
                pressBoundary = horizontal ? before.x + before.w : before.y + before.h
                pressSizes = canvasView.sizesFor(splitNode).slice()
            }
            onPositionChanged: function(mouse) {
                if (!pressed)
                    return
                var total = (horizontal ? canvasView.width : canvasView.height)
                    - (splitNode.children.length - 1)
                var off = 0
                for (var i = 0; i < sep.index; i++)
                    off += total * pressSizes[i] + 1
                var target = pressBoundary + ((horizontal ? mouse.x : mouse.y) - pressPos)
                var a = Math.max(0.12, Math.min(0.88, (target - off) / total))
                var pair = pressSizes.slice()
                pair[sep.index] = a
                pair[sep.index + 1] = pressSizes[sep.index] + pressSizes[index + 1] - a
                if (pair[sep.index + 1] < 0.12) {
                    pair[sep.index + 1] = 0.12
                    pair[sep.index] = pressSizes[sep.index] + pressSizes[index + 1] - 0.12
                }
                canvasView.setOverride(modelData.nid, pair)
            }
            onReleased: {
                canvasView.commitSplitSizes(modelData.nid, canvasView.overrideFor(modelData.nid))
            }
        }
    }

    // ---- SheetHost 投影：sheet 在活动画布中的 frame 矩形与滑动位移 ----
    function findSheetProj(node, x, y, w, h, sheetId) {
        if (node.type === "tabs") {
            var idx = node.sheets.indexOf(sheetId)
            if (idx < 0)
                return null
            var place = idx - ShellStore.activeFor(node.nid)
            return { x: x, y: y, w: w, h: h, place: place }
        }
        var sizes = sizesFor(node)
        for (var i = 0; i < node.children.length; i++) {
            var r = childGeom(node, i, x, y, w, h, sizes)
            var res = findSheetProj(node.children[i], r.x, r.y, r.w, r.h, sheetId)
            if (res)
                return res
        }
        return null
    }

    function projectionFor(sheetId) {
        var cid = ShellStore.sheetContainer[sheetId] || ""
        if (cid !== ShellStore.activeContainerId)
            return { x: 0, y: 0, w: width, h: height, offset: 0, near: false, shown: false }
        var found = findSheetProj(root, 0, 0, width, height, sheetId)
        if (!found)
            return { x: 0, y: 0, w: width, h: height, offset: 0, near: false, shown: false }
        return {
            x: found.x, y: found.y + 38, w: found.w, h: found.h - 38,
            offset: found.place * found.w,
            near: Math.abs(found.place) <= 1, shown: found.place === 0
        }
    }

    // ---- 拖拽指示（由 CanvasDragOverlay 绘制）----
    CanvasDragOverlay {
        anchors.fill: parent
        canvasRef: canvasView
        z: 200
    }

    // ---- 空态 ----
    Column {
        visible: !canvasView.hasContent
        anchors.centerIn: parent
        spacing: 8

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: qsTr("这是一个空容器")
            font.pixelSize: 14
            font.weight: Font.DemiBold
            color: Theme.foreground
        }
        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: qsTr("用页签栏的「+」号创建页面。")
            font.pixelSize: 12
            color: Theme.mutedForeground
        }
        ActionButton {
            visible: ShellStore.activeContainerId !== ""
            anchors.horizontalCenter: parent.horizontalCenter
            label: qsTr("打开 Web 浏览器")
            onActivated: ShellStore.instantiate("web", ShellStore.activeNodeNid)
        }
    }
}

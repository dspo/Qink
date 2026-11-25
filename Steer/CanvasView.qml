pragma ComponentBehavior: Bound
import QtQuick

// 画布：横向分组的分屏布局 + 组间分隔柄；zoom / compact 投影；空态；
// 页签拖拽停靠（bar 插入 / 组内移动 / 边缘分屏）
Item {
    id: canvas

    readonly property int groupCount: ShellStore.groupsModel.count
    readonly property bool compact: width < 600
    readonly property bool zoomed: ShellStore.zoomedGroup >= 0
    property var sizes: []

    // 拖拽中的页签：{ sheetId, fromGi, fromSi, x, y }（x/y 为画布坐标）
    property var drag: null
    // 拖拽经过计算出的落点
    property var dropSpec: null

    onGroupCountChanged: rebuildSizes()
    Component.onCompleted: rebuildSizes()

    function rebuildSizes() {
        var arr = []
        for (var i = 0; i < groupCount; i++) {
            var r = ShellStore.groupsModel.get(i)
            arr.push(r && r.size !== undefined ? r.size : 1.0 / Math.max(1, groupCount))
        }
        sizes = arr
    }

    // ---- 每组几何 ----
    function groupX(i) {
        if (zoomed || compact)
            return 0
        var x = 0
        for (var j = 0; j < i; j++)
            x += groupW(j) + 1
        return x
    }

    function groupW(i) {
        if (zoomed)
            return ShellStore.zoomedGroup === i ? width : 0
        if (compact)
            return i === 0 ? width : 0
        var total = width - (groupCount - 1) * 1
        var s = sizes[i] !== undefined ? sizes[i] : 1.0 / Math.max(1, groupCount)
        return Math.max(0, total * s)
    }

    function groupAt(x) {
        if (zoomed)
            return ShellStore.zoomedGroup
        if (compact)
            return 0
        for (var i = 0; i < groupCount; i++) {
            if (x >= groupX(i) && x < groupX(i) + groupW(i) + 1)
                return i
        }
        return -1
    }

    // 页签宽度：均分、上限 240（组内页签少时不撑满轨道）
    function tabWidthFor(gi, n) {
        var track = groupW(gi) - Theme.swMargin
        var inner = track - 2 * Theme.swContentInset - Theme.swPlus
        var w = Math.max(Theme.swMinTab, (inner - Theme.swGap * Math.max(0, n - 1)) / Math.max(1, n))
        return Math.min(w, 240)
    }

    // 页签条带的起点：数量少时在轨道内水平居中
    function tabOriginFor(gi, n) {
        var track = groupW(gi) - Theme.swMargin
        var inner = track - 2 * Theme.swContentInset - Theme.swPlus
        var total = n * tabWidthFor(gi, n) + Theme.swGap * Math.max(0, n - 1)
        return Theme.swContentInset + Math.max(0, (inner - total) / 2)
    }

    function sheetCountOf(gi) {
        var row = ShellStore.groupsModel.get(gi)
        return row ? JSON.parse(row.sheets).length : 0
    }

    // ---- 拖拽落点计算 ----
    function barIndexAt(gi, x) {
        var n = sheetCountOf(gi)
        var tw = tabWidthFor(gi, n)
        var origin = tabOriginFor(gi, n)
        var rel = x - groupX(gi) - origin
        var slot = tw + Theme.swGap
        var i = Math.floor((rel + Theme.swGap / 2) / slot + 0.5)
        return Math.max(0, Math.min(n, i))
    }

    function computeDrop(x, y) {
        if (x < 0 || y < 0 || x > width || y > height)
            return null
        if (groupCount === 0)
            return null
        var g = groupAt(x)
        if (g < 0)
            return x <= width / 2 ? { mode: "splitBefore", gi: 0 }
                : { mode: "splitAfter", gi: groupCount - 1 }
        if (y < 38)
            return { mode: "bar", gi: g, index: barIndexAt(g, x) }
        var gx = groupX(g)
        var gw = groupW(g)
        var edge = Math.min(28, gw * 0.2)
        if (x - gx < edge)
            return { mode: "splitBefore", gi: g }
        if (gx + gw - x < edge)
            return { mode: "splitAfter", gi: g }
        return { mode: "content", gi: g, index: -1 }
    }

    function performDrop() {
        if (!canvas.drag || !canvas.dropSpec) {
            clearDrag()
            return
        }
        ShellStore.performDrop(canvas.drag.fromGi, canvas.drag.fromSi, canvas.dropSpec)
        rebuildSizes()
        clearDrag()
    }

    function clearDrag() {
        canvas.drag = null
        canvas.dropSpec = null
    }

    // ---- 各组 ----
    Repeater {
        model: canvas.groupCount

        delegate: TabGroup {
            required property int index
            groupIndex: index
            canvasRoot: canvas
            x: canvas.groupX(index)
            width: canvas.groupW(index)
            height: parent ? parent.height : 0
            visible: width > 0
        }
    }

    // ---- 分隔线 ----
    Repeater {
        model: (canvas.zoomed || canvas.compact) ? 0 : Math.max(0, canvas.groupCount - 1)

        delegate: Rectangle {
            required property int index
            x: canvas.groupX(index + 1)
            y: 0
            width: 1
            height: canvas.height
            color: Theme.line
        }
    }

    // ---- 分隔柄（拖拽调宽）----
    Repeater {
        model: (canvas.zoomed || canvas.compact) ? 0 : Math.max(0, canvas.groupCount - 1)

        delegate: MouseArea {
            id: handle
            required property int index
            x: canvas.groupX(index + 1) - 4
            y: 0
            width: 8
            height: canvas.height
            cursorShape: Qt.SizeHorCursor

            Rectangle {
                anchors.centerIn: parent
                width: 4
                height: parent.height
                radius: 2
                color: handle.pressed ? Theme.primary : (handle.containsMouse ? Theme.line : "transparent")
                Behavior on color { ColorAnimation { duration: Theme.motionFast } }
            }

            property real startX
            property real s0
            property real s1

            onPressed: function(mouse) {
                startX = mouse.x + handle.x
                s0 = canvas.sizes[index]
                s1 = canvas.sizes[index + 1]
            }
            onPositionChanged: function(mouse) {
                if (!pressed)
                    return
                var dx = (mouse.x + handle.x - startX) / canvas.width
                var lo = 0.12
                var a = Math.max(lo, Math.min(0.88, s0 + dx))
                var b = s0 + s1 - a
                if (b < lo) {
                    b = lo
                    a = s0 + s1 - b
                }
                canvas.sizes[index] = a
                canvas.sizes[index + 1] = b
                canvas.sizes = canvas.sizes
                ShellStore.groupsModel.setProperty(index, "size", a)
                ShellStore.groupsModel.setProperty(index + 1, "size", b)
            }
        }
    }

    CanvasDragOverlay {
        anchors.fill: parent
        canvasRef: canvas
    }

    // ---- 空态 ----
    Column {
        visible: canvas.groupCount === 0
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
            anchors.horizontalCenter: parent.horizontalCenter
            label: qsTr("打开 Web 浏览器")
            onActivated: ShellStore.instantiate("web", 0)
        }
    }
}

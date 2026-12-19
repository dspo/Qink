pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Window
import Steer

// QuickIdea 编辑器工作区：递归分屏树由 QuickIdeaEditorLayout 持有，panes 按
// 归一化矩形渲染为 QuickIdeaEditorGroup；中缝可拖拽调 ratio，双击复位；tab
// 拖拽支持组内排序、跨 pane 并入与四向 25% 区域拆分。
Item {
    id: root
    objectName: "quickIdeaEditorPane"

    required property QuickIdeaController controller
    readonly property QuickIdeaEditorLayout editorLayout: controller.layout
    readonly property int tabWidth: 164
    readonly property int tabStripHeight: 28
    property bool markdownPreviewVisible: false

    Binding {
        target: root.controller
        property: "markdownPreviewVisible"
        value: root.markdownPreviewVisible
    }

    // 页签拖拽态（root 工作区坐标）
    property string dragDocId: ""
    property string dragFromPane: ""
    property bool dragging: false
    property real dragX: 0
    property real dragY: 0
    property string dropPaneId: ""
    property string dropZone: ""
    property int dropTabIndex: -1
    readonly property bool editorFocused: root.focusInCodeEditor(
        root.Window.activeFocusItem)

    signal contextActivated()

    function focusInCodeEditor(item) {
        let cur = item
        while (cur !== null && cur !== undefined) {
            if (cur.objectName === "quickIdeaCodeEditor") return true
            cur = cur.parent
        }
        return false
    }

    clip: true

    ListModel {
        id: tabScrollModel
    }

    Connections {
        target: root.editorLayout

        function onStructureChanged() { root.pruneTabScrolls() }
    }

    Item {
        id: workspace

        anchors.fill: parent
        clip: true

        Repeater {
            model: root.editorLayout.paneIds

            delegate: QuickIdeaEditorGroup {
                id: paneGroup

                required property string modelData
                paneId: modelData
                controller: root.controller
                tabWidth: root.tabWidth
                tabStripHeight: root.tabStripHeight
                x: root.paneMetric(paneGroup.paneId, "x") * workspace.width
                y: root.paneMetric(paneGroup.paneId, "y") * workspace.height
                width: root.paneMetric(paneGroup.paneId, "w") * workspace.width
                height: root.paneMetric(paneGroup.paneId, "h") * workspace.height
                dragSessionActive: root.dragging
                dropActive: root.dragging
                    && root.dropPaneId === paneGroup.paneId
                dropZone: root.dropPaneId === paneGroup.paneId
                    ? root.dropZone : ""
                dropTabIndex: root.dropTabIndex

                onTabDragStarted: function(docKey, index, sceneX, sceneY) {
                    root.beginTabDrag(docKey, paneGroup.paneId, index, sceneX, sceneY)
                }
                onTabDragMoved: function(sceneX, sceneY) {
                    root.updateTabDrag(sceneX, sceneY)
                }
                onTabDragFinished: root.finishTabDrag()
                onTabDragCancelled: root.cancelTabDrag()
                onTabScrollChanged: function(value) {
                    root.setTabScroll(paneGroup.paneId, value)
                }
                onContextActivated: root.contextActivated()
                onEditorFocusChanged: function(focused) {
                    if (focused) root.contextActivated()
                }
                onToggleMarkdownRequested: root.toggleMarkdownPreview()
            }
        }

        // 分屏中缝：6px 命中区，拖拽实时改 ratio，双击 0.5 复位。模型只跟随结构
        // 变化（splitIds），几何经 geometryRevision 刷新，拖动时不重建 DragHandler。
        Repeater {
            model: root.editorLayout.splitIds

            delegate: Item {
                id: seamRoot
                objectName: "quickIdeaEditorSeam:" + seamRoot.splitId

                required property string modelData
                readonly property string splitId: modelData
                readonly property bool horizontal:
                    root.splitValue(seamRoot.splitId, "orientation") === "h"
                readonly property real splitLeft:
                    root.splitValue(seamRoot.splitId, "x") * workspace.width
                readonly property real splitTop:
                    root.splitValue(seamRoot.splitId, "y") * workspace.height
                readonly property real splitWidth:
                    root.splitValue(seamRoot.splitId, "w") * workspace.width
                readonly property real splitHeight:
                    root.splitValue(seamRoot.splitId, "h") * workspace.height
                readonly property real splitRatio:
                    root.splitValue(seamRoot.splitId, "ratio")

                x: seamRoot.horizontal
                    ? seamRoot.splitLeft + seamRoot.splitWidth * seamRoot.splitRatio - width * 0.5
                    : seamRoot.splitLeft
                y: seamRoot.horizontal
                    ? seamRoot.splitTop
                    : seamRoot.splitTop + seamRoot.splitHeight * seamRoot.splitRatio - height * 0.5
                width: seamRoot.horizontal ? 6 : seamRoot.splitWidth
                height: seamRoot.horizontal ? seamRoot.splitHeight : 6
                z: 30

                Rectangle {
                    anchors.centerIn: parent
                    width: seamRoot.horizontal
                        ? (seamHover.hovered || seamDrag.active ? 2 : 1) : seamRoot.width
                    height: seamRoot.horizontal
                        ? seamRoot.height : (seamHover.hovered || seamDrag.active ? 2 : 1)
                    color: seamHover.hovered || seamDrag.active ? Theme.primary : Theme.line
                }

                HoverHandler {
                    id: seamHover
                    cursorShape: seamRoot.horizontal ? Qt.SplitHCursor : Qt.SplitVCursor
                }

                DragHandler {
                    id: seamDrag
                    target: null
                    acceptedButtons: Qt.LeftButton
                    onCentroidChanged: {
                        if (!active) return
                        const pt = workspace.mapFromItem(
                            null, centroid.scenePosition.x, centroid.scenePosition.y)
                        root.dragSplit(seamRoot.splitId, pt.x, pt.y)
                    }
                }

                TapHandler {
                    acceptedButtons: Qt.LeftButton
                    onDoubleTapped: root.editorLayout.resetSplitRatio(seamRoot.splitId)
                }
            }
        }

        Text {
            anchors.centerIn: parent
            visible: root.editorLayout.paneIds.length === 0
            text: qsTr("从左侧打开文件开始编辑")
            font.pixelSize: Theme.uiSm
            color: Theme.faint
        }

        QuickIdeaMarkdownPreview {
            id: markdownPreview
            anchors.top: parent.top
            anchors.right: parent.right
            anchors.bottom: parent.bottom
            width: Math.min(520, Math.max(300, workspace.width * 0.42))
            visible: root.markdownPreviewVisible
                     && root.controller.markdown.blocks.length > 0
            z: 150
            controller: root.controller
        }

        QuickIdeaDiffViewer {
            anchors.fill: parent
            visible: root.controller.git.diffVisible
            z: 200
            controller: root.controller
        }
    }

    // 拖拽幽灵
    Rectangle {
        visible: root.dragging
        x: Math.min(root.width - width - 4, root.dragX + 12)
        y: Math.min(root.height - height - 4, root.dragY + 10)
        width: ghostRow.implicitWidth + 18
        height: 26
        radius: Theme.radiusSmall
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor
        z: 300

        Row {
            id: ghostRow
            anchors.centerIn: parent
            spacing: Theme.space3

            QuickIdeaFileIcon {
                anchors.verticalCenter: parent.verticalCenter
                iconType: root.controller.iconTypeFor(
                    root.controller.documentInfo(root.dragDocId).name, false)
                size: 12
            }
            Text {
                anchors.verticalCenter: parent.verticalCenter
                text: root.controller.documentInfo(root.dragDocId).name
                font.pixelSize: Theme.uiXs
                color: Theme.foreground
            }
        }
    }

    function openFind(replace) {
        root.controller.openFind(replace)
    }

    function toggleMarkdownPreview() {
        root.markdownPreviewVisible = !root.markdownPreviewVisible
    }

    function paneMetric(paneId, key) {
        const rects = root.editorLayout.paneRects
        for (let i = 0; i < rects.length; ++i) {
            if (rects[i].paneId === paneId) return rects[i][key]
        }
        return 0
    }

    function splitValue(splitId, key) {
        // 先读取 geometryRevision 建立 QML 绑定依赖：splitGeometry 是 C++ Q_INVOKABLE，
        // 调用本身不会让绑定跟踪底层几何变化（拖动/复位中缝后需重新求值）。
        if (root.editorLayout.geometryRevision < 0) return 0
        const info = root.editorLayout.splitGeometry(splitId)
        return info[key] !== undefined ? info[key] : 0
    }

    function clampSplitRatio(split, raw) {
        const span = split.orientation === "h"
            ? split.w * workspace.width : split.h * workspace.height
        const minSpan = split.orientation === "h" ? 160 : 120
        if (span <= minSpan * 2) return 0.5
        return Math.max(minSpan / span, Math.min(1 - minSpan / span, raw))
    }

    function dragSplit(splitId, x, y) {
        const split = root.editorLayout.splitGeometry(splitId)
        if (split.splitId === undefined) return
        const raw = split.orientation === "h"
            ? (x - split.x * workspace.width) / (split.w * workspace.width)
            : (y - split.y * workspace.height) / (split.h * workspace.height)
        root.editorLayout.setSplitRatio(splitId,
            root.clampSplitRatio(split, raw))
    }

    function pruneTabScrolls() {
        const ids = root.editorLayout.paneIds
        for (let i = tabScrollModel.count - 1; i >= 0; --i) {
            if (ids.indexOf(tabScrollModel.get(i).paneId) < 0)
                tabScrollModel.remove(i)
        }
    }

    function setTabScroll(paneId, scrollX) {
        for (let i = 0; i < tabScrollModel.count; ++i) {
            if (tabScrollModel.get(i).paneId === paneId) {
                tabScrollModel.setProperty(i, "scrollX", scrollX)
                return
            }
        }
        tabScrollModel.append({ paneId: paneId, scrollX: scrollX })
    }

    function tabScrollFor(paneId) {
        for (let i = 0; i < tabScrollModel.count; ++i) {
            if (tabScrollModel.get(i).paneId === paneId) return tabScrollModel.get(i).scrollX
        }
        return 0
    }

    function rectContains(r, x, y) {
        const px = r.x * root.width
        const py = r.y * root.height
        return x >= px && x <= px + r.w * root.width
            && y >= py && y <= py + r.h * root.height
    }

    function paneAt(x, y) {
        const rects = root.editorLayout.paneRects
        for (let i = rects.length - 1; i >= 0; --i) {
            if (root.rectContains(rects[i], x, y)) return rects[i]
        }
        return null
    }

    function dropEdge(pane, lx, ly) {
        const ex = pane.w * root.width * 0.25
        const ey = (pane.h * root.height - root.tabStripHeight) * 0.25
        if (lx < ex) return "left"
        if (pane.w * root.width - lx < ex) return "right"
        if (ly - root.tabStripHeight < ey) return "top"
        if (pane.h * root.height - ly < ey) return "bottom"
        return "center"
    }

    function dropForPane(pane, x, y) {
        const lx = x - pane.x * root.width
        const ly = y - pane.y * root.height
        if (ly <= root.tabStripHeight) return "tabs"
        return root.dropEdge(pane, lx, ly)
    }

    function tabSlotFor(pane, lx) {
        const tabs = root.paneTabs(pane.paneId)
        const raw = Math.round((lx + root.tabScrollFor(pane.paneId)) / root.tabWidth)
        return Math.max(0, Math.min(tabs.length, raw))
    }

    function paneTabs(paneId) {
        const panes = root.editorLayout.panes
        for (let i = 0; i < panes.length; ++i) {
            if (panes[i].paneId === paneId) return panes[i].tabs || []
        }
        return []
    }

    function beginTabDrag(docKey, paneId, index, sceneX, sceneY) {
        root.dragDocId = docKey
        root.dragFromPane = paneId
        root.dragging = true
        root.updateTabDrag(sceneX, sceneY)
    }

    function updateTabDrag(sceneX, sceneY) {
        const pt = root.mapFromItem(null, sceneX, sceneY)
        root.dragX = pt.x
        root.dragY = pt.y
        const pane = root.paneAt(pt.x, pt.y)
        root.dropPaneId = pane === null ? "" : pane.paneId
        root.dropZone = pane === null ? "none" : root.dropForPane(pane, pt.x, pt.y)
        root.dropTabIndex = root.dropZone === "tabs" && pane !== null
            ? root.tabSlotFor(pane, pt.x - pane.x * root.width) : -1
    }

    function cancelTabDrag() {
        root.dragging = false
        root.dragDocId = ""
        root.dragFromPane = ""
        root.dropPaneId = ""
        root.dropZone = ""
        root.dropTabIndex = -1
    }

    function applyTabDrop(edge) {
        if (edge) {
            root.editorLayout.dropOnEdge(root.dragDocId, root.dragFromPane,
                root.dropPaneId, root.dropZone)
        } else {
            root.editorLayout.dropOnPane(root.dragDocId, root.dragFromPane,
                root.dropPaneId, root.dropZone === "tabs"
                    ? root.dropTabIndex : -1)
        }
    }

    function finishTabDrag() {
        const zone = root.dropZone
        if (root.dropPaneId === "") return root.cancelTabDrag()
        if (zone === "center" && root.dropPaneId === root.dragFromPane)
            return root.cancelTabDrag()
        root.applyTabDrop(["left", "right", "top", "bottom"].indexOf(zone) >= 0)
        root.cancelTabDrag()
    }
}

pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Shapes
import Steer
import "mermaid-parse.js" as MermaidParse
import "mermaid-layout.js" as MermaidLayout

// 纯 Qt Quick 的 mermaid flowchart 渲染器（无 WebEngine；P2 泳道，来源
// pr_qml_ui_lab lab/mermaid 6 用例验收版生产化移植）。解析与布局在 JS 中
// 完成，这里只做测量与绘制。全语法（sequence/gantt 等）走独立 QuickJS
// 服务（wave2），本块对不支持图类型降级徽标 + 原文。
Item {
    id: root

    property string source: ""
    property bool dark: true
    // 超过该宽度时整体等比缩放（Shapes 为矢量，缩放无损）；0 表示不限制。
    property real maxLayoutWidth: 0

    readonly property int padding: 16
    readonly property color backgroundColor: dark ? "#1b1b1f" : "#ffffff"
    readonly property color insetColor: dark ? "#101013" : "#f7f7f9"
    readonly property color nodeColor: dark ? "#202024" : "#f6f6f8"
    readonly property color nodeBorderColor: dark ? "#34343c" : "#d6d6dd"
    readonly property color foregroundColor: dark ? "#e8e8ea" : "#000000"
    readonly property color mutedForegroundColor: dark ? "#a0a0a8" : "#66666b"
    readonly property color borderColor: dark ? "#2d2d33" : "#dedee3"
    readonly property color edgeColor: dark ? "#8a8a95" : "#6f6f78"
    readonly property color labelBackgroundColor: dark ? "#1b1b1f" : "#ffffff"
    readonly property color warnColor: dark ? "#ffb547" : "#b26a00"
    readonly property color codeColor: dark ? "#d9dde3" : "#41424a"

    property var parsedData: null
    property var layoutData: null
    property bool ready: false

    readonly property var diagnostics: parsedData !== null ? parsedData.ignored : []
    readonly property bool hasDiagram: parsedData !== null && parsedData.ok === true && layoutData !== null
    readonly property string fallbackBadge: parsedData !== null && parsedData.reason === "unsupported-type"
        ? qsTr("暂不支持的图类型")
        : qsTr("解析失败")

    readonly property real fitScale: {
        if (!hasDiagram || maxLayoutWidth <= 0)
            return 1
        const available = maxLayoutWidth - padding * 2
        if (available <= 0)
            return 1
        return Math.min(1, available / layoutData.width)
    }

    implicitWidth: hasDiagram
        ? Math.ceil(layoutData.width * fitScale + padding * 2)
        : (maxLayoutWidth > 0 ? maxLayoutWidth : 420)
    implicitHeight: hasDiagram
        ? Math.ceil(layoutData.height * fitScale + padding * 2)
        : fallbackColumn.implicitHeight + padding * 2

    function measureText(metrics, text) {
        metrics.text = text
        return { w: Math.ceil(metrics.advanceWidth), h: Math.ceil(metrics.height) }
    }

    function relayout() {
        const parsed = MermaidParse.parse(root.source)
        root.parsedData = parsed
        if (!parsed.ok) {
            root.layoutData = null
            return
        }
        const nodeSizes = {}
        for (let i = 0; i < parsed.nodes.length; i++) {
            const node = parsed.nodes[i]
            nodeSizes[node.id] = measureText(nodeMetrics, node.label)
        }
        const labelSizes = []
        for (let i = 0; i < parsed.edges.length; i++) {
            const label = parsed.edges[i].label
            labelSizes.push(label === "" ? { w: 0, h: 0 } : measureText(labelMetrics, label))
        }
        root.layoutData = MermaidLayout.layout(parsed, nodeSizes, labelSizes)
    }

    function toPoints(list) {
        const points = []
        for (let i = 0; i < list.length; i++)
            points.push(Qt.point(list[i].x, list[i].y))
        return points
    }

    onSourceChanged: {
        if (root.ready)
            root.relayout()
    }

    Component.onCompleted: {
        root.ready = true
        root.relayout()
    }

    TextMetrics {
        id: nodeMetrics
        font.pixelSize: 13
    }

    TextMetrics {
        id: labelMetrics
        font.pixelSize: 11
    }

    Rectangle {
        id: card
        anchors.fill: parent
        radius: Theme.radiusCard
        color: root.backgroundColor
        border.width: 1
        border.color: root.borderColor
    }

    Item {
        id: contentArea
        visible: root.hasDiagram
        x: root.padding
        y: root.padding
        width: Math.max(0, root.width - root.padding * 2)
        height: Math.max(0, root.height - root.padding * 2)

        Item {
            id: diagram
            width: root.hasDiagram ? root.layoutData.width : 0
            height: root.hasDiagram ? root.layoutData.height : 0
            scale: root.fitScale
            transformOrigin: Item.TopLeft
            x: (contentArea.width - width * scale) / 2
            y: 0

            // 先画边，再画节点，最后画边标签（标签压线但可读）。
            Repeater {
                model: root.hasDiagram ? root.layoutData.edges : []
                delegate: Shape {
                    id: edgeShape
                    required property var modelData
                    width: diagram.width
                    height: diagram.height
                    antialiasing: true

                    ShapePath {
                        strokeColor: root.edgeColor
                        strokeWidth: edgeShape.modelData.style === "thick" ? 2.4 : 1.4
                        fillColor: "transparent"
                        strokeStyle: edgeShape.modelData.style === "dotted" ? ShapePath.DashLine : ShapePath.SolidLine
                        dashPattern: [4, 3]
                        capStyle: ShapePath.RoundCap
                        joinStyle: ShapePath.RoundJoin
                        PathPolyline {
                            path: root.toPoints(edgeShape.modelData.points)
                        }
                    }
                    ShapePath {
                        strokeColor: "transparent"
                        fillColor: edgeShape.modelData.arrowPoints.length > 0 ? root.edgeColor : "transparent"
                        PathPolyline {
                            path: root.toPoints(edgeShape.modelData.arrowPoints)
                        }
                    }
                }
            }

            Repeater {
                model: root.hasDiagram ? root.layoutData.nodes : []
                delegate: Item {
                    id: nodeItem
                    required property var modelData
                    x: nodeItem.modelData.x
                    y: nodeItem.modelData.y
                    width: nodeItem.modelData.w
                    height: nodeItem.modelData.h

                    Rectangle {
                        anchors.fill: parent
                        visible: nodeItem.modelData.shape !== "diamond"
                        radius: nodeItem.modelData.shape === "stadium" || nodeItem.modelData.shape === "circle"
                            ? height / 2
                            : nodeItem.modelData.shape === "round" ? 8 : 4
                        color: root.nodeColor
                        border.width: 1
                        border.color: root.nodeBorderColor
                    }

                    Shape {
                        anchors.fill: parent
                        visible: nodeItem.modelData.shape === "diamond"
                        antialiasing: true
                        ShapePath {
                            strokeColor: root.nodeBorderColor
                            strokeWidth: 1
                            fillColor: root.nodeColor
                            PathMove { x: nodeItem.modelData.w / 2; y: 0.5 }
                            PathLine { x: nodeItem.modelData.w - 0.5; y: nodeItem.modelData.h / 2 }
                            PathLine { x: nodeItem.modelData.w / 2; y: nodeItem.modelData.h - 0.5 }
                            PathLine { x: 0.5; y: nodeItem.modelData.h / 2 }
                            PathLine { x: nodeItem.modelData.w / 2; y: 0.5 }
                        }
                    }

                    Text {
                        anchors.fill: parent
                        anchors.margins: 4
                        text: nodeItem.modelData.label
                        color: root.foregroundColor
                        font.pixelSize: 13
                        horizontalAlignment: Text.AlignHCenter
                        verticalAlignment: Text.AlignVCenter
                        textFormat: Text.PlainText
                        wrapMode: Text.NoWrap
                    }
                }
            }

            Repeater {
                model: root.hasDiagram ? root.layoutData.edges : []
                delegate: Item {
                    id: labelItem
                    required property var modelData
                    visible: labelItem.modelData.label !== ""
                    x: labelItem.modelData.labelX - labelItem.modelData.labelW / 2
                    y: labelItem.modelData.labelY - labelItem.modelData.labelH / 2
                    width: labelItem.modelData.labelW
                    height: labelItem.modelData.labelH

                    Rectangle {
                        anchors.fill: parent
                        radius: 4
                        color: root.labelBackgroundColor
                        border.width: 1
                        border.color: root.borderColor
                    }
                    Text {
                        anchors.fill: parent
                        text: labelItem.modelData.label
                        color: root.mutedForegroundColor
                        font.pixelSize: 11
                        horizontalAlignment: Text.AlignHCenter
                        verticalAlignment: Text.AlignVCenter
                        textFormat: Text.PlainText
                    }
                }
            }
        }
    }

    Column {
        id: fallbackColumn
        visible: !root.hasDiagram
        x: root.padding
        y: root.padding
        width: Math.max(0, root.width - root.padding * 2)
        spacing: 10

        Rectangle {
            width: fallbackBadgeText.implicitWidth + 20
            height: 24
            radius: 12
            color: "transparent"
            border.width: 1
            border.color: root.warnColor

            Text {
                id: fallbackBadgeText
                anchors.centerIn: parent
                text: root.fallbackBadge
                color: root.warnColor
                font.pixelSize: 11
                font.weight: Font.Medium
            }
        }

        Text {
            width: parent.width
            visible: root.parsedData !== null && root.parsedData.detail !== ""
            text: root.parsedData !== null ? root.parsedData.detail : ""
            color: root.mutedForegroundColor
            font.pixelSize: 12
            wrapMode: Text.Wrap
            textFormat: Text.PlainText
        }

        Rectangle {
            width: parent.width
            height: fallbackCodeText.implicitHeight + 20
            radius: 8
            color: root.insetColor
            border.width: 1
            border.color: root.borderColor

            Text {
                id: fallbackCodeText
                anchors.fill: parent
                anchors.margins: 10
                text: root.source
                color: root.codeColor
                font.family: Theme.monoFont
                font.pixelSize: 12
                wrapMode: Text.WrapAnywhere
                textFormat: Text.PlainText
            }
        }
    }
}
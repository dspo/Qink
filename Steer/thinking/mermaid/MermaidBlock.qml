pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Shapes
import Steer
import "mermaid-parse.js" as MermaidParse
import "mermaid-layout.js" as MermaidLayout

// mermaid 混合分派块（P2 wave2 泳道 Q）：flowchart/graph 子集走自研
// Shapes（矢量、主题原生），其余图类型走 MermaidService 全语法 SVG
// （进程内独立 quickjs-ng；按 source hash 缓存；Image sourceSize 2x）。
// 服务失败或图类型不支持时降级徽标 + 原文。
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

    // 混合分派：flowchart/graph 自研，其余交服务
    readonly property bool nativeFlowchart: {
        const kind = MermaidService.kind(root.source)
        return kind === "flowchart" || kind === ""
    }
    readonly property bool serviceMode: !root.nativeFlowchart

    property var parsedData: null
    property var layoutData: null
    property bool ready: false

    // 服务态：pending 占位 / 成功 SVG / 失败降级
    property int serviceRequestId: 0
    property bool servicePending: false
    property url serviceSvgUrl: ""
    property string serviceError: ""
    property size serviceSize: Qt.size(0, 0)

    readonly property var diagnostics: parsedData !== null ? parsedData.ignored : []
    readonly property bool hasDiagram: !root.serviceMode
        && parsedData !== null && parsedData.ok === true && layoutData !== null
    readonly property bool serviceHasSvg: root.serviceMode
        && root.serviceSvgUrl !== "" && root.serviceError === ""
    readonly property string fallbackBadge: root.serviceMode
        ? (root.serviceError !== "" ? qsTr("全语法渲染失败") : qsTr("暂不支持的图类型"))
        : (parsedData !== null && parsedData.reason === "unsupported-type"
           ? qsTr("暂不支持的图类型") : qsTr("解析失败"))

    readonly property real fitScale: {
        if (root.serviceMode) {
            if (root.serviceSize.width <= 0 || maxLayoutWidth <= 0)
                return 1
            return Math.min(1, (maxLayoutWidth - padding * 2) / root.serviceSize.width)
        }
        if (!hasDiagram || maxLayoutWidth <= 0)
            return 1
        const available = maxLayoutWidth - padding * 2
        if (available <= 0)
            return 1
        return Math.min(1, available / layoutData.width)
    }

    implicitWidth: root.serviceMode
        ? (root.serviceHasSvg
           ? Math.ceil(root.serviceSize.width * root.fitScale + padding * 2)
           : (maxLayoutWidth > 0 ? maxLayoutWidth : 420))
        : (hasDiagram
           ? Math.ceil(layoutData.width * fitScale + padding * 2)
           : (maxLayoutWidth > 0 ? maxLayoutWidth : 420))
    implicitHeight: root.serviceMode
        ? (root.serviceHasSvg
           ? Math.ceil(root.serviceSize.height * root.fitScale + padding * 2)
           : Math.max(120, fallbackColumn.implicitHeight + padding * 2))
        : (hasDiagram
           ? Math.ceil(layoutData.height * fitScale + padding * 2)
           : fallbackColumn.implicitHeight + padding * 2)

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

    function requestServiceRender() {
        if (!root.serviceMode)
            return
        root.serviceRequestId = MermaidService.render(root.source, root.dark)
        root.servicePending = true
        root.serviceSvgUrl = ""
        root.serviceError = ""
    }

    onServiceRequestIdChanged: {
        if (root.serviceRequestId > 0)
            root.servicePending = true
    }

    Connections {
        target: MermaidService

        function onRendered(requestId, svgPath, width, height, cached, renderMs, flattenMs, error) {
            if (requestId !== root.serviceRequestId)
                return
            root.servicePending = false
            root.serviceError = error
            if (error === "") {
                root.serviceSvgUrl = svgPath
                root.serviceSize = Qt.size(width, height)
            } else {
                root.serviceSvgUrl = ""
            }
        }
    }

    onSourceChanged: {
        if (!root.ready)
            return
        if (root.serviceMode) {
            root.relayout()
            root.requestServiceRender()
        } else {
            root.relayout()
        }
    }

    onDarkChanged: if (root.ready && root.serviceMode) root.requestServiceRender()

    Component.onCompleted: {
        root.ready = true
        root.relayout()
        if (root.serviceMode)
            root.requestServiceRender()
    }

    TextMetrics {
        id: nodeMetrics
        font.pixelSize: 13
    }

    TextMetrics {
        id: labelMetrics
        font.pixelSize: 11
    }

    function toPoints(list) {
        const points = []
        for (let i = 0; i < list.length; i++)
            points.push(Qt.point(list[i].x, list[i].y))
        return points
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

    // 服务 SVG（全语法）：Image sourceSize 2x 抗 hidpi 模糊
    Item {
        id: serviceArea
        visible: root.serviceHasSvg
        x: root.padding
        y: root.padding
        width: Math.max(0, root.width - root.padding * 2)
        height: Math.max(0, root.height - root.padding * 2)

        Image {
            anchors.horizontalCenter: parent.horizontalCenter
            y: 0
            width: root.serviceSize.width > 0
                ? Math.min(root.serviceSize.width * root.fitScale, serviceArea.width)
                : 0
            height: root.serviceSize.height > 0
                ? root.serviceSize.height * (width / root.serviceSize.width)
                : 0
            source: root.serviceSvgUrl
            sourceSize: root.serviceSize.width > 0
                ? Qt.size(root.serviceSize.width * 2, root.serviceSize.height * 2)
                : Qt.size(0, 0)
            fillMode: Image.PreserveAspectFit
            mipmap: true
            cache: false
            asynchronous: true
        }
    }

    // 服务 pending 占位（首载 happy-dom + mermaid 期间）
    Item {
        id: servicePendingArea
        visible: root.serviceMode && root.servicePending && !root.serviceHasSvg
        anchors.fill: parent

        Row {
            anchors.centerIn: parent
            spacing: 8

            Rectangle {
                id: spinner

                anchors.verticalCenter: parent.verticalCenter
                width: 14
                height: 14
                radius: 7
                color: "transparent"
                border.width: 2
                border.color: root.edgeColor

                RotationAnimation on rotation {
                    from: 0
                    to: 360
                    duration: 900
                    loops: Animation.Infinite
                    running: servicePendingArea.visible
                }
            }
            Text {
                anchors.verticalCenter: parent.verticalCenter
                text: qsTr("图表渲染中…")
                color: root.mutedForegroundColor
                font.pixelSize: 12
            }
        }
    }

    Column {
        id: fallbackColumn
        visible: !root.hasDiagram && !root.serviceHasSvg
            && !(root.serviceMode && root.servicePending)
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
            readonly property string serviceDetail: root.serviceMode && root.serviceError !== ""
                ? root.serviceError : ""
            readonly property string parseDetail: root.parsedData !== null ? root.parsedData.detail : ""
            visible: serviceDetail !== "" || (!root.serviceMode && parseDetail !== "")
            text: serviceDetail !== "" ? serviceDetail : parseDetail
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
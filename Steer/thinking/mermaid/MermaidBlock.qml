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
    readonly property color backgroundColor: Theme.card
    readonly property color insetColor: Theme.inset
    readonly property color nodeColor: Theme.raised
    readonly property color nodeBorderColor: Theme.borderColor
    readonly property color foregroundColor: Theme.foreground
    readonly property color mutedForegroundColor: Theme.mutedForeground
    readonly property color borderColor: Theme.borderColor
    readonly property color edgeColor: Theme.faint
    readonly property color labelBackgroundColor: Theme.card
    readonly property color warnColor: Theme.warn
    readonly property color codeColor: Theme.code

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

    readonly property var diagnostics: parsedData !== null && parsedData.ignored ? parsedData.ignored : []
    readonly property bool hasDiagram: !root.serviceMode
        && parsedData !== null && parsedData.ok === true && layoutData !== null
    readonly property bool serviceHasSvg: root.serviceMode
        && root.serviceSvgUrl !== "" && root.serviceError === ""
    readonly property string fallbackBadge: root.serviceMode
        ? (root.serviceError !== "" ? qsTr("全语法渲染失败") : qsTr("暂不支持的图类型"))
        : (parsedData !== null && parsedData.reason === "unsupported-type"
           ? qsTr("暂不支持的图类型") : qsTr("解析失败"))
    // 解析非致命忽略项摘要（D-303 接降级区 detail）：解析失败且有 ignored
    // 记录时随 detail 一并呈现（成功态降级区隐藏，不重复提示）
    readonly property string ignoredSummary: {
        if (root.serviceMode || parsedData === null || parsedData.ok === true)
            return ""
        const items = root.diagnostics
        if (items.length === 0)
            return ""
        const parts = []
        const shown = Math.min(items.length, 3)
        for (let i = 0; i < shown; i++)
            parts.push(items[i].kind + ": " + items[i].detail)
        if (items.length > shown)
            parts.push(qsTr("…等 %1 条").arg(items.length))
        return parts.join("；")
    }

    readonly property real fitScale: {
        if (root.serviceMode) {
            if (root.serviceSize.width <= 0 || root.maxLayoutWidth <= 0)
                return 1
            return Math.min(1, (root.maxLayoutWidth - root.padding * 2) / root.serviceSize.width)
        }
        if (!root.hasDiagram || root.maxLayoutWidth <= 0)
            return 1
        const available = root.maxLayoutWidth - root.padding * 2
        if (available <= 0)
            return 1
        return Math.min(1, available / root.layoutData.width)
    }

    implicitWidth: root.serviceMode
        ? (root.serviceHasSvg
           ? Math.ceil(root.serviceSize.width * root.fitScale + root.padding * 2)
           : (root.maxLayoutWidth > 0 ? root.maxLayoutWidth : 420))
        : (root.hasDiagram
           ? Math.ceil(root.layoutData.width * root.fitScale + root.padding * 2)
           : (root.maxLayoutWidth > 0 ? root.maxLayoutWidth : 420))
    implicitHeight: root.serviceMode
        ? (root.serviceHasSvg
           ? Math.ceil(root.serviceSize.height * root.fitScale + root.padding * 2)
           : Math.max(120, fallbackColumn.implicitHeight + root.padding * 2))
        : (root.hasDiagram
           ? Math.ceil(root.layoutData.height * root.fitScale + root.padding * 2)
           : fallbackColumn.implicitHeight + root.padding * 2)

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

    // 请求服务渲染（D-302 stale-while-revalidate）：主题切换传 keepStale=true
    // 保留旧 SVG（压暗呈现）直至新图落位或失败，图块不坍缩；换源走默认清空
    function requestServiceRender(keepStale) {
        if (!root.serviceMode)
            return
        root.serviceRequestId = MermaidService.render(root.source, root.dark)
        root.servicePending = true
        root.serviceError = ""
        if (keepStale !== true)
            root.serviceSvgUrl = ""
    }

    // ORD-1：信号处理器置于子件（Connections/TextMetrics/可视子件）之前
    onServiceRequestIdChanged: {
        if (root.serviceRequestId > 0)
            root.servicePending = true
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

    onDarkChanged: if (root.ready && root.serviceMode) root.requestServiceRender(true)

    Component.onCompleted: {
        root.ready = true
        root.relayout()
        if (root.serviceMode)
            root.requestServiceRender()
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

    TextMetrics {
        id: nodeMetrics
        font.pixelSize: Theme.uiBase
    }

    TextMetrics {
        id: labelMetrics
        font.pixelSize: Theme.uiXs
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
                        anchors.margins: Theme.space2
                        text: nodeItem.modelData.label
                        color: root.foregroundColor
                        font.pixelSize: Theme.uiBase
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
                        radius: Theme.radiusSmall
                        color: root.labelBackgroundColor
                        border.width: 1
                        border.color: root.borderColor
                    }
                    Text {
                        anchors.fill: parent
                        text: labelItem.modelData.label
                        color: root.mutedForegroundColor
                        font.pixelSize: Theme.uiXs
                        horizontalAlignment: Text.AlignHCenter
                        verticalAlignment: Text.AlignVCenter
                        textFormat: Text.PlainText
                    }
                }
            }
        }
    }

    // 服务 SVG（全语法）：sourceSize 按显示宽 2 倍率取栅格密度，最长边硬上限
    // 4096（I-308：超大图防显存尖峰）；主题重渲（SWR）期间旧图压暗保留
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
            opacity: root.servicePending ? 0.45 : 1.0
            source: root.serviceSvgUrl
            sourceSize: {
                if (root.serviceSize.width <= 0 || root.serviceSize.height <= 0)
                    return Qt.size(0, 0)
                // 显示宽 2 倍起步（抗 hidpi 模糊），天然尺寸以下不缩栅格
                const targetWidth = Math.max(width * 2, root.serviceSize.width)
                let scale = targetWidth / root.serviceSize.width
                const maxSide = Math.max(root.serviceSize.width, root.serviceSize.height) * scale
                if (maxSide > 4096)
                    scale *= 4096 / maxSide
                return Qt.size(Math.max(1, Math.round(root.serviceSize.width * scale)),
                               Math.max(1, Math.round(root.serviceSize.height * scale)))
            }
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
            spacing: Theme.space4

            Rectangle {
                id: spinner

                // PRF-1 余量注记：透明底 + 2px 描边的环形 spinner——描边即
                // 可见墨迹，Item 无 border 能力，Rectangle 是承重件
                anchors.verticalCenter: parent.verticalCenter
                width: 14
                height: 14
                radius: Theme.radiusFull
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
                font.pixelSize: Theme.uiSm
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
        spacing: Theme.space5

        Rectangle {
            // PRF-1 余量注记：透明底 + warn 描边的降级徽标 chip——描边即可见
            // 墨迹，Item 无 border 能力，Rectangle 是承重件
            width: fallbackBadgeText.implicitWidth + 20
            height: 24
            radius: Theme.radiusCard
            color: "transparent"
            border.width: 1
            border.color: root.warnColor

            Text {
                id: fallbackBadgeText
                anchors.centerIn: parent
                text: root.fallbackBadge
                color: root.warnColor
                font.pixelSize: Theme.uiXs
                font.weight: Theme.weightMedium
            }
        }

        Text {
            width: parent.width
            readonly property string serviceDetail: root.serviceMode && root.serviceError !== ""
                ? root.serviceError : ""
            readonly property string parseDetail: root.parsedData !== null ? root.parsedData.detail : ""
            readonly property string detailLine: serviceDetail !== "" ? serviceDetail
                : parseDetail !== "" ? parseDetail : root.ignoredSummary
            readonly property string diagnosticsSuffix: parseDetail !== "" && root.ignoredSummary !== ""
                ? "\n" + root.ignoredSummary : ""
            visible: detailLine !== ""
            text: detailLine + diagnosticsSuffix
            color: root.mutedForegroundColor
            font.pixelSize: Theme.uiSm
            wrapMode: Text.Wrap
            textFormat: Text.PlainText
        }

        Rectangle {
            width: parent.width
            height: fallbackCodeText.implicitHeight + 20
            radius: Theme.radiusControl
            color: root.insetColor
            border.width: 1
            border.color: root.borderColor

            Text {
                id: fallbackCodeText
                anchors.fill: parent
                anchors.margins: Theme.space5
                text: root.source
                color: root.codeColor
                font.family: Theme.monoFont
                font.pixelSize: Theme.uiSm
                wrapMode: Text.WrapAnywhere
                textFormat: Text.PlainText
            }
        }
    }
}
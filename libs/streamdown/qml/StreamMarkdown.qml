pragma ComponentBehavior: Bound
import QtQuick
import StreamDown

// Standalone streaming Markdown container over a StreamDocument model.
// Host apps inject concrete block components (theme / QuickTex / code card /
// fence registry) through the Component properties.
Item {
    id: root

    property StreamDocument document: StreamDocument {}
    property Component textComponent: null
    property Component codeComponent: null
    property Component mathComponent: null
    // ```mermaid fence renderer (see StreamBlockView.mermaidComponent).
    property Component mermaidComponent: null
    // ```svg fence renderer (see StreamBlockView.svgComponent).
    property Component svgComponent: null
    property bool selectable: false
    property QtObject selectionController: null
    property color foreground: "black"
    property string fontFamily: ""
    property real pixelSize: 15
    property real lineHeightFactor: 1.6
    property bool dark: false
    property string rowId: ""
    property int startIndex: 0
    property real blockSpacing: 6
    property real viewportTop: 0
    property real viewportHeight: 0
    readonly property bool windowed: viewportHeight > 0 && startIndex === 0
    signal compensate(real delta)
    function updateRange() {
        if (windowed) range.view(viewportTop, viewportHeight, blockSpacing, pixelSize * lineHeightFactor)
    }
    StreamBlockWindow {
        id: range
        document: root.windowed ? root.document : null
        onCompensate: delta => root.compensate(delta)
    }
    onViewportTopChanged: root.updateRange()
    onViewportHeightChanged: root.updateRange()
    onBlockSpacingChanged: root.updateRange()
    onPixelSizeChanged: root.updateRange()
    onLineHeightFactorChanged: root.updateRange()
    Component.onCompleted: updateRange()
    // 富文本默认样式表：逐块透传给宿主文本件
    property string richTextStyle: ""

    implicitWidth: column.implicitWidth
    implicitHeight: windowed ? range.extent : column.implicitHeight

    Column {
        id: column
        y: root.windowed ? range.offset : 0
        width: parent.width
        spacing: root.blockSpacing

        Repeater {
            model: root.windowed ? range : root.document

            Item {
                id: blockGate

                required property int blockRow
                required property int kind
                required property string html
                required property string source
                required property string text
                required property string language
                required property bool hasMath
                required property int status
                required property bool streaming
                required property bool plainTextOnly
                required property int headingLevel
                required property string blockId

                width: column.width
                visible: blockRow >= root.startIndex
                height: visible ? blockView.implicitHeight : 0
                property bool mounted: false
                function measure() {
                    if (mounted && root.windowed) range.measure(blockRow, height)
                }
                onHeightChanged: measure()
                Component.onCompleted: { mounted = true; measure() }

                StreamBlockView {
                    id: blockView

                    width: blockGate.width
                    kind: blockGate.kind
                    html: blockGate.html
                    source: blockGate.source
                    text: blockGate.text
                    language: blockGate.language
                    hasMath: blockGate.hasMath
                    status: blockGate.status
                    streaming: blockGate.streaming
                    plainTextOnly: blockGate.plainTextOnly
                    headingLevel: blockGate.headingLevel
                    blockId: root.rowId !== ""
                        ? root.rowId + ":" + blockGate.blockRow : blockGate.blockId
                    rowId: root.rowId
                    selectable: root.selectable
                    foreground: root.foreground
                    fontFamily: root.fontFamily
                    pixelSize: root.pixelSize
                    lineHeightFactor: root.lineHeightFactor
                    dark: root.dark
                    selectionController: root.selectionController
                    richTextStyle: root.richTextStyle
                    textComponent: root.textComponent
                    codeComponent: root.codeComponent
                    mathComponent: root.mathComponent
                    mermaidComponent: root.mermaidComponent
                    svgComponent: root.svgComponent
                }
            }
        }
    }
}

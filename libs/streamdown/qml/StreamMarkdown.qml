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

    implicitWidth: column.implicitWidth
    implicitHeight: column.implicitHeight

    Column {
        id: column
        width: parent.width
        spacing: root.blockSpacing

        Repeater {
            model: root.document

            Item {
                id: blockGate

                required property int index
                required property int kind
                required property string html
                required property string text
                required property string language
                required property bool hasMath
                required property int status
                required property bool streaming
                required property bool plainTextOnly
                required property int headingLevel
                required property string blockId

                width: column.width
                visible: index >= root.startIndex
                height: visible ? blockView.implicitHeight : 0

                StreamBlockView {
                    id: blockView

                    width: blockGate.width
                    kind: blockGate.kind
                    html: blockGate.html
                    text: blockGate.text
                    language: blockGate.language
                    hasMath: blockGate.hasMath
                    status: blockGate.status
                    streaming: blockGate.streaming
                    plainTextOnly: blockGate.plainTextOnly
                    headingLevel: blockGate.headingLevel
                    blockId: root.rowId !== ""
                        ? root.rowId + ":" + blockGate.index : blockGate.blockId
                    rowId: root.rowId
                    selectable: root.selectable
                    foreground: root.foreground
                    fontFamily: root.fontFamily
                    pixelSize: root.pixelSize
                    lineHeightFactor: root.lineHeightFactor
                    dark: root.dark
                    selectionController: root.selectionController
                    textComponent: root.textComponent
                    codeComponent: root.codeComponent
                    mathComponent: root.mathComponent
                    mermaidComponent: root.mermaidComponent
                }
            }
        }
    }
}

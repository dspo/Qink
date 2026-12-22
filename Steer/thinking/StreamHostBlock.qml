pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown

// Steer host adapter for one flattened StreamDocument block (TranscriptViewportModel
// assistantBlock entry): injects theme + MathDoc/QuickTex/CodeCard components.
Item {
    id: root

    property int blockKind: 0
    property string blockHtml: ""
    property string blockText: ""
    property string blockLanguage: ""
    property bool blockHasMath: false
    property int blockStatus: 0
    property bool blockStreaming: false
    property bool blockPlainText: false
    property int blockHeadingLevel: 0
    property string rowId: ""
    property string blockId: ""
    property QtObject selectionController: null
    property color foregroundColor: Theme.foreground
    property string fontFamily: ThinkTokens.sans
    property real pixelSize: Theme.uiLg
    property real lineHeightFactor: 1.6

    implicitWidth: width
    implicitHeight: block.implicitHeight

    Text {
        anchors.right: parent.right
        anchors.top: parent.top
        visible: root.blockStatus === StreamDocument.Deferred
        text: qsTr("渲染中…")
        color: Theme.mutedForeground
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiXs
        textFormat: Text.PlainText
    }

    StreamBlockView {
        id: block
        width: root.width
        kind: root.blockKind
        html: root.blockHtml
        text: root.blockText
        language: root.blockLanguage
        hasMath: root.blockHasMath
        status: root.blockStatus
        streaming: root.blockStreaming
        plainTextOnly: root.blockPlainText
        headingLevel: root.blockHeadingLevel
        rowId: root.rowId
        blockId: root.blockId
        selectable: root.selectionController !== null
        selectionController: root.selectionController
        foreground: root.foregroundColor
        fontFamily: root.fontFamily
        pixelSize: root.pixelSize
        lineHeightFactor: root.lineHeightFactor
        dark: Theme.dark
        textComponent: hostTextComp
        codeComponent: hostCodeComp
        mathComponent: hostMathComp
    }

    Component {
        id: hostTextComp
        StreamHostText {}
    }

    Component {
        id: hostCodeComp
        StreamHostCode {}
    }

    Component {
        id: hostMathComp
        StreamHostMath {}
    }
}

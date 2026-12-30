pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown

// Steer host adapter for StreamDown: injects the host text / code / math
// components (MathDoc + QuickTex + CodeCard/TsHighlighter) and theme tokens.
Item {
    id: root

    property StreamDocument document: null
    property string rowId: ""
    property bool streaming: false
    property QtObject selectionController: null
    property color foregroundColor: Theme.mdText
    property string fontFamily: PianoTokens.sans
    property real pixelSize: Theme.uiLg
    property real lineHeightFactor: 1.6
    property int startIndex: 0
    property alias viewportTop: stream.viewportTop
    property alias viewportHeight: stream.viewportHeight
    signal compensate(real delta)
    // 富文本默认样式表（宿主注入，如 PianoRichTextStyle.styleSheet）
    property string richTextStyle: ""

    implicitWidth: width
    implicitHeight: stream.implicitHeight
        + (truncatedNotice.visible ? truncatedNotice.implicitHeight + 6 : 0)

    StreamMarkdown {
        id: stream
        onCompensate: delta => root.compensate(delta)
        width: root.width
        document: root.document
        rowId: root.rowId
        selectionController: root.selectionController
        richTextStyle: root.richTextStyle
        selectable: root.selectionController !== null
        foreground: root.foregroundColor
        fontFamily: root.fontFamily
        pixelSize: root.pixelSize
        lineHeightFactor: root.lineHeightFactor
        dark: Theme.dark
        startIndex: root.startIndex
        textComponent: hostTextComp
        codeComponent: hostCodeComp
        mathComponent: hostMathComp
        mermaidComponent: hostMermaidComp
        svgComponent: hostSvgComp
    }

    // 行内数学按需渲染器：MathDoc cache miss 发 renderRequested，必须由场景内
    // 的 MathCache 离屏栅格化并回注 PNG，否则占位灰盒永远不替换。
    MathCache {}

    Text {
        id: truncatedNotice
        objectName: "truncatedNotice"
        width: root.width
        y: stream.implicitHeight + 6
        visible: root.document !== null && root.document.truncated
        text: qsTr("内容过长，已截断")
        color: Theme.mutedForeground
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        wrapMode: Text.Wrap
        textFormat: Text.PlainText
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

    Component {
        id: hostMermaidComp
        StreamHostMermaid {}
    }

    Component {
        id: hostSvgComp
        StreamHostSvg {}
    }
}

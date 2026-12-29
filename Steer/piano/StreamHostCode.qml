pragma ComponentBehavior: Bound
import QtQuick
import Steer

// Host code block for StreamDown: streamed/incomplete fences stay plain text
// (no highlighting); once closed, the existing CodeCard (tree-sitter highlighter)
// renders it once.
Item {
    id: root

    property StreamBlockView host: null
    property string code: host ? host.text : ""
    property string language: host ? host.language : ""
    property bool completed: host ? host.completed : false
    property bool streaming: host ? host.streaming : false
    property bool dark: host ? host.dark : false
    property bool selectable: host ? host.selectable : false
    property bool hasMath: host ? host.hasMath : false
    property bool plainTextOnly: host ? host.plainTextOnly : false
    property int headingLevel: host ? host.headingLevel : 0
    property string rowId: host ? host.rowId : ""
    property string blockId: host ? host.blockId : ""
    property QtObject selectionController: null
    property color foreground: host ? host.foreground : Theme.foreground
    property string fontFamily: host ? host.fontFamily : PianoTokens.sans
    property real pixelSize: host ? host.pixelSize : Theme.uiLg
    property real lineHeightFactor: host ? host.lineHeightFactor : 1.6
    width: host ? host.width : 0

    readonly property Item loadedCode: codeLoader.item as Item

    implicitWidth: width
    implicitHeight: root.completed
        ? (root.loadedCode ? root.loadedCode.implicitHeight : 0)
        : plainBody.implicitHeight + 20

    Loader {
        id: codeLoader
        width: root.width
        active: root.completed
        sourceComponent: codeCardComp
    }

    Component {
        id: codeCardComp

        CodeCard {
            width: root.width
            code: root.code
            lang: root.language
        }
    }

    Rectangle {
        visible: !root.completed
        anchors.fill: parent
        radius: Theme.radiusControl
        color: Theme.inset
        border.width: 1
        border.color: Theme.line
    }

    TextEdit {
        id: plainBody
        visible: !root.completed
        x: 10
        y: 10
        width: Math.max(0, root.width - 20)
        readOnly: true
        text: root.code
        textFormat: TextEdit.PlainText
        wrapMode: TextEdit.NoWrap
        font.family: PianoTokens.mono
        font.pixelSize: Theme.uiBase
        color: root.foreground
    }
}

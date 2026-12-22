pragma ComponentBehavior: Bound
import QtQuick

// Generic math block fallback: renders the TeX source as text until the host
// injects a QuickTex-based math component through StreamBlockView.mathComponent.
Item {
    id: root

    property StreamBlockView host: null
    property bool plainTextOnly: host ? host.plainTextOnly : false
    property int headingLevel: host ? host.headingLevel : 0

    property bool hasMath: host ? host.hasMath : false
    property bool dark: host ? host.dark : false
    property bool selectable: host ? host.selectable : false
    property bool streaming: host ? host.streaming : false
    property string rowId: host ? host.rowId : ""
    property string blockId: host ? host.blockId : ""
    property QtObject selectionController: null
    property color foreground: host ? host.foreground : "black"
    property string fontFamily: host ? host.fontFamily : ""
    property real pixelSize: host ? host.pixelSize : 15
    property real lineHeightFactor: host ? host.lineHeightFactor : 1.6

    property string tex: host ? host.text : ""
    property bool incomplete: host ? host.incomplete : false
    width: host ? host.width : 0

    implicitHeight: body.implicitHeight
    height: implicitHeight

    Text {
        id: body
        width: parent.width
        text: root.tex
        textFormat: Text.PlainText
        wrapMode: Text.Wrap
        font.family: "monospace"
        font.pixelSize: 14
        color: root.dark ? "#e5e7eb" : "#111827"
    }
}

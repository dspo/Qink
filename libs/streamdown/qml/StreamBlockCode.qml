pragma ComponentBehavior: Bound
import QtQuick

// Generic light-weight code block fallback. Host apps should inject a
// CodeCard/Highlight component through StreamBlockView.codeComponent.
Item {
    id: root

    property StreamBlockView host: null
    property bool plainTextOnly: host ? host.plainTextOnly : false
    property int headingLevel: host ? host.headingLevel : 0

    property bool hasMath: host ? host.hasMath : false
    property bool dark: host ? host.dark : false
    property bool selectable: host ? host.selectable : false
    property string rowId: host ? host.rowId : ""
    property string blockId: host ? host.blockId : ""
    property QtObject selectionController: null
    property string fontFamily: host ? host.fontFamily : ""
    property real pixelSize: host ? host.pixelSize : 15
    property real lineHeightFactor: host ? host.lineHeightFactor : 1.6

    property string code: host ? host.text : ""
    property string language: host ? host.language : ""
    property bool completed: host ? host.completed : false
    property bool streaming: host ? host.streaming : false
    property color foreground: host ? host.foreground : "black"

    implicitHeight: body.implicitHeight + 20
    height: implicitHeight
    width: host ? host.width : 0

    Rectangle {
        anchors.fill: parent
        color: "#f6f8fa"
        radius: 4
    }

    Text {
        id: body
        x: 10
        y: 10
        width: parent.width - 20
        text: root.code
        textFormat: Text.PlainText
        wrapMode: Text.NoWrap
        font.family: "monospace"
        font.pixelSize: 13
        color: root.foreground
        clip: true
    }
}

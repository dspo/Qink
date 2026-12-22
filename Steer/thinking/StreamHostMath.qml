pragma ComponentBehavior: Bound
import QtQuick
import Steer

// Host math block for StreamDown: wraps the existing QuickTex-based MathBlock.
Item {
    id: root

    property StreamBlockView host: null
    property string tex: host ? host.text : ""
    property bool incomplete: host ? host.incomplete : false
    property bool dark: host ? host.dark : false
    property bool selectable: host ? host.selectable : false
    property bool hasMath: host ? host.hasMath : false
    property bool plainTextOnly: host ? host.plainTextOnly : false
    property int headingLevel: host ? host.headingLevel : 0
    property bool streaming: host ? host.streaming : false
    property string rowId: host ? host.rowId : ""
    property string blockId: host ? host.blockId : ""
    property QtObject selectionController: null
    property color foreground: host ? host.foreground : Theme.foreground
    property string fontFamily: host ? host.fontFamily : ThinkTokens.sans
    property real pixelSize: host ? host.pixelSize : Theme.uiLg
    property real lineHeightFactor: host ? host.lineHeightFactor : 1.6
    width: host ? host.width : 0

    implicitWidth: width
    implicitHeight: mathBlock.implicitHeight

    MathBlock {
        id: mathBlock
        width: root.width
        tex: root.tex
        displayMode: true
        fontSize: Theme.uiLg
        dark: root.dark
        streaming: root.incomplete
    }
}

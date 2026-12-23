pragma ComponentBehavior: Bound
import QtQuick

// Generic RichText block renderer for StreamDown.
// Host apps may replace this through StreamBlockView.textComponent to add
// inline math (QuickTex/MathDoc) or annotation selection.
Item {
    id: root

    property StreamBlockView host: null
    property bool plainTextOnly: host ? host.plainTextOnly : false
    property int headingLevel: host ? host.headingLevel : 0

    property bool hasMath: host ? host.hasMath : false
    property bool dark: host ? host.dark : false
    property string rowId: host ? host.rowId : ""
    property string blockId: host ? host.blockId : ""
    property QtObject selectionController: null

    property string html: host ? host.html : ""
    property string text: host ? host.text : ""
    property bool streaming: host ? host.streaming : false
    property bool selectable: host ? host.selectable : false
    property color foreground: host ? host.foreground : "black"
    property string fontFamily: host ? host.fontFamily : ""
    property real pixelSize: host ? host.pixelSize : 15
    property real lineHeightFactor: host ? host.lineHeightFactor : 1.6
    width: host ? host.width : 0

    implicitWidth: loader.loadedItem ? loader.loadedItem.implicitWidth : 0
    implicitHeight: loader.loadedItem ? loader.loadedItem.implicitHeight : 0

    readonly property real headingScale: root.headingLevel === 1 ? 1.6
        : root.headingLevel === 2 ? 1.4 : root.headingLevel === 3 ? 1.2 : 1.0

    Loader {
        id: loader
        width: root.width
        // 加载件是 Text / TextEdit（Item 派生）；显式收窄供 qmllint 静态解析隐式尺寸
        readonly property Item loadedItem: item as Item
        sourceComponent: root.selectable ? editComp : textComp
    }

    Component {
        id: textComp
        Text {
            width: root.width
            color: root.foreground
            // 流式态 / 纯文本块走 PlainText 轻量渲染（本层属性，供本层绑定读取）
            readonly property bool plain: root.streaming || root.plainTextOnly
            textFormat: plain ? Text.PlainText : Text.RichText
            text: plain ? root.text : root.html
            wrapMode: Text.Wrap
            font.family: root.fontFamily
            font.pixelSize: Math.round(root.pixelSize
                * (root.plainTextOnly && !root.streaming ? root.headingScale : 1))
            font.weight: root.plainTextOnly && root.headingLevel > 0 && !root.streaming
                ? Font.Bold : Font.Normal
            lineHeightMode: Text.FixedHeight
            lineHeight: root.pixelSize * (root.plainTextOnly && root.headingLevel > 0
                && !root.streaming ? 1.35 : root.lineHeightFactor)
            linkColor: "#2563eb"
        }
    }

    Component {
        id: editComp
        TextEdit {
            width: root.width
            color: root.foreground
            readOnly: true
            selectByMouse: true
            textFormat: root.streaming ? TextEdit.PlainText : TextEdit.RichText
            text: root.streaming ? root.text : root.html
            wrapMode: TextEdit.Wrap
            font.family: root.fontFamily
            font.pixelSize: root.pixelSize
            selectedTextColor: "white"
        }
    }
}

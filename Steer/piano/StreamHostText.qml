pragma ComponentBehavior: Bound
import QtQuick
import Steer

// Host RichText block for StreamDown: uses TextEdit.RichText + MathDoc.setHtml
// for inline math (data-tex spans from the cmark AST renderer); no Qt markdown
// importer (QTextDocument::setMarkdown / md4c) is involved in streaming blocks.
Item {
    id: root

    property StreamBlockView host: null
    property string html: host ? host.html : ""
    property string text: host ? host.text : ""
    property bool streaming: host ? host.streaming : false
    property bool hasMath: host ? host.hasMath : false
    property bool selectable: host ? host.selectable : false
    property SelectionController selectionController: null
    property bool dark: host ? host.dark : false
    property color foreground: host ? host.foreground : Theme.foreground
    property string fontFamily: host ? host.fontFamily : PianoTokens.sans
    property real pixelSize: host ? host.pixelSize : Theme.uiLg
    property real lineHeightFactor: host ? host.lineHeightFactor : 1.6
    property string rowId: host ? host.rowId : ""
    property string blockId: host ? host.blockId : ""
    property bool handleLinksExternally: true
    property bool plainTextOnly: host ? host.plainTextOnly : false
    property int headingLevel: host ? host.headingLevel : 0
    width: host ? host.width : 0

    readonly property real headingScale: root.headingLevel === 1 ? 1.6
        : root.headingLevel === 2 ? 1.4 : root.headingLevel === 3 ? 1.2 : 1.0

    readonly property bool editMode: root.hasMath || root.selectable
        || root.selectionController !== null
    readonly property Item activeEdit: loader.item as Item

    implicitWidth: width
    implicitHeight: root.activeEdit ? root.activeEdit.implicitHeight : 0

    Loader {
        id: loader
        width: root.width
        sourceComponent: root.hasMath
            ? mathComp
            : (root.editMode ? editComp
                : (root.streaming ? streamTextComp : textComp))
    }

    function activateLink(link) {
        if (link === null || link === undefined || link === "")
            return
        if (root.handleLinksExternally)
            Qt.openUrlExternally(link)
    }

    Component {
        id: streamTextComp

        Text {
            width: root.width
            text: root.text
            textFormat: Text.PlainText
            color: root.foreground
            wrapMode: Text.Wrap
            font.family: root.fontFamily
            font.pixelSize: root.pixelSize
            lineHeightMode: Text.FixedHeight
            lineHeight: root.pixelSize * root.lineHeightFactor
        }
    }

    Component {
        id: textComp

        Text {
            width: root.width
            text: root.plainTextOnly ? root.text : root.html
            textFormat: root.plainTextOnly ? Text.PlainText : Text.RichText
            color: root.foreground
            wrapMode: Text.Wrap
            font.family: root.fontFamily
            font.pixelSize: Math.round(root.pixelSize
                * (root.plainTextOnly ? root.headingScale : 1))
            font.weight: root.plainTextOnly && root.headingLevel > 0
                ? Font.Bold : Font.Normal
            lineHeightMode: Text.FixedHeight
            lineHeight: root.pixelSize * (root.plainTextOnly && root.headingLevel > 0
                ? 1.35 : root.lineHeightFactor)
            linkColor: Theme.primary
            onLinkActivated: (link) => root.activateLink(link)
        }
    }

    Component {
        id: editComp

        StreamSelectableTextEdit {
            richHtml: root.html
            plainText: root.text
            streaming: root.streaming
            mathMode: false
            dark: root.dark
            handleLinksExternally: root.handleLinksExternally
            controller: root.selectionController
            rowId: root.rowId
            blockId: root.blockId
            // 标题等格式化块才带 markdown 源（纯段落拷贝不产 markdown 面）
            markdownSource: root.host !== null && root.headingLevel > 0
                ? root.host.source : ""
            foreground: root.foreground
            fontFamily: root.fontFamily
            pixelSize: root.pixelSize
        }
    }

    Component {
        id: streamEditComp

        StreamSelectableTextEdit {
            richHtml: root.html
            plainText: root.text
            streaming: true
            mathMode: false
            dark: root.dark
            handleLinksExternally: root.handleLinksExternally
            controller: root.selectionController
            rowId: root.rowId
            blockId: root.blockId
            markdownSource: root.host !== null && root.headingLevel > 0
                ? root.host.source : ""
            foreground: root.foreground
            fontFamily: root.fontFamily
            pixelSize: root.pixelSize
        }
    }

    Component {
        id: mathComp

        StreamSelectableTextEdit {
            richHtml: root.html
            plainText: root.text
            streaming: root.streaming
            mathMode: true
            dark: root.dark
            handleLinksExternally: root.handleLinksExternally
            controller: root.selectionController
            rowId: root.rowId
            blockId: root.blockId
            // 数学块（含内联公式）拷贝按块 markdown 源
            markdownSource: root.host !== null ? root.host.source : ""
            foreground: root.foreground
            fontFamily: root.fontFamily
            pixelSize: root.pixelSize
        }
    }
}

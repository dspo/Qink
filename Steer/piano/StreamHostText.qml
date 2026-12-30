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
    property string richTextStyle: host ? host.richTextStyle : ""
    width: host ? host.width : 0
    // StreamDown 表格块：QML TextEdit 富文本不排版 <table>，改走 QML 列布局宿主
    readonly property bool isTable: root.html.indexOf("<table") === 0
    // 顶层引用块（cmark 输出以 <blockquote> 开头）：QTextDocument 块级格式没有
    // border，左竖线由本宿主 QML 画，跨整个块高度。
    readonly property bool quoteBlock: root.html.lastIndexOf("<blockquote", 0) === 0
    // Qt 富文本对 h1..h6 强制内置放大（默认样式表 CSS font-size 覆盖无效）；
    // 改写成带层级 class 的段落，由 PianoRichTextStyle 以单字号 + 颜色/粗体/
    // 下划线/段距表现标题。
    readonly property string displayHtml: root.html.replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g,
        "<p class=\"sd-h$1\">$2</p>")

    readonly property Item activeEdit: loader.item as Item

    implicitWidth: width
    implicitHeight: root.activeEdit ? root.activeEdit.implicitHeight : 0

    Rectangle {
        objectName: "mdQuoteRule"
        visible: root.quoteBlock
        x: PianoTokens.quoteRuleX
        y: 0
        width: PianoTokens.quoteRuleWidth
        height: root.implicitHeight
        radius: PianoTokens.quoteRuleWidth / 2
        color: Theme.mdBlockQuote
        opacity: 0.72
    }

    Loader {
        id: loader
        width: root.width
        // 非表格块统一走 StreamSelectableTextEdit（MathDoc.setHtml 应用样式表），
        // 不再保留无样式表的 QML Text 回退——否则标题/强调/链接失去单字号配色。
        sourceComponent: root.isTable ? tableComp : editComp
    }

    function activateLink(link) {
        if (link === null || link === undefined || link === "")
            return
        if (root.handleLinksExternally)
            Qt.openUrlExternally(link)
    }

    Component {
        id: editComp

        StreamSelectableTextEdit {
            richHtml: root.displayHtml
            plainText: root.text
            streaming: root.streaming
            mathMode: root.hasMath
            dark: root.dark
            handleLinksExternally: root.handleLinksExternally
            controller: root.selectionController
            rowId: root.rowId
            blockId: root.blockId
            // 标题等格式化块才带 markdown 源（纯段落拷贝不产 markdown 面）
            markdownSource: root.host !== null && (root.headingLevel > 0 || root.hasMath)
                ? root.host.source : ""
            foreground: root.foreground
            fontFamily: root.fontFamily
            pixelSize: root.pixelSize
            styleSheet: root.richTextStyle
        }
    }

    Component {
        id: tableComp

        StreamHostTable {
            width: root.width
            html: root.html
            foreground: root.foreground
            fontFamily: root.fontFamily
            pixelSize: root.pixelSize
            lineHeightFactor: root.lineHeightFactor
        }
    }


}

pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown

// Host math text component for probes/shots: renders HTML or Markdown via
// StreamDown's AST->RichText HTML renderer and embeds data-tex placeholders
// through MathDoc (copy/cut rebuild handled by StreamSelectableTextEdit).
Item {
    id: root

    property string bodyHtml: ""
    property string bodyMarkdown: ""
    property real bodySize: 16
    property bool dark: false
    property color color: Theme.foreground

    readonly property bool markdownMode: bodyMarkdown !== ""
    readonly property Item activeEdit: edit
    readonly property alias textDocument: edit.textDocument
    readonly property alias selectionStart: edit.selectionStart
    readonly property alias selectionEnd: edit.selectionEnd
    readonly property alias length: edit.length

    function selectAll() { edit.selectAll() }
    function select(start, end) { edit.select(start, end) }

    implicitWidth: width
    implicitHeight: edit.implicitHeight

    StreamDocument {
        id: renderer
    }

    StreamSelectableTextEdit {
        id: edit
        width: root.width
        richHtml: root.markdownMode ? renderer.renderHtml(root.bodyMarkdown) : root.bodyHtml
        mathMode: true
        dark: root.dark
        foreground: root.color
        fontFamily: ThinkTokens.sans
        pixelSize: Math.round(root.bodySize)
    }
}

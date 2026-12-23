pragma ComponentBehavior: Bound
import QtQuick
import StreamDown

// Static Markdown → Qt rich text through the StreamDown core renderer
// (StreamRenderer.renderHtml → renderMarkdownToRichText). Replaces the retired
// MarkdownCompat.escapeHtmlTags + Text.MarkdownText bridge: raw HTML in the
// source is escaped as literal text by the core renderer and never passed
// through as markup, so hosts need no pre-escaping scan.
//
// Hosts set `markdown` plus the usual Text properties (font, color, wrapMode,
// width, anchors); `text`/`textFormat` are owned by this component. Links in
// the source arrive through the inherited linkActivated signal — the host
// decides how to open them (e.g. MarkdownDocument.openLink).
//
// `breaks` default is false on purpose: the Qt Text.MarkdownText path this
// component replaced was measured (Qt 6.12, offscreen) to render a soft line
// break inside a paragraph as a space — "a\nb" stays one line, only a hard
// break (two trailing spaces) starts a new line — i.e. CommonMark semantics,
// so the migrated QuickIdea popups/preview keep the default. `breaks: true` is
// for chat-style sources that rely on single newlines as line breaks.
//
// All three inputs are captured by the `text` binding (stateless renderer, no
// per-instance model): toggling `breaks` / `allowRemoteImages` re-renders.
Text {
    id: root

    // Markdown source to render; empty source renders empty text.
    property string markdown: ""
    // GFM "breaks": soft line breaks render as <br/> instead of a space.
    property bool breaks: false
    // Remote (http/https) inline images are blocked unless enabled.
    property bool allowRemoteImages: false

    textFormat: Text.RichText
    text: root.markdown.length > 0
        ? StreamRenderer.renderHtml(root.markdown, root.breaks, root.allowRemoteImages) : ""
}

pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 行内数学富文本组件（机制 B）：富文本路径中的 <span data-tex="…"> 占位或
// markdown 源中的 $…$/$$…$$ 经 MathDoc 嵌入自定义文本对象（PNG）。两种源
// 二选一：bodyHtml（HTML，render2 探针页用）与 bodyMarkdown（md 块行内
// 数学路径——行内切分在 QML 侧完成，私有区令牌 + 段清单交 MathDoc
// setMarkdown，Qt 原生解析保真 CommonMark/GFM）。本组件自洽封装
// TextEdit + copy/Cut 钩子；MathCache 由宿主环境提供（render2/mathvisual
// 页面根级或 MarkdownBlocks 按需挂载）。
TextEdit {
    id: root

    // 富文本源（HTML，含 <span data-tex="E=mc^2">…</span> 占位）
    property string bodyHtml: ""
    // markdown 源（含 $…$/$$…$$ 行内数学）；非空时优先生效
    property string bodyMarkdown: ""
    // 行字号（px）：任意值经 MathDoc 0.5px 量化入档
    property real bodySize: 16
    // 字形色档（P3 泳道 G 续）：dark=true 浅色字形；切换即时重渲
    // （applyDoc 重嵌，MathDoc 跨色借用先行顶上免闪烁）
    property bool dark: false

    readonly property bool markdownMode: bodyMarkdown !== ""

    readOnly: true
    selectByMouse: true
    selectByKeyboard: true
    textFormat: TextEdit.RichText
    wrapMode: TextEdit.Wrap
    color: Theme.foreground
    font.pixelSize: Math.round(bodySize)
    onLinkActivated: (link) => Qt.openUrlExternally(link)

    // 行内切分 → 私有区令牌化 markdown + {tex, display} 段清单
    function tokenized() {
        const segments = MarkdownSplit.inlineSegments(root.bodyMarkdown)
        let md = ""
        const spans = []
        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i]
            if (seg.kind === "math") {
                md += "\uE000" + spans.length.toString(16) + "\uE001"
                spans.push({ tex: seg.tex, display: seg.display })
            } else {
                md += seg.text
            }
        }
        // 拼成整段后再转义：数学段已换成私有区令牌，围栏/缩进代码上下文跨令牌不丢
        return { md: MarkdownSplit.escapeHtmlTags(md), spans: spans }
    }

    function applyDoc() {
        if (root.bodyHtml === "" && root.bodyMarkdown === "")
            return
        MathDoc.fontPixels = root.bodySize
        if (root.markdownMode) {
            const parts = root.tokenized()
            MathDoc.setMarkdown(root.textDocument, parts.md, parts.spans, root.dark)
        } else {
            MathDoc.setHtml(root.textDocument, root.bodyHtml, root.dark)
        }
    }

    onBodySizeChanged: root.applyDoc()
    onBodyHtmlChanged: root.applyDoc()
    onBodyMarkdownChanged: root.applyDoc()
    onDarkChanged: root.applyDoc()
    // 声明式初值不触发 onChanged：完成时首刷
    Component.onCompleted: root.applyDoc()

    // copy/Cut 拦截：选区含数学对象时重建 $tex$ / $$tex$$ 写剪贴板。
    // 延迟覆盖语义见 MathDoc.copySelection（默认通道先走，下一拍覆盖）。
    Keys.onPressed: function(event) {
        const isCopy = event.matches(StandardKey.Copy)
        const isCut = event.matches(StandardKey.Cut)
        if (!isCopy && !isCut)
            return
        if (root.selectionStart === root.selectionEnd)
            return
        if (isCopy)
            MathDoc.copySelection(root.textDocument, root.selectionStart, root.selectionEnd)
        else
            MathDoc.cutSelection(root.textDocument, root.selectionStart, root.selectionEnd)
        event.accepted = true
    }
}

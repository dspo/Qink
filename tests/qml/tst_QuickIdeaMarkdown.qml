// QuickIdea Markdown 弹层 / 预览经 StreamRichText（StreamDown）渲染的回归
//（MarkdownCompat + Text.MarkdownText 旧桥退役）：
//   1. hover / signature 弹层：文案含 <path> 时字面完整显示、后续文本不被吞
//   2. Markdown 预览：heading / paragraph / list / quote / table cell 各渲染一例
//   3. 预览链接点击 → MarkdownDocument.openLink → openLinkRequested
//   4. 软换行口径：与被替换的 Qt Text.MarkdownText 实证一致（段内单换行渲染为空格，
//      硬换行才换行；breaks: true 才渲染 <br/>）
//   5. 输入属性响应式：breaks / allowRemoteImages 创建后切换须重渲（无状态单例
//      StreamRenderer 把三个输入全部捕获进 text 绑定）
// controller / hover 为 steer_qmltest_runner 注册的测试替身（tests/support/
// quickidea_qml_mocks.h，以生产类型名注册）；MarkdownDocument 用真解析器。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer
import StreamDown

Item {
    id: root

    width: 720
    height: 600

    function findAll(obj, pred, acc) {
        const out = acc || []
        if (pred(obj))
            out.push(obj)
        for (let i = 0; i < obj.children.length; i++)
            findAll(obj.children[i], pred, out)
        return out
    }

    // 富文本 → 可见纯文本投影（TextEdit 富文本装载后 getText 取显示文本）
    function plainOf(html) {
        plainProbe.text = html
        return plainProbe.getText(0, plainProbe.length)
    }

    // StreamRichText 实例上的可点击链接落点（linkAt 扫描），无链接返回 null
    function linkPoint(label) {
        for (let y = 2; y < label.height; y += 4) {
            for (let x = 2; x < label.width; x += 4) {
                if (label.linkAt(x, y) !== "")
                    return Qt.point(x, y)
            }
        }
        return null
    }

    QuickIdeaController {
        id: ctl
    }

    SignalSpy {
        id: linkSpy
        target: ctl.markdown
        signalName: "openLinkRequested"
    }

    QuickIdeaHoverPopup {
        id: hoverPopup
        controller: ctl
    }

    QuickIdeaSignaturePopup {
        id: sigPopup
        y: 240
        controller: ctl
    }

    QuickIdeaMarkdownPreview {
        id: preview
        controller: ctl
        visible: false
        width: 640
        height: 480
    }

    TextEdit {
        id: plainProbe
        visible: false
        textFormat: TextEdit.RichText
    }

    StreamRichText {
        id: breaksOff
        x: 0
        y: 520
        markdown: "a\nb"
    }

    StreamRichText {
        id: breaksOn
        x: 100
        y: 520
        markdown: "a\nb"
        breaks: true
    }

    // 响应式探针：创建时远程图阻断 + 软换行为空格，用例内切换
    StreamRichText {
        id: reactive
        x: 200
        y: 520
        markdown: "line one\nline two ![img](https://example.com/x.png) tail"
        breaks: false
        allowRemoteImages: false
    }

    // 生产预览同口径：MarkdownDocument.allowRemoteImages 开关绑定到块
    QuickIdeaMarkdownPreview {
        id: reactivePreview
        x: 0
        y: 300
        width: 400
        height: 200
        visible: false
        controller: ctl
    }

    TestCase {
        name: "QuickIdeaMarkdown"
        when: windowShown

        function init() {
            ctl.hover.hoverVisible = false
            ctl.hover.hoverText = ""
            ctl.hover.signatureVisible = false
            ctl.hover.signatureHtml = ""
            ctl.hover.signatureDocumentation = ""
            linkSpy.clear()
        }

        function test_hover_popup_renders_raw_html_literally() {
            ctl.hover.hoverText = "Returns the **value** stored under <path> then continues with tail text."
            ctl.hover.hoverVisible = true
            const labels = root.findAll(hoverPopup, function(o) { return o instanceof StreamRichText })
            compare(labels.length, 1)
            compare(hoverPopup.visible, true)
            compare(labels[0].textFormat, Text.RichText)
            // 字面 <path>：HTML 里是实体，不是标记；后续文本不被吞
            verify(labels[0].text.indexOf("&lt;path&gt;") >= 0)
            compare(labels[0].text.indexOf("<path>"), -1)
            verify(labels[0].text.indexOf("<b>value</b>") >= 0)
            verify(labels[0].text.indexOf("then continues with tail text.") >= 0)
            compare(root.plainOf(labels[0].text),
                "Returns the value stored under <path> then continues with tail text.")
            // 弹层高度随富文本内容（contentHeight 仍是 Text 几何）
            verify(hoverPopup.height > 0)
            ctl.hover.hoverVisible = false
            compare(hoverPopup.visible, false)
        }

        function test_signature_popup_docs_render_raw_html_literally() {
            ctl.hover.signatureHtml = "<b>foo</b>(a: T)"
            ctl.hover.signatureDocumentation = "Docs for <path> and **more** tail."
            ctl.hover.signatureVisible = true
            const sig = root.findAll(sigPopup, function(o) { return o instanceof StreamRichText })
            compare(sig.length, 1)
            compare(sig[0].visible, true)
            verify(sig[0].text.indexOf("&lt;path&gt;") >= 0)
            compare(sig[0].text.indexOf("<path>"), -1)
            verify(sig[0].text.indexOf("<b>more</b> tail.") >= 0)
            // signatureHtml（后端直出 HTML）仍是独立 RichText，不经 StreamRichText
            const plainRich = root.findAll(sigPopup, function(o) {
                return o instanceof Text && o.textFormat === Text.RichText && !(o instanceof StreamRichText)
            })
            compare(plainRich.length, 1)
            compare(plainRich[0].text, "<b>foo</b>(a: T)")
            // 空文档 → 文档块隐藏
            ctl.hover.signatureDocumentation = ""
            compare(sig[0].visible, false)
        }

        function test_preview_renders_each_block_kind_literally() {
            preview.visible = true
            ctl.loadMarkdown("# Title <h1>\n\nParagraph with <path> and **bold**.\n\n"
                + "- item <i>x</i>\n\n> quoted <path>\n\n| A <b> | C |\n|---|---|\n| cell <path> | d |\n")
            // 5 块：heading / paragraph / list / quote / table
            tryVerify(function() { return ctl.markdown.blocks.length === 5 })
            const bySource = {}
            const rich = root.findAll(preview, function(o) {
                return o instanceof StreamRichText && o.visible
            })
            verify(rich.length >= 6)
            for (let i = 0; i < rich.length; i++)
                bySource[String(rich[i].markdown)] = String(rich[i].text)
            verify(bySource["Title <h1>"].indexOf("&lt;h1&gt;") >= 0)
            verify(bySource["Paragraph with <path> and **bold**."].indexOf("&lt;path&gt;") >= 0)
            verify(bySource["Paragraph with <path> and **bold**."].indexOf("<b>bold</b>") >= 0)
            verify(bySource["item <i>x</i>"].indexOf("&lt;i&gt;x&lt;/i&gt;") >= 0)
            verify(bySource["quoted <path>"].indexOf("&lt;path&gt;") >= 0)
            verify(bySource["A <b>"].indexOf("&lt;b&gt;") >= 0)
            verify(bySource["cell <path>"].indexOf("&lt;path&gt;") >= 0)
            for (const src in bySource)
                compare(bySource[src].indexOf("<path>"), -1)
            // 表格 2×2 单元格各一枚可见 StreamRichText（列宽/行高仍是 Text 几何）
            compare(rich.length, 8)
            const cells = root.findAll(preview, function(o) {
                return o instanceof StreamRichText && o.visible && o.parent.width === 136
            })
            compare(cells.length, 4)
            preview.visible = false
        }

        function test_soft_line_break_renders_as_space_unless_breaks() {
            ctl.hover.hoverText = "a\nb"
            ctl.hover.hoverVisible = true
            const label = root.findAll(hoverPopup, function(o) { return o instanceof StreamRichText })[0]
            compare(String(label.text), "<p>a b</p>")
            tryVerify(function() { return label.height > 0 })
            const softHeight = label.height
            ctl.hover.hoverText = "a b"
            tryCompare(label, "height", softHeight)
            // 硬换行（两尾空格）才换行
            ctl.hover.hoverText = "a  \nb"
            verify(String(label.text).indexOf("<br/>") >= 0)
            tryVerify(function() { return label.height > softHeight })
            // breaks: true 把软换行渲染为 <br/>
            compare(String(breaksOff.text), "<p>a b</p>")
            verify(String(breaksOn.text).indexOf("<br/>") >= 0)
            tryVerify(function() { return breaksOff.height > 0 && breaksOn.height > breaksOff.height })
        }

        function test_input_properties_re_render_after_toggle() {
            compare(reactive.breaks, false)
            compare(reactive.allowRemoteImages, false)
            // 阻断态：远程图退化为 alt 文本，软换行渲染为空格
            verify(String(reactive.text).indexOf("<img") < 0)
            verify(String(reactive.text).indexOf("img") >= 0)
            compare(String(reactive.text), "<p>line one line two img tail</p>")
            // 切 allowRemoteImages → 出现 <img
            reactive.allowRemoteImages = true
            tryVerify(function() { return String(reactive.text).indexOf("<img") >= 0 })
            verify(String(reactive.text).indexOf("src=\"https://example.com/x.png\"") >= 0)
            // 切 breaks → 两行
            reactive.breaks = true
            tryVerify(function() { return String(reactive.text).indexOf("<br/>") >= 0 })
            verify(String(reactive.text).indexOf("line one<br/>line two") >= 0)
            // 切回：再次重渲，阻断态恢复 alt 文本
            reactive.allowRemoteImages = false
            tryVerify(function() { return String(reactive.text).indexOf("<img") < 0 })
            // 生产预览：点击「远程图片：允许」开关 → MarkdownDocument.allowRemoteImages
            // 翻转 → 块级 StreamRichText 重渲出现 <img>
            reactivePreview.visible = true
            ctl.loadMarkdown("Para ![img](https://example.com/y.png) tail.\n")
            tryVerify(function() { return ctl.markdown.blocks.length === 1 })
            const rich = root.findAll(reactivePreview, function(o) {
                return o instanceof StreamRichText && o.visible
            })
            compare(rich.length, 1)
            verify(String(rich[0].text).indexOf("<img") < 0)
            ctl.markdown.allowRemoteImages = true
            tryVerify(function() { return String(rich[0].text).indexOf("<img") >= 0 })
            ctl.markdown.allowRemoteImages = false
            tryVerify(function() { return String(rich[0].text).indexOf("<img") < 0 })
            reactivePreview.visible = false
        }

        function test_preview_link_click_opens_through_markdown_document() {
            preview.visible = true
            ctl.loadMarkdown("See [the doc](https://example.com/doc) for details.\n")
            tryVerify(function() { return ctl.markdown.blocks.length === 1 })
            // 每块委托按种类挂 heading/paragraph/list/quote 四个 StreamRichText，
            // 只有命中种类的可见；取可见者
            const rich = root.findAll(preview, function(o) {
                return o instanceof StreamRichText && o.visible
            })
            compare(rich.length, 1)
            tryVerify(function() { return rich[0].width > 0 && rich[0].height > 0 })
            verify(String(rich[0].text).indexOf("<a href=\"https://example.com/doc\">the doc</a>") >= 0)
            const pt = root.linkPoint(rich[0])
            verify(pt !== null)
            compare(linkSpy.count, 0)
            mouseClick(rich[0], pt.x, pt.y)
            tryCompare(linkSpy, "count", 1)
            compare(String(linkSpy.signalArguments[0][0]), "https://example.com/doc")
            // 非链接区域点击不开链接
            mouseClick(rich[0], rich[0].width - 4, rich[0].height - 4)
            wait(50)
            compare(linkSpy.count, 1)
            preview.visible = false
        }
    }
}

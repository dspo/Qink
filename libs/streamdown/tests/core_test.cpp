#include <QCoreApplication>
#include <QElapsedTimer>
#include <QFile>
#include <QGuiApplication>
#include <QString>
#include <QStringList>
#include <QTextBlock>
#include <QTextDocument>
#include <QTextList>
#include <QTextStream>
#include <QThread>
#include <algorithm>
#include <cstdio>
#include <random>
#include <vector>

#include "streamdown/document.h"
#include "streamdown/parser.h"
#include "streamdown/renderer.h"

namespace {
using streamdown::Block;
using streamdown::BlockKind;
using streamdown::BlockStatus;
using streamdown::IncrementalParser;
using streamdown::InlineMathToken;
using streamdown::ParseErrorCode;
using streamdown::ParseLimits;
using streamdown::renderMarkdownToRichText;
using streamdown::RenderOptions;
using streamdown::StreamDocument;

int g_failures = 0;

void check(bool condition, const char *name) {
    if (!condition) {
        ++g_failures;
        std::fprintf(stderr, "FAIL: %s\n", name);
    }
}

bool contains(const QString &text, const QString &needle) { return text.contains(needle); }

QString docPlainText(const QString &html) {
    QTextDocument doc;
    doc.setHtml(html);
    return doc.toPlainText();
}

QString joinedHtml(const streamdown::IncrementalParser &parser) {
    QString out;
    for (const streamdown::Block &block : parser.blocks()) out += block.html + QLatin1Char('\n');
    return out;
}

QString joinedSources(const streamdown::IncrementalParser &parser) {
    QString out;
    for (const streamdown::Block &block : parser.blocks()) out += block.source;
    return out;
}

bool blocksEquivalent(const std::vector<streamdown::Block> &a,
                      const std::vector<streamdown::Block> &b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
        const auto &x = a[i];
        const auto &y = b[i];
        if (x.kind != y.kind || x.source != y.source || x.html != y.html || x.text != y.text ||
            x.language != y.language || x.tex != y.tex || x.hasMath != y.hasMath ||
            x.status != y.status)
            return false;
    }
    return true;
}

void testRendererBasics() {
    RenderOptions options;

    const auto heading = renderMarkdownToRichText(QStringLiteral("# Title\n\nHello"), options);
    check(contains(heading.html, QStringLiteral("<h1>Title</h1>")), "heading html");
    check(contains(heading.html, QStringLiteral("<p>Hello</p>")), "paragraph html");
    check(!heading.hasMath, "no math flag");

    const auto inlineText =
        renderMarkdownToRichText(QStringLiteral("**bold** *italic* ~~gone~~ `code`"), options);
    check(contains(inlineText.html, QStringLiteral("<b>bold</b>")), "strong html");
    check(contains(inlineText.html, QStringLiteral("<i>italic</i>")), "emphasis html");
    check(contains(inlineText.html, QStringLiteral("<s>gone</s>")), "strikethrough html");
    check(contains(inlineText.html, QStringLiteral("<code>code</code>")), "code span html");

    RenderOptions breaksOptions;
    breaksOptions.breaks = true;
    const auto noBreaks = renderMarkdownToRichText(QStringLiteral("a\nb"), options);
    check(!contains(noBreaks.html, QStringLiteral("<br/>")), "softbreak default space");
    const auto withBreaks = renderMarkdownToRichText(QStringLiteral("a\nb"), breaksOptions);
    check(contains(withBreaks.html, QStringLiteral("a<br/>b")), "breaks renders br");

    const auto math = renderMarkdownToRichText(QStringLiteral("cost $E=mc^2$ end"), options);
    check(math.hasMath, "inline math flag");
    check(contains(math.html, QStringLiteral("data-tex=\"E=mc^2\"")), "inline math placeholder");
    const auto parenMath =
        renderMarkdownToRichText(QStringLiteral("cost \\(\\alpha_i + \\beta_i\\) end"), options);
    check(parenMath.hasMath, "paren inline math flag");
    check(contains(parenMath.html, QStringLiteral("data-tex=\"\\alpha_i + \\beta_i\"")),
          "paren inline math placeholder");

    const auto badLink =
        renderMarkdownToRichText(QStringLiteral("[x](javascript:alert(1))"), options);
    check(!contains(badLink.html, QStringLiteral("<a ")), "unsafe link scheme rejected");
    const auto goodLink =
        renderMarkdownToRichText(QStringLiteral("[ok](https://example.com)"), options);
    check(contains(goodLink.html, QStringLiteral("<a href=\"https://example.com\">ok</a>")),
          "safe link rendered");

    const auto remoteImg =
        renderMarkdownToRichText(QStringLiteral("![alt](https://example.com/a.png)"), options);
    check(!contains(remoteImg.html, QStringLiteral("<img")), "remote image blocked by default");
    check(contains(remoteImg.html, QStringLiteral("alt")), "remote image alt retained");
    RenderOptions imagesOptions;
    imagesOptions.allowRemoteImages = true;
    const auto remoteImgAllowed = renderMarkdownToRichText(
        QStringLiteral("![alt](https://example.com/a.png)"), imagesOptions);
    check(contains(remoteImgAllowed.html, QStringLiteral("<img src=")), "remote image allowed");

    const auto list = renderMarkdownToRichText(QStringLiteral("- one\n- two"), options);
    check(contains(list.html, QStringLiteral("<ul class=\"sd-l1\">")), "bullet list html");
    check(
        contains(list.html,
                 QStringLiteral("<li class=\"sd-uli\"><span class=\"sd-li-text\">one</span></li>")),
        "bullet list item");
    check(
        contains(list.html,
                 QStringLiteral("<li class=\"sd-uli\"><span class=\"sd-li-text\">two</span></li>")),
        "bullet list second item");

    const auto ordered = renderMarkdownToRichText(QStringLiteral("3. three\n4. four"), options);
    check(contains(ordered.html, QStringLiteral("<ol start=\"3\" class=\"sd-l1\">")),
          "ordered list start");
    check(contains(
              ordered.html,
              QStringLiteral("<li class=\"sd-oli\"><span class=\"sd-li-text\">three</span></li>")),
          "ordered list item");

    const auto task = renderMarkdownToRichText(QStringLiteral("- [x] done\n- [ ] todo"), options);
    check(contains(task.html, QStringLiteral("<span class=\"sd-task sd-task-checked\">☑</span>")),
          "task checked marker");
    check(contains(task.html, QStringLiteral("<span class=\"sd-task sd-task-unchecked\">☐</span>")),
          "task unchecked marker");

    const auto table =
        renderMarkdownToRichText(QStringLiteral("| A | B |\n| --- | ---: |\n| 1 | 2 |"), options);
    // 表格只发结构类（sd-table / sd-th / sd-td），表现归宿主默认样式表
    check(contains(table.html, QStringLiteral("<table class=\"sd-table\">")), "table html");
    check(contains(table.html, QStringLiteral("<th class=\"sd-th\">A</th>")), "table header");
    check(contains(table.html, QStringLiteral("<td class=\"sd-td\">1</td>")), "table cell");
    check(!contains(table.html, QStringLiteral("border=")),
          "table carries no presentational attrs");

    const auto quote = renderMarkdownToRichText(QStringLiteral("> hello\n> world"), options);
    check(contains(quote.html, QStringLiteral("<blockquote>")), "blockquote html");

    const auto fenced =
        renderMarkdownToRichText(QStringLiteral("```python\nprint(1)\n```"), options);
    check(contains(fenced.html, QStringLiteral("<pre>print(1)")), "fenced code html");
}

void testEmptyListItemsSurviveQt() {
    RenderOptions options;
    options.breaks = true;

    const auto checkListItems = [](QTextDocument &doc, int expected, const char *name) {
        check(doc.blockCount() == expected, name);
        int index = 0;
        for (QTextBlock block = doc.begin(); block.isValid(); block = block.next(), ++index) {
            QTextList *list = block.textList();
            check(list != nullptr && list->itemNumber(block) == index, name);
            if (list != nullptr) check(list->count() == expected, name);
        }
    };

    // 报告场景：首条列表项以未闭合的 fenced code 开头。空代码块必须保住列表项：
    // QTextDocument 会丢弃没有任何文本的 <li>，否则后续条目会被重新编号。
    const auto emptyFence = renderMarkdownToRichText(
        QStringLiteral(
            "1. ```代码块内文本字体大小统一改为 12。注意是代码块，不是行内代码也不是其他的。\n"
            "2. 代码块 1px 边框、8px 圆角、无底纹、增加行号gutter、最多显示 10 lines "
            "查看更多行要上下滚动但不要滚动条、并把 implicitHeight 里多出的 +16 底部空白去掉\n"
            "3. 我希望使用 github 代码主题，但不知道现有技术依赖是否可行"),
        options);
    QTextDocument fenceDoc;
    fenceDoc.setHtml(emptyFence.html);
    checkListItems(fenceDoc, 3, "empty fence ordered list items survive QTextDocument");
    check(fenceDoc.toPlainText().contains(QStringLiteral("代码块 1px 边框")) &&
              fenceDoc.toPlainText().contains(QStringLiteral("我希望使用 github 代码主题")),
          "empty fence list sibling text preserved");
    check(fenceDoc.toPlainText().contains(QStringLiteral("\u200B")),
          "renderer placeholder present before host stripping");

    const auto blankItem = renderMarkdownToRichText(QStringLiteral("1. \n2. b\n3. c"), options);
    QTextDocument blankDoc;
    blankDoc.setHtml(blankItem.html);
    checkListItems(blankDoc, 3, "blank ordered list item survives QTextDocument");

    const auto emptyQuote = renderMarkdownToRichText(QStringLiteral("1. >\n2. b\n3. c"), options);
    QTextDocument quoteDoc;
    quoteDoc.setHtml(emptyQuote.html);
    checkListItems(quoteDoc, 3, "empty quote list item survives QTextDocument");

    // 只有空内联标记（空链接）的项同样没有可见文本，必须补占位而不是看 HTML 字符串非空。
    const auto emptyLink =
        renderMarkdownToRichText(QStringLiteral("- [](https://example.com)\n- b\n- c"), options);
    QTextDocument linkDoc;
    linkDoc.setHtml(emptyLink.html);
    checkListItems(linkDoc, 3, "empty link list item survives QTextDocument");

    // 空标题不能走 plainTextOnly 空串快路径，否则默认 StreamBlockText 纯文本分支不可见。
    IncrementalParser headingParser;
    check(headingParser.reset(QStringLiteral("#")).has_value(), "empty heading reset");
    if (!headingParser.blocks().empty()) {
        const Block &heading = headingParser.blocks().front();
        check(!heading.plainTextOnly, "empty heading stays on HTML path");
        check(heading.html.contains(QStringLiteral("\u200B")),
              "empty heading carries renderer placeholder");
    }
}

void testRawHtmlEscaping() {
    RenderOptions options;

    const std::vector<std::pair<QString, QString>> literalCases{
        {QStringLiteral("A <path> B plain text."), QStringLiteral("A <path> B plain text.")},
        {QStringLiteral("A <T> B plain text."), QStringLiteral("A <T> B plain text.")},
        {QStringLiteral("A </div> B plain text."), QStringLiteral("A </div> B plain text.")},
        {QStringLiteral("A <!-- c --> B plain text."),
         QStringLiteral("A <!-- c --> B plain text.")},
        {QStringLiteral("A <!DOCTYPE html> B plain text."),
         QStringLiteral("A <!DOCTYPE html> B plain text.")},
        {QStringLiteral("A <?xml?> B plain text."), QStringLiteral("A <?xml?> B plain text.")},
        {QStringLiteral("A <path B plain text."), QStringLiteral("A <path B plain text.")},
        {QStringLiteral("a < b and 1 < 2"), QStringLiteral("a < b and 1 < 2")},
        {QStringLiteral("keep `a <path> b` intact"), QStringLiteral("keep a <path> b intact")},
        {QStringLiteral("a `open\n<path>` and <path>"), QStringLiteral("a open <path> and <path>")},
        {QStringLiteral("`unclosed <path>"), QStringLiteral("`unclosed <path>")},
        {QStringLiteral("<T> and <path"), QStringLiteral("<T> and <path")},
        {QStringLiteral("\\<path> and &lt;path&gt;"), QStringLiteral("<path> and <path>")},
    };
    for (const auto &[input, expectedPlain] : literalCases) {
        const auto result = renderMarkdownToRichText(input, options);
        check(result.html.contains(QStringLiteral("&lt;")), "raw html escaped in html");
        const QString plain = docPlainText(result.html);
        if (!plain.contains(expectedPlain)) {
            std::fprintf(stderr, "plain mismatch for: %s\n  got: %s\n  expected contains: %s\n",
                         qPrintable(input), qPrintable(plain), qPrintable(expectedPlain));
        }
        check(plain.contains(expectedPlain), "raw html tag preserved as literal text");
    }

    const QString fenced = QStringLiteral("```js\nlet p = a <b>;\n```\n");
    const auto fencedResult = renderMarkdownToRichText(fenced, options);
    check(fencedResult.html.contains(QStringLiteral("<pre>let p = a &lt;b&gt;;")),
          "fenced code html escaped");
    check(docPlainText(fencedResult.html).contains(QStringLiteral("let p = a <b>;")),
          "fenced code plain keeps literal tag");

    const auto autoLink = renderMarkdownToRichText(
        QStringLiteral("<https://example.com/a> <a@b.com> <mailto:a@b.com>"), options);
    check(autoLink.html.contains(QStringLiteral("href=\"https://example.com/a\"")),
          "autolink rendered");
    check(docPlainText(autoLink.html).contains(QStringLiteral("example.com/a")),
          "autolink text visible");
    check(docPlainText(autoLink.html).contains(QStringLiteral("a@b.com")),
          "email autolink text visible");

    const auto destinations =
        renderMarkdownToRichText(QStringLiteral("[x](<path>) and ![y](<docs/a.md>)"), options);
    check(destinations.html.contains(QStringLiteral("href=\"path\"")),
          "link angle destination preserved");
    check(destinations.html.contains(QStringLiteral("src=\"docs/a.md\"")),
          "image angle destination preserved");

    const auto refDest =
        renderMarkdownToRichText(QStringLiteral("[id]: <path>\n\n[id]\n"), options);
    check(refDest.html.contains(QStringLiteral("href=\"path\"")),
          "reference link destination preserved");

    const QString card =
        QStringLiteral("思考标题\n\nA <path> B plain text.\n\n- bullet one\n- bullet two");
    IncrementalParser parser;
    auto update = parser.reset(card);
    check(update.has_value(), "raw html doc reset");
    check(parser.blocks().size() >= 3, "raw html doc blocks");
    const QString html = joinedHtml(parser);
    check(!html.contains(QStringLiteral("<path>")), "raw path not rendered as html");
    const QString allPlain = docPlainText(html);
    check(allPlain.contains(QStringLiteral("A <path> B plain text.")),
          "plain text keeps literal html tag");
    check(allPlain.contains(QStringLiteral("bullet one")), "list item one preserved");
    check(allPlain.contains(QStringLiteral("bullet two")), "list item two preserved");
}

// 长表格（表头 + 分隔线 + ≥32 行触发 trySplitSimpleTableSource 拆分路径）与流式
// 增量路径都必须与小表格发同一套结构类标签：table.sd-table、无 border= 表现属性。
void testLongTableEmitsStructuralClasses() {
    QStringList rows;
    for (int i = 0; i < 40; ++i) rows << QStringLiteral("| r%1 | v%1 |").arg(i);
    const QString table = QStringLiteral("| A | B |\n| --- | --- |\n") +
                          rows.join(QLatin1Char('\n')) + QStringLiteral("\n");
    IncrementalParser parser;
    auto update = parser.reset(table);
    check(update.has_value(), "long table reset");
    const QString html = joinedHtml(parser);
    check(html.contains(QStringLiteral("<table class=\"sd-table\">")),
          "long table (split path) carries sd-table");
    check(!html.contains(QStringLiteral("border=")),
          "long table (split path) carries no border attr");
    // 流式：逐行追加到同一解析器，完成后产出同一套标签
    IncrementalParser streaming;
    QString src = QStringLiteral("| A | B |\n| --- | --- |\n");
    check(streaming.reset(src).has_value(), "streamed long table reset");
    for (int i = 0; i < 40; ++i) {
        src += QStringLiteral("| r%1 | v%1 |\n").arg(i);
        check(streaming.append(QStringLiteral("| r%1 | v%1 |\n").arg(i)).has_value(),
              "streamed row");
    }
    const QString streamed = joinedHtml(streaming);
    check(streamed.contains(QStringLiteral("<table class=\"sd-table\">")),
          "streamed long table carries sd-table");
    check(!streamed.contains(QStringLiteral("border=")),
          "streamed long table carries no border attr");
}

// 旧 MarkdownCompat.escapeHtmlTags（QuickIdea Text.MarkdownText 预转义桥，已退役）的
// 回归用例按 StreamDown 语义迁此：原始 HTML 由 core 渲染器转义为字面文本；code
// span / fence / 缩进代码内容不被二次处理；自动链接、邮箱与尖括号链接目的地仍是
// 链接；链接引用定义按 CommonMark 消费且不泄漏字面量。断言面从「预转义后的
// Markdown 串」改为 renderMarkdownToRichText 输出的 HTML（空串即无输出）。
void testRawHtmlBridgeRegressions() {
    RenderOptions options;

    const std::vector<std::pair<QString, QString>> htmlCases{
        // 比较运算符的 < 不是标签，与普通文本一起转义
        {QStringLiteral("a < b and 1 < 2"), QStringLiteral("<p>a &lt; b and 1 &lt; 2</p>")},
        {QStringLiteral("plain <path> tail"), QStringLiteral("<p>plain &lt;path&gt; tail</p>")},
        // 行内代码内容只转义不解析（多行 code span 换行按 CommonMark 折叠为空格）
        {QStringLiteral("keep `a <path> b` intact"),
         QStringLiteral("<p>keep <code>a &lt;path&gt; b</code> intact</p>")},
        {QStringLiteral("use `<code>` and <path> then plain"),
         QStringLiteral("<p>use <code>&lt;code&gt;</code> and &lt;path&gt; then plain</p>")},
        {QStringLiteral("a `open\n<path>` and <path>"),
         QStringLiteral("<p>a <code>open &lt;path&gt;</code> and &lt;path&gt;</p>")},
        {QStringLiteral("`unclosed <path>"), QStringLiteral("<p>`unclosed &lt;path&gt;</p>")},
        // 模板标签与流式半截标签都字面显示
        {QStringLiteral("<T> and <path"), QStringLiteral("<p>&lt;T&gt; and &lt;path</p>")},
        // 反斜杠转义与实体都渲染为字面 <path>
        {QStringLiteral("\\<path> and &lt;path&gt;"),
         QStringLiteral("<p>&lt;path&gt; and &lt;path&gt;</p>")},
        // 缩进代码 / 围栏代码（含围栏紧接缩进代码、私有区令牌不破围栏上下文）
        {QStringLiteral("text\n\n    <path>\n"),
         QStringLiteral("<p>text</p><pre>&lt;path&gt;\n</pre>")},
        {QStringLiteral("```js\nlet p = a <b>;\n```\n\n~~~\n<path>\n~~~\n"),
         QStringLiteral("<pre>let p = a &lt;b&gt;;\n</pre><pre>&lt;path&gt;\n</pre>")},
        {QStringLiteral("```\ncode\n```\n    <path>\n"),
         QStringLiteral("<pre>code\n</pre><pre>&lt;path&gt;\n</pre>")},
        {QStringLiteral("~~~\nuse \uE0000\uE001 then <path>\n~~~\n"),
         QStringLiteral("<pre>use \uE0000\uE001 then &lt;path&gt;\n</pre>")},
        // 自动链接 / 邮箱保持为链接（mailto 在 scheme 白名单内）
        {QStringLiteral("<https://example.com/a> <a@b.com> <mailto:a@b.com>"),
         QStringLiteral("<p><a href=\"https://example.com/a\">https://example.com/a</a> "
                        "<a href=\"mailto:a@b.com\">a@b.com</a> "
                        "<a href=\"mailto:a@b.com\">mailto:a@b.com</a></p>")},
        // 尖括号链接目的地是 Markdown 语法而非 HTML 标签：链接 / 图片不被破坏
        {QStringLiteral("[x](<path>) and ![y](<docs/a.md>)"),
         QStringLiteral("<p><a href=\"path\">x</a> and <img src=\"docs/a.md\" alt=\"y\"/></p>")},
        {QStringLiteral("[x](\n  <path>)"), QStringLiteral("<p><a href=\"path\">x</a></p>")},
        // 未闭合 / 不成链接的尖括号文本按字面转义（软换行渲染为空格）
        {QStringLiteral("see [x](<path> tail"), QStringLiteral("<p>see [x](&lt;path&gt; tail</p>")},
        {QStringLiteral("see [x](\n<path> tail"),
         QStringLiteral("<p>see [x]( &lt;path&gt; tail</p>")},
        {QStringLiteral("see [x](\n\n<path> tail"),
         QStringLiteral("<p>see [x](</p><p>&lt;path&gt; tail</p>")},
        // 段落中间 / 正文之后的 [id]: 不是引用定义
        {QStringLiteral("foo\n[id]:\n<path> tail"),
         QStringLiteral("<p>foo [id]: &lt;path&gt; tail</p>")},
        {QStringLiteral("foo [id]: <path> tail"),
         QStringLiteral("<p>foo [id]: &lt;path&gt; tail</p>")},
        // 引用定义被消费，不输出任何内容（含目的地换行、连续定义、标题 / 围栏之后）
        {QStringLiteral("[id]: <path>\n"), QString()},
        {QStringLiteral("[id]:\n<path>\n"), QString()},
        {QStringLiteral("[a]: <path>\n[b]: <path>\n"), QString()},
        {QStringLiteral("# Title\n[id]: <path>\n"), QStringLiteral("<h1>Title</h1>")},
        {QStringLiteral("```\ncode\n```\n[id]: <path>\n"), QStringLiteral("<pre>code\n</pre>")},
        {QString(), QString()},
    };
    for (const auto &[input, expectedHtml] : htmlCases) {
        const auto result = renderMarkdownToRichText(input, options);
        if (result.html != expectedHtml) {
            std::fprintf(stderr, "html mismatch for: %s\n  got:      %s\n  expected: %s\n",
                         qPrintable(input), qPrintable(result.html), qPrintable(expectedHtml));
        }
        check(result.html == expectedHtml, "retired bridge case renders expected html");
        check(!result.hasMath, "retired bridge case has no math");
    }

    // 行首闭合标签起 HTML block：整块字面转义、不作为标记透传；块内换行以真
    // <br/> 保留行结构（非字面文本），块尾换行（cmark 字面量的块终止符）不产生空行。
    const std::vector<std::pair<QString, QString>> blockCases{
        {QStringLiteral("</div> <!-- c --> <!DOCTYPE html> <?xml?>"),
         QStringLiteral(
             "<p>&lt;/div&gt; &lt;!-- c --&gt; &lt;!DOCTYPE html&gt; &lt;?xml?&gt;</p>")},
        {QStringLiteral("<div>\nline 2\n</div>\n"),
         QStringLiteral("<p>&lt;div&gt;<br/>line 2<br/>&lt;/div&gt;</p>")},
        {QStringLiteral("<!-- note -->\n\nafter"),
         QStringLiteral("<p>&lt;!-- note --&gt;</p><p>after</p>")},
    };
    for (const auto &[input, expectedHtml] : blockCases) {
        const auto result = renderMarkdownToRichText(input, options);
        if (result.html != expectedHtml) {
            std::fprintf(stderr, "html block mismatch for: %s\n  got:      %s\n  expected: %s\n",
                         qPrintable(input), qPrintable(result.html), qPrintable(expectedHtml));
        }
        check(result.html == expectedHtml, "raw html block escaped, no trailing break");
        check(!result.html.contains(QStringLiteral("</div>")) &&
                  !result.html.contains(QStringLiteral("<!--")) &&
                  !result.html.contains(QStringLiteral("<!DOCTYPE")),
              "raw html block never passed through as markup");
    }
}

void testParserStreaming() {
    const QString markdown = QStringLiteral(
        "# Heading\n\n"
        "First paragraph with **bold** and $x^2$.\n\n"
        "- item one\n"
        "- item two\n\n"
        "```python\n"
        "def f():\n    return 1\n"
        "```\n\n"
        "Final paragraph.\n");

    IncrementalParser full;
    auto fullUpdate = full.reset(markdown);
    check(fullUpdate.has_value(), "full reset succeeds");
    check(joinedSources(full) == markdown, "full source concat equals input");
    check(full.blocks().size() >= 5, "full doc block count");

    std::vector<qsizetype> chunkSizes{1, 2, 5, 3, 7, 11, 13, 17, 19, 23};
    IncrementalParser streamed;
    qsizetype pos = 0;
    size_t chunkIndex = 0;
    while (pos < markdown.size()) {
        const qsizetype size =
            std::min(chunkSizes[chunkIndex % chunkSizes.size()], markdown.size() - pos);
        auto update = streamed.append(QStringView(markdown).mid(pos, size));
        check(update.has_value(), "streaming append succeeds");
        pos += size;
        ++chunkIndex;
    }
    (void)streamed.finish();
    check(joinedSources(streamed) == markdown, "streamed source concat equals input");
    check(blocksEquivalent(streamed.blocks(), full.blocks()), "streamed blocks equal full parse");

    // Incomplete fence then closed fence.
    IncrementalParser fence;
    check(fence.append(QStringLiteral("```js\nconst a = 1;\n")).has_value(), "fence open append");
    check(fence.blocks().size() == 1, "fence open single block");
    if (!fence.blocks().empty()) {
        const Block &block = fence.blocks().front();
        check(block.kind == BlockKind::CodeBlock, "fence kind code");
        check(block.language == QStringLiteral("js"), "fence language");
        check(block.status == BlockStatus::Incomplete, "open fence incomplete");
        check(block.text.contains(QStringLiteral("const a = 1;")), "fence body");
    }
    check(fence.append(QStringLiteral("```")).has_value(), "fence close append");
    if (!fence.blocks().empty()) {
        const Block &block = fence.blocks().back();
        check(block.status == BlockStatus::Normal, "closed fence normal status");
    }

    // Math block and inline math flag.
    IncrementalParser mathParser;
    check(mathParser.reset(QStringLiteral("$$\nE=mc^2\n$$")).has_value(), "math block reset");
    if (!mathParser.blocks().empty()) {
        const Block &block = mathParser.blocks().front();
        check(block.kind == BlockKind::MathBlock, "math block kind");
        check(block.tex == QStringLiteral("E=mc^2"), "math block tex");
        check(block.text == QStringLiteral("E=mc^2"), "math block text exposed");
    }
    IncrementalParser bracketMathParser;
    check(bracketMathParser.reset(QStringLiteral("\\[\nE=mc^2\n\\]")).has_value(),
          "bracket math block reset");
    if (!bracketMathParser.blocks().empty()) {
        const Block &block = bracketMathParser.blocks().front();
        check(block.kind == BlockKind::MathBlock, "bracket math block kind");
        check(block.tex == QStringLiteral("E=mc^2"), "bracket math block tex");
    }
    bool sawMath = false;
    for (const Block &block : full.blocks()) sawMath = sawMath || block.hasMath;
    check(sawMath, "inline math flagged in document");
}

void testLimitsAndDocument() {
    ParseLimits smallLimits;
    smallLimits.maxSourceBytes = 32;
    IncrementalParser limited(smallLimits);
    auto ok = limited.reset(QStringLiteral("short"));
    check(ok.has_value(), "small limit accepts short");
    auto tooBig = limited.append(QString(64, QLatin1Char('a')));
    check(!tooBig.has_value(), "limit rejects oversized append");
    check(tooBig.error().code == ParseErrorCode::SourceTooLarge, "limit error code");

    StreamDocument doc;
    doc.setBreaks(true);
    doc.setMarkdown(QStringLiteral("# One\n\nTwo"));
    check(doc.count() >= 2, "document counts blocks");
    check(doc.firstBlockText() == QStringLiteral("# One"), "first block text");
    check(doc.source() == QStringLiteral("# One\n\nTwo"), "document source roundtrip");

    StreamDocument hidden;
    hidden.setActive(false);
    hidden.setMarkdown(QStringLiteral("hello"));
    check(hidden.count() == 0, "inactive setMarkdown buffers");
    hidden.append(QStringLiteral(" world"));
    check(hidden.count() == 0, "inactive append buffers");
    hidden.setActive(true);
    check(hidden.count() == 1, "active flush parses once");
    check(hidden.source() == QStringLiteral("hello world"), "hidden append preserved");
    if (hidden.count() == 1) {
        const QModelIndex idx = hidden.index(0, 0);
        check(hidden.data(idx, static_cast<int>(StreamDocument::Roles::HtmlRole))
                  .toString()
                  .contains(QStringLiteral("hello")),
              "hidden flushed html");
    }

    StreamDocument truncatedDoc;
    ParseLimits docLimits;
    docLimits.maxSourceBytes = 16;
    truncatedDoc.setParseLimits(docLimits);
    truncatedDoc.setMarkdown(QString(32, QLatin1Char('b')));
    check(truncatedDoc.truncated(), "truncated doc state");
}

void testListTableTail() {
    RenderOptions options;
    QStringList items;
    for (int i = 0; i < 50; ++i) items.append(QStringLiteral("- item %1").arg(i));
    const QString listDoc = items.join(QLatin1Char('\n'));
    IncrementalParser full;
    check(full.reset(listDoc).has_value(), "long list reset");
    IncrementalParser streamed;
    qsizetype pos = 0;
    while (pos < listDoc.size()) {
        const qsizetype chunk = std::min<qsizetype>(17, listDoc.size() - pos);
        check(streamed.append(QStringView(listDoc).mid(pos, chunk)).has_value(),
              "long list append");
        pos += chunk;
    }
    (void)streamed.finish();
    check(blocksEquivalent(streamed.blocks(), full.blocks()), "long list streaming equivalence");

    const QString table = QStringLiteral("| A | B |\n| --- | --- |\n") + []() {
        QString rows;
        for (int i = 0; i < 20; ++i) rows += QStringLiteral("| row%1 | val%1 |\n").arg(i);
        return rows;
    }();
    IncrementalParser tableFull;
    check(tableFull.reset(table).has_value(), "table reset");
    IncrementalParser tableStream;
    pos = 0;
    while (pos < table.size()) {
        const qsizetype chunk = std::min<qsizetype>(23, table.size() - pos);
        check(tableStream.append(QStringView(table).mid(pos, chunk)).has_value(), "table append");
        pos += chunk;
    }
    (void)tableStream.finish();
    check(blocksEquivalent(tableStream.blocks(), tableFull.blocks()),
          "table streaming equivalence");
}

void testPlainTextBlocks() {
    IncrementalParser parser;
    const QString markdown = QStringLiteral(
        "# Title\n\nplain paragraph\n\n- one\n- two\n\n**bold**\n\n"
        "| A | B |\n| --- | --- |\n| 1 | 2 |\n");
    check(parser.reset(markdown).has_value(), "plain block reset");
    const std::vector<Block> &blocks = parser.blocks();
    check(blocks.size() == 5, "plain block count");
    if (blocks.size() == 5) {
        check(blocks[0].plainTextOnly && blocks[0].headingLevel == 1,
              "plain heading flag and level");
        check(blocks[1].plainTextOnly && blocks[1].headingLevel == 0, "plain paragraph flag");
        check(blocks[2].plainTextOnly && blocks[2].text.contains(QStringLiteral("• one")),
              "plain list flag and bullet text");
        check(!blocks[3].plainTextOnly, "bold paragraph is not plain-only");
        check(!blocks[4].plainTextOnly, "table is not plain-only");
    }
}

void testInlineMathTokens() {
    IncrementalParser parser;
    const QString markdown = QStringLiteral("cost $E=mc^2$ and `$code$` then $$\\sum_i x_i$$ end");
    check(parser.reset(markdown).has_value(), "math token reset");
    check(parser.blocks().size() == 1, "math token single block");
    if (!parser.blocks().empty()) {
        const Block &block = parser.blocks().front();
        check(block.hasMath, "math token hasMath flag");
        check(block.mathTokens.size() == 2, "math token count (skips code span)");
        if (block.mathTokens.size() == 2) {
            const InlineMathToken &inlineTok = block.mathTokens.at(0);
            check(
                block.source.mid(inlineTok.offset, inlineTok.length) == QStringLiteral("$E=mc^2$"),
                "inline math token span");
            check(block.source.mid(inlineTok.texOffset, inlineTok.texLength) ==
                      QStringLiteral("E=mc^2"),
                  "inline math token tex span");
            check(!inlineTok.display, "inline math token display false");
            const InlineMathToken &displayTok = block.mathTokens.at(1);
            check(displayTok.display, "display math token flag");
            check(block.source.mid(displayTok.texOffset, displayTok.texLength).trimmed() ==
                      QStringLiteral("\\sum_i x_i"),
                  "display math token tex span");
        }
    }
    const auto escaped = renderMarkdownToRichText(QStringLiteral("cost \\$5 and $6"), {});
    check(!escaped.hasMath, "escaped dollar is not math");
    const auto paren = renderMarkdownToRichText(QStringLiteral("a \\(x+y\\) b \\(z\\) c"), {});
    check(paren.hasMath, "paren inline math tokens detected");
    check(contains(paren.html, QStringLiteral("data-tex=\"x+y\"")), "first paren token");
    check(contains(paren.html, QStringLiteral("data-tex=\"z\"")), "second paren token");
}

void testContainerFreezing() {
    QString longListDoc;
    for (int i = 0; i < 40; ++i) longListDoc += QStringLiteral("- item %1\n").arg(i);
    IncrementalParser resetList;
    check(resetList.reset(longListDoc).has_value(), "flat list reset");
    check(resetList.blocks().size() == 40, "long flat list split into item blocks");
    check(joinedSources(resetList) == longListDoc, "flat list source concat");
    IncrementalParser streamList;
    qsizetype pos = 0;
    while (pos < longListDoc.size()) {
        const qsizetype chunk = std::min<qsizetype>(17, longListDoc.size() - pos);
        check(streamList.append(QStringView(longListDoc).mid(pos, chunk)).has_value(),
              "list append");
        pos += chunk;
    }
    (void)streamList.finish();
    check(blocksEquivalent(streamList.blocks(), resetList.blocks()),
          "flat list streaming equivalence");
    check(joinedSources(streamList) == longListDoc, "flat list streamed source concat");

    const QString smallList = QStringLiteral("- item one\n- item two\n");
    IncrementalParser smallParser;
    check(smallParser.reset(smallList).has_value(), "small list reset");
    check(smallParser.blocks().size() == 1, "small list stays one block");
    check(joinedSources(smallParser) == smallList, "small list source concat");

    const QString listWithBlank = longListDoc + QStringLiteral("\nPara\n");
    IncrementalParser resetBlank;
    check(resetBlank.reset(listWithBlank).has_value(), "list blank reset");
    check(resetBlank.blocks().size() == 41, "list trailing blank split keeps paragraph");
    IncrementalParser streamBlank;
    pos = 0;
    while (pos < listWithBlank.size()) {
        const qsizetype chunk = std::min<qsizetype>(23, listWithBlank.size() - pos);
        check(streamBlank.append(QStringView(listWithBlank).mid(pos, chunk)).has_value(),
              "list blank append");
        pos += chunk;
    }
    (void)streamBlank.finish();
    check(blocksEquivalent(streamBlank.blocks(), resetBlank.blocks()),
          "list trailing blank streaming equivalence");

    const QString loose = QStringLiteral("- a\n\n- b\n");
    IncrementalParser looseParser;
    check(looseParser.reset(loose).has_value(), "loose list reset");
    check(looseParser.blocks().size() == 1, "loose list stays whole block");

    QString longTableDoc = QStringLiteral("| A | B |\n| --- | --- |\n");
    for (int i = 0; i < 34; ++i) longTableDoc += QStringLiteral("| %1 | %2 |\n").arg(i).arg(i * 2);
    IncrementalParser resetTable;
    check(resetTable.reset(longTableDoc).has_value(), "table split reset");
    check(resetTable.blocks().size() == 35, "long table header + row blocks");
    check(joinedSources(resetTable) == longTableDoc, "table split source concat");
    IncrementalParser streamTable;
    pos = 0;
    while (pos < longTableDoc.size()) {
        const qsizetype chunk = std::min<qsizetype>(19, longTableDoc.size() - pos);
        check(streamTable.append(QStringView(longTableDoc).mid(pos, chunk)).has_value(),
              "table append");
        pos += chunk;
    }
    (void)streamTable.finish();
    check(blocksEquivalent(streamTable.blocks(), resetTable.blocks()),
          "table split streaming equivalence");
    for (const Block &block : resetTable.blocks()) {
        check(block.html.contains(QStringLiteral("<table")), "table fragment rendered as table");
    }

    const QString smallTable = QStringLiteral("| A | B |\n| --- | --- |\n| 1 | 2 |\n");
    IncrementalParser smallTableParser;
    check(smallTableParser.reset(smallTable).has_value(), "small table reset");
    check(smallTableParser.blocks().size() == 1, "small table stays one block");
    check(smallTableParser.blocks().front().html.contains(QStringLiteral("<table")),
          "small table rendered as table");

    const QString tableThenPara = longTableDoc + QStringLiteral("\nAfter\n");
    IncrementalParser resetTablePara;
    check(resetTablePara.reset(tableThenPara).has_value(), "table+para reset");
    IncrementalParser streamTablePara;
    pos = 0;
    while (pos < tableThenPara.size()) {
        const qsizetype chunk = std::min<qsizetype>(29, tableThenPara.size() - pos);
        check(streamTablePara.append(QStringView(tableThenPara).mid(pos, chunk)).has_value(),
              "table+para append");
        pos += chunk;
    }
    (void)streamTablePara.finish();
    check(blocksEquivalent(streamTablePara.blocks(), resetTablePara.blocks()),
          "table followed by paragraph equivalence");
}

void testDeferredRender() {
    ParseLimits limits;
    limits.maxTailRenderBytes = 64;
    StreamDocument doc;
    doc.setParseLimits(limits);
    QString longPara;
    for (int i = 0; i < 20; ++i) longPara += QStringLiteral("deferred tail content ");
    doc.append(longPara);
    check(doc.count() == 1, "deferred doc one block");
    check(!doc.blocks().empty() && doc.blocks().back().status == BlockStatus::Deferred,
          "deferred block status while streaming");
    if (!doc.blocks().empty()) {
        check(doc.blocks().back().html.isEmpty(), "deferred block skips sync html");
        check(doc.blocks().back().text == longPara, "deferred block plain text raw source");
    }
    QElapsedTimer waitTimer;
    waitTimer.start();
    while (waitTimer.elapsed() < 1500 && !doc.blocks().empty() &&
           !doc.blocks().back().html.contains(QStringLiteral("<p>"))) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        QThread::msleep(5);
    }
    check(!doc.blocks().empty() &&
              doc.blocks().back().html.contains(QStringLiteral("deferred tail content")),
          "deferred worker renders html asynchronously");
    doc.finishStreaming();
    check(!doc.blocks().empty() && doc.blocks().back().status == BlockStatus::Normal,
          "finish settles deferred block");
    check(!doc.blocks().empty() &&
              doc.blocks().back().html.contains(QStringLiteral("<p>deferred tail content")),
          "finish renders rich text");
}

void testUnicodeFuzz() {
    const QStringList alphabet{
        QStringLiteral("a"),      QStringLiteral("中"),     QStringLiteral(" "),
        QStringLiteral("\n"),     QStringLiteral("*"),      QStringLiteral("_"),
        QStringLiteral("#"),      QStringLiteral("-"),      QStringLiteral("1."),
        QStringLiteral(">"),      QStringLiteral("|"),      QStringLiteral("$"),
        QStringLiteral("`"),      QStringLiteral("["),      QStringLiteral("]"),
        QStringLiteral("("),      QStringLiteral(")"),      QStringLiteral("\\"),
        QStringLiteral("<!--"),   QStringLiteral("<path>"), QStringLiteral("&"),
        QStringLiteral("$$"),     QStringLiteral("```"),    QStringLiteral("é"),
        QStringLiteral("\u0301"), QStringLiteral("😀"),     QStringLiteral("\r"),
    };
    std::seed_seq seed{0x5EEDu};
    std::mt19937 rng(seed);
    for (int caseIndex = 0; caseIndex < 80; ++caseIndex) {
        const int len = static_cast<int>(rng() % 120u);
        QString input;
        for (int i = 0; i < len; ++i)
            input +=
                alphabet.at(static_cast<qsizetype>(rng() % static_cast<unsigned>(alphabet.size())));
        if (caseIndex % 9 == 0) input += QChar(0xD800);  // lone surrogate tolerance
        IncrementalParser full;
        if (!full.reset(input)) {
            check(false, "fuzz reset must succeed within limits");
            continue;
        }
        IncrementalParser streamed;
        qsizetype pos = 0;
        bool appendOk = true;
        while (pos < input.size()) {
            const qsizetype chunk = std::max<qsizetype>(1, static_cast<qsizetype>(rng() % 9u));
            const auto update =
                streamed.append(QStringView(input).mid(pos, std::min(chunk, input.size() - pos)));
            if (!update) {
                appendOk = false;
                break;
            }
            pos += std::min(chunk, input.size() - pos);
        }
        (void)streamed.finish();
        check(appendOk, "fuzz streaming append succeeds");
        if (!appendOk) continue;
        check(joinedSources(full) == input, "fuzz full source concat");
        check(joinedSources(streamed) == input, "fuzz streamed source concat");
        if (!blocksEquivalent(streamed.blocks(), full.blocks())) {
            std::fprintf(stderr, "FUZZ MISMATCH case=%d input=[%s] full=%zu streamed=%zu\n",
                         caseIndex, qPrintable(input), full.blocks().size(),
                         streamed.blocks().size());
        }
        check(blocksEquivalent(streamed.blocks(), full.blocks()), "fuzz streaming equivalence");
    }
}

void testSpecFile(const QString &path) {
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly | QIODevice::Text)) {
        std::fprintf(stderr, "spec file not readable: %s\n", qPrintable(path));
        ++g_failures;
        return;
    }
    QTextStream in(&file);
    int examples = 0;
    while (!in.atEnd()) {
        const QString line = in.readLine();
        if (!line.contains(QStringLiteral("example")) ||
            !line.trimmed().startsWith(QStringLiteral("``")))
            continue;
        QString markdown;
        QString mdLine;
        while (!in.atEnd()) {
            mdLine = in.readLine();
            if (mdLine == QStringLiteral(".")) break;
            if (!markdown.isEmpty()) markdown += QLatin1Char('\n');
            markdown += mdLine;
        }
        // consume expected html until closing fence
        QString closing;
        while (!in.atEnd()) {
            closing = in.readLine();
            if (closing.trimmed().startsWith(QStringLiteral("``"))) break;
        }
        if (markdown.endsWith(QLatin1String("\n"))) markdown.chop(1);
        ++examples;
        IncrementalParser parser;
        const auto update = parser.reset(markdown);
        if (!update) {
            std::fprintf(stderr, "spec example %d reset failed\n", examples);
            ++g_failures;
            continue;
        }
        if (joinedSources(parser) != markdown) {
            std::fprintf(stderr, "spec example %d source roundtrip mismatch\n", examples);
            ++g_failures;
        }
        const QString html = joinedHtml(parser);
        if (html.contains(QStringLiteral("<script"), Qt::CaseInsensitive)) {
            std::fprintf(stderr, "spec example %d raw script leaked\n", examples);
            ++g_failures;
        }
        // streaming equivalence on a deterministic stride
        IncrementalParser streamed;
        qsizetype pos = 0;
        while (pos < markdown.size()) {
            const qsizetype chunk = std::min<qsizetype>(11, markdown.size() - pos);
            if (!streamed.append(QStringView(markdown).mid(pos, chunk))) {
                std::fprintf(stderr, "spec example %d stream append failed\n", examples);
                ++g_failures;
                break;
            }
            pos += chunk;
        }
        (void)streamed.finish();
        if (!blocksEquivalent(streamed.blocks(), parser.blocks())) {
            std::fprintf(stderr, "spec example %d streaming equivalence mismatch\n", examples);
            ++g_failures;
        }
    }
    std::printf("spec.txt examples=%d\n", examples);
    if (examples == 0) {
        std::fprintf(stderr, "spec.txt had no examples\n");
        ++g_failures;
    }
}

void testReviewRegressions() {
    RenderOptions options;

    const auto tabScheme =
        renderMarkdownToRichText(QStringLiteral("[x](java\tscript:alert(1))"), options);
    check(!tabScheme.html.contains(QStringLiteral("<a ")), "malformed scheme rejected (tab)");
    const auto badScheme = renderMarkdownToRichText(QStringLiteral("[x](foo:bar)"), options);
    check(!badScheme.html.contains(QStringLiteral("<a ")), "non-whitelisted scheme rejected");
    const auto relativeLink = renderMarkdownToRichText(QStringLiteral("[x](/path:ok)"), options);
    check(relativeLink.html.contains(QStringLiteral("href=\"/path:ok\"")),
          "relative URL with colon after slash allowed");

    const auto mathMarkup = renderMarkdownToRichText(QStringLiteral("$a*b*c$"), options);
    check(mathMarkup.hasMath, "math with emphasis delimiters flagged");
    check(mathMarkup.html.contains(QStringLiteral("data-tex=\"a*b*c\"")),
          "math with emphasis delimiters rendered as math");
    check(!mathMarkup.html.contains(QStringLiteral("<i>b</i>")),
          "math content not split into emphasis");
    const auto mathAndEm = renderMarkdownToRichText(QStringLiteral("$a * b$ and *em*"), options);
    check(mathAndEm.html.contains(QStringLiteral("data-tex=\"a * b\"")) &&
              mathAndEm.html.contains(QStringLiteral("<i>em</i>")),
          "math and markup coexist");
    const auto mathInCode = renderMarkdownToRichText(QStringLiteral("`$a*b*c$`"), options);
    check(!mathInCode.hasMath, "code span math not tokenized");
    const auto mathInLink =
        renderMarkdownToRichText(QStringLiteral("[x](https://e.com/$a$)"), options);
    check(!mathInLink.hasMath && mathInLink.html.contains(QStringLiteral("/$a$")),
          "math scanner skips link destination");

    IncrementalParser mathBlock;
    check(mathBlock.reset(QStringLiteral("$$a$$\n后续文字")).has_value(), "math trailing reset");
    check(mathBlock.blocks().size() == 1, "math trailing single block");
    if (!mathBlock.blocks().empty()) {
        const Block &b = mathBlock.blocks().front();
        check(b.kind == BlockKind::Markdown, "closed $$ with trailing text degrades to markdown");
        check(b.html.contains(QStringLiteral("后续文字")), "trailing text preserved");
    }
    IncrementalParser incompleteMath;
    check(incompleteMath.append(QStringLiteral("$$\nE=mc")).has_value(), "streaming math append");
    check(!incompleteMath.blocks().empty() &&
              incompleteMath.blocks().front().kind == BlockKind::MathBlock &&
              incompleteMath.blocks().front().status == BlockStatus::Incomplete,
          "streaming unclosed $$ stays incomplete math");
    (void)incompleteMath.finish();
    check(!incompleteMath.blocks().empty() &&
              incompleteMath.blocks().front().kind == BlockKind::Markdown,
          "finish unclosed $$ degrades to markdown");

    const QString defDoc = QStringLiteral("[foo]\n\n[foo]: /url");
    IncrementalParser defReset;
    check(defReset.reset(defDoc).has_value(), "ref def reset");
    IncrementalParser defStream;
    qsizetype pos = 0;
    bool sawReset = false;
    while (pos < defDoc.size()) {
        const qsizetype chunk = std::min<qsizetype>(5, defDoc.size() - pos);
        auto up = defStream.append(QStringView(defDoc).mid(pos, chunk));
        check(up.has_value(), "ref def append");
        if (up && up->fullReset) sawReset = true;
        pos += chunk;
    }
    (void)defStream.finish();
    check(sawReset, "new reference definition triggers full reset");
    check(blocksEquivalent(defStream.blocks(), defReset.blocks()), "ref def streaming equivalence");

    IncrementalParser codeBracket;
    const QString codeDoc = QStringLiteral("```\ndict[k]: v\n```\n");
    check(codeBracket.reset(codeDoc).has_value(), "code colon reset");
    auto codeAppend = codeBracket.append(QStringLiteral("next paragraph"));
    check(codeAppend.has_value() && !codeAppend->fullReset,
          "code block ]: does not trigger full reset");

    ParseLimits byteLimits;
    byteLimits.maxSourceBytes = 8;
    IncrementalParser byteParser(byteLimits);
    auto tooManyBytes = byteParser.reset(QStringLiteral("中文中文"));
    check(!tooManyBytes.has_value() && tooManyBytes.error().code == ParseErrorCode::SourceTooLarge,
          "maxSourceBytes counts UTF-8 bytes");

    ParseLimits depthLimits;
    depthLimits.maxNestingDepth = 2;
    IncrementalParser depthParser(depthLimits);
    auto tooDeep = depthParser.reset(QStringLiteral("> > > x"));
    check(!tooDeep.has_value() && tooDeep.error().code == ParseErrorCode::NestingTooDeep,
          "maxNestingDepth enforced");

    ParseLimits fenceLimits;
    fenceLimits.maxFenceBytes = 8;
    IncrementalParser fenceParser(fenceLimits);
    auto tooWideFence = fenceParser.reset(QStringLiteral("```\n123456789\n```"));
    check(!tooWideFence.has_value() && tooWideFence.error().code == ParseErrorCode::SourceTooLarge,
          "maxFenceBytes enforced");

    IncrementalParser existingDef;
    check(existingDef.reset(defDoc).has_value(), "existing def reset");
    auto afterDef = existingDef.append(QStringLiteral("\n\n[foo]"));
    check(afterDef.has_value() && !afterDef->fullReset,
          "document with existing definition appends without full reset");

    StreamDocument asyncDoc;
    asyncDoc.setMarkdownAsync(QStringLiteral("hello async"));
    check(asyncDoc.source() == QStringLiteral("hello async"),
          "async document exposes pending source while parsing");
    QElapsedTimer asyncWait;
    asyncWait.start();
    while (asyncWait.elapsed() < 1500 && asyncDoc.count() == 0) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        QThread::msleep(5);
    }
    check(asyncDoc.count() == 1 &&
              asyncDoc.blocks().front().html.contains(QStringLiteral("hello async")),
          "async markdown parse installs blocks");
    asyncDoc.setMarkdownAsync(QStringLiteral("stale async"));
    asyncDoc.setMarkdown(QStringLiteral("sync wins"));
    QElapsedTimer staleWait;
    staleWait.start();
    while (staleWait.elapsed() < 150) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        QThread::msleep(5);
    }
    check(asyncDoc.source() == QStringLiteral("sync wins"),
          "stale async parse does not overwrite newer markdown");
    StreamDocument hiddenAsync;
    hiddenAsync.setActive(false);
    hiddenAsync.setMarkdownAsync(QStringLiteral("hidden async body"));
    QElapsedTimer hiddenWait;
    hiddenWait.start();
    while (hiddenWait.elapsed() < 100) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        QThread::msleep(5);
    }
    check(hiddenAsync.count() == 0, "inactive async markdown stays buffered");
    hiddenAsync.setActive(true);
    check(hiddenAsync.count() == 1 && hiddenAsync.source() == QStringLiteral("hidden async body"),
          "inactive async markdown flushes once visible");

    StreamDocument preserved;
    preserved.setMarkdown(QStringLiteral("# A\n\ntext"));
    const int beforeCount = preserved.count();
    preserved.setParseLimits(ParseLimits{});
    check(preserved.count() == beforeCount && preserved.source() == QStringLiteral("# A\n\ntext"),
          "setParseLimits preserves existing content");
    StreamDocument preservedHidden;
    preservedHidden.setActive(false);
    preservedHidden.setMarkdown(QStringLiteral("hidden body"));
    preservedHidden.setParseLimits(ParseLimits{});
    preservedHidden.setActive(true);
    check(preservedHidden.count() == 1 && preservedHidden.source() == QStringLiteral("hidden body"),
          "setParseLimits preserves hidden pending content");
}

}  // namespace

int main(int argc, char **argv) {
    QGuiApplication app(argc, argv);
    testRendererBasics();
    testEmptyListItemsSurviveQt();
    testRawHtmlEscaping();
    testRawHtmlBridgeRegressions();
    testLongTableEmitsStructuralClasses();
    testParserStreaming();
    testLimitsAndDocument();
    testListTableTail();
    testPlainTextBlocks();
    testInlineMathTokens();
    testReviewRegressions();
    testContainerFreezing();
    testDeferredRender();
    testUnicodeFuzz();
    QString specPath = qEnvironmentVariable("STREAMDOWN_SPEC_TXT");
    if (specPath.isEmpty() && argc > 1) specPath = QString::fromLocal8Bit(argv[1]);
    if (!specPath.isEmpty()) testSpecFile(specPath);
    if (g_failures == 0) {
        std::printf("streamdown core tests: ALL PASS\n");
        return 0;
    }
    std::fprintf(stderr, "streamdown core tests: %d failure(s)\n", g_failures);
    return 1;
}

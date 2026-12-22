// markdown_split_test：块级 markdown/行内数学切分 C++ 单例回归（原
// Steer/thinking/MarkdownSplit.js 迁入 C++ 后的语义锁定）。纯控制台。
// 验证：ctest -R markdown_split 或 ./build/markdown_split_test
#include <QCoreApplication>
#include <QStringList>
#include <QVariantMap>
#include <cstdio>

#include "MarkdownSplit.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

QString blockField(const QVariantList &blocks, int index, const char *key) {
    return blocks.value(index).toMap().value(QLatin1String(key)).toString();
}

qlonglong blockStart(const QVariantList &blocks, int index) {
    return blocks.value(index).toMap().value(QStringLiteral("start")).toLongLong();
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    MarkdownSplit split;

    // ---- 块级 split：md + code/math/quote/hr 与宽松围栏 ----
    check(split.split(QString()).size() == 1 &&
              blockField(split.split(QString()), 0, "type") == QLatin1String("md") &&
              blockField(split.split(QString()), 0, "text").isEmpty() &&
              blockStart(split.split(QString()), 0) == 0,
          "split empty md");

    const QString doc = QStringLiteral(
        "intro\n```js\nconst a=1;\n```\n"
        "$$\nx^2\n$$\n> q1\n> q2\n---\nafter\n");
    const QVariantList blocks = split.split(doc);
    check(blocks.size() == 6, "split blocks count");
    check(blockField(blocks, 0, "type") == QLatin1String("md") &&
              blockField(blocks, 0, "text") == QLatin1String("intro") &&
              blockField(blocks, 0, "lang").isEmpty() && blockStart(blocks, 0) == 0,
          "split initial md");
    check(blockField(blocks, 1, "type") == QLatin1String("code") &&
              blockField(blocks, 1, "text") == QLatin1String("const a=1;") &&
              blockField(blocks, 1, "lang") == QLatin1String("js") && blockStart(blocks, 1) == 6,
          "split fenced code");
    check(blockField(blocks, 2, "type") == QLatin1String("math") &&
              blockField(blocks, 2, "text") == QLatin1String("x^2") && blockStart(blocks, 2) == 27,
          "split math fence");
    check(blockField(blocks, 3, "type") == QLatin1String("quote") &&
              blockField(blocks, 3, "text") == QStringLiteral("q1\nq2") &&
              blockStart(blocks, 3) == 37,
          "split quote strips marker and optional space");
    check(blockField(blocks, 4, "type") == QLatin1String("hr") &&
              blockField(blocks, 4, "text").isEmpty() && blockStart(blocks, 4) == 47,
          "split hr");
    check(blockField(blocks, 5, "type") == QLatin1String("md") &&
              blockField(blocks, 5, "text") == QLatin1String("after\n") &&
              blockStart(blocks, 5) == 51,
          "split trailing md");

    const QVariantList unclosed = split.split(QStringLiteral("```python\nx=1\n"));
    check(unclosed.size() == 1 && blockField(unclosed, 0, "type") == QLatin1String("code") &&
              blockField(unclosed, 0, "lang") == QLatin1String("python") &&
              blockField(unclosed, 0, "text") == QLatin1String("x=1\n"),
          "unclosed fence tolerates to EOF");
    const QVariantList nolang = split.split(QStringLiteral("```\nplain\n```"));
    check(nolang.size() == 1 && blockField(nolang, 0, "type") == QLatin1String("code") &&
              blockField(nolang, 0, "lang") == QLatin1String("text"),
          "code fence without language falls back to text");
    const QVariantList stars = split.split(QStringLiteral("***\n"));
    check(stars.size() == 2 && blockField(stars, 0, "type") == QLatin1String("hr") &&
              blockField(stars, 1, "type") == QLatin1String("md") &&
              blockField(stars, 1, "text").isEmpty(),
          "hr accepts stars and trailing empty md line matches JS split");

    // ---- splitIncremental：前缀保持只重拆尾块；前缀不成立全量 ----
    const QString prefix = QStringLiteral("intro\n");
    const QString synced = prefix + QStringLiteral("```js\na");
    const QString grown = prefix + QStringLiteral("```js\nabc\n```\n");
    const int tailStart = static_cast<int>(prefix.size());
    const QVariantMap inc = split.splitIncremental(synced, tailStart, grown);
    const QVariantList tail = inc.value(QStringLiteral("tail")).toList();
    check(!inc.value(QStringLiteral("full")).toBool() && tail.size() == 2 &&
              blockField(tail, 0, "type") == QLatin1String("code") &&
              blockField(tail, 0, "text") == QLatin1String("abc") &&
              blockStart(tail, 0) == tailStart && blockField(tail, 1, "type") == "md" &&
              blockField(tail, 1, "text").isEmpty() && blockStart(tail, 1) == 20,
          "splitIncremental reuses prefix and offsets tail");
    const QVariantMap reset =
        split.splitIncremental(synced, tailStart, QStringLiteral("rewritten"));
    check(reset.value(QStringLiteral("full")).toBool() &&
              blockField(reset.value(QStringLiteral("tail")).toList(), 0, "text") ==
                  QStringLiteral("rewritten"),
          "splitIncremental mismatch falls back full");

    // ---- inlineSegments / hasInlineMath ----
    const QVariantList segs1 = split.inlineSegments(QStringLiteral("a $x^2$ b"));
    check(segs1.size() == 3 && blockField(segs1, 0, "kind") == QLatin1String("text") &&
              blockField(segs1, 0, "text") == QLatin1String("a ") &&
              blockField(segs1, 1, "kind") == QLatin1String("math") &&
              blockField(segs1, 1, "tex") == QLatin1String("x^2") &&
              !segs1.value(1).toMap().value(QStringLiteral("display")).toBool() &&
              blockField(segs1, 2, "text") == QLatin1String(" b"),
          "inlineSegments math and text");
    const QVariantList segs2 = split.inlineSegments(QStringLiteral("$$\\frac{1}{2}$$"));
    check(segs2.size() == 1 && blockField(segs2, 0, "kind") == QLatin1String("math") &&
              segs2.value(0).toMap().value(QStringLiteral("display")).toBool() &&
              blockField(segs2, 0, "tex") == QStringLiteral("\\frac{1}{2}"),
          "inlineSegments display math");
    const QVariantList escaped = split.inlineSegments(QStringLiteral("\\$5 和 $10 价"));
    check(escaped.size() == 1 && blockField(escaped, 0, "kind") == QLatin1String("text") &&
              blockField(escaped, 0, "text") == QStringLiteral("\\$5 和 $10 价"),
          "inlineSegments escaped dollar and unclosed price literal");
    const QVariantList inCode = split.inlineSegments(QStringLiteral("use `$x$` here"));
    check(inCode.size() == 1 && blockField(inCode, 0, "kind") == QLatin1String("text") &&
              blockField(inCode, 0, "text") == QStringLiteral("use `$x$` here"),
          "inlineSegments ignores math inside code span");
    const QVariantList unclosedMath = split.inlineSegments(QStringLiteral("$unclosed"));
    check(unclosedMath.size() == 1 && blockField(unclosedMath, 0, "kind") == QLatin1String("text"),
          "inlineSegments unclosed dollar literal");
    const QVariantList spaceDelim = split.inlineSegments(QStringLiteral("$ x$ $y $"));
    check(spaceDelim.size() == 1 && blockField(spaceDelim, 0, "kind") == QLatin1String("text"),
          "inlineSegments rejects whitespace inside delimiters");
    check(!split.hasInlineMath(QStringLiteral("no math here")) &&
              split.hasInlineMath(QStringLiteral("has $x$")) &&
              !split.hasInlineMath(QStringLiteral("`$x$`")),
          "hasInlineMath detects math segments");

    // ---- escapeHtmlTags：Qt 6.12 MarkdownText 原始 HTML 标签绕过 ----
    check(split.escapeHtmlTags(QStringLiteral("a < b and 1 < 2")) ==
              QStringLiteral("a < b and 1 < 2"),
          "escapeHtmlTags leaves comparisons");
    check(split.escapeHtmlTags(QStringLiteral("plain <path> tail")) ==
              QStringLiteral("plain &lt;path> tail"),
          "escapeHtmlTags escapes html tag");
    check(split.escapeHtmlTags(QStringLiteral("</div> <!-- c --> <!DOCTYPE html> <?xml?>")) ==
              QStringLiteral("&lt;/div> &lt;!-- c --> &lt;!DOCTYPE html> &lt;?xml?>"),
          "escapeHtmlTags escapes closing/comment/declaration/pi");
    check(split.escapeHtmlTags(QStringLiteral("keep `a <path> b` intact")) ==
              QStringLiteral("keep `a <path> b` intact"),
          "escapeHtmlTags skips inline code");
    const QString fenced = QStringLiteral("```js\nlet p = a <b>;\n```\n\n~~~\n<path>\n~~~\n");
    check(split.escapeHtmlTags(fenced) == fenced, "escapeHtmlTags skips fenced code");
    const QString indented = QStringLiteral("text\n\n    <path>\n");
    check(split.escapeHtmlTags(indented) == indented, "escapeHtmlTags skips indented code");
    check(split.escapeHtmlTags(QStringLiteral("use `<code>` and <path> then plain")) ==
              QStringLiteral("use `<code>` and &lt;path> then plain"),
          "escapeHtmlTags skips code span but escapes prose tag");
    const QString links = QStringLiteral("<https://example.com/a> <a@b.com> <mailto:a@b.com>");
    check(split.escapeHtmlTags(links) == links, "escapeHtmlTags preserves autolinks and emails");
    const QString escapedText = QStringLiteral("\\<path> and &lt;path&gt;");
    check(split.escapeHtmlTags(escapedText) == escapedText,
          "escapeHtmlTags preserves escaped/entity text");
    const QString destinations = QStringLiteral("[x](<path>) and ![y](<docs/a.md>)");
    check(split.escapeHtmlTags(destinations) == destinations,
          "escapeHtmlTags preserves angle link destinations");
    const QString refDest = QStringLiteral("[id]: <path>\n");
    check(split.escapeHtmlTags(refDest) == refDest,
          "escapeHtmlTags preserves angle reference destinations");
    check(split.escapeHtmlTags(QStringLiteral("a `open\n<path>` and <path>")) ==
              QStringLiteral("a `open\n<path>` and &lt;path>"),
          "escapeHtmlTags supports multi-line code span");
    check(split.escapeHtmlTags(QStringLiteral("`unclosed <path>")) ==
              QStringLiteral("`unclosed &lt;path>"),
          "escapeHtmlTags escapes after unclosed backtick");
    check(split.escapeHtmlTags(QStringLiteral("<T> and <path")) ==
              QStringLiteral("&lt;T> and &lt;path"),
          "escapeHtmlTags escapes template tags and streaming partial tags");
    const QString fencedThenIndented = QStringLiteral("```\ncode\n```\n    <path>\n");
    check(split.escapeHtmlTags(fencedThenIndented) == fencedThenIndented,
          "escapeHtmlTags skips indented code right after a fence");
    const QString fencedToken = QStringLiteral("~~~\nuse \uE0000\uE001 then <path>\n~~~\n");
    check(split.escapeHtmlTags(fencedToken) == fencedToken,
          "escapeHtmlTags keeps fence context across math tokens");
    const QString refDestNewline = QStringLiteral("[id]:\n<path>\n");
    check(split.escapeHtmlTags(refDestNewline) == refDestNewline,
          "escapeHtmlTags preserves reference destination after line break");
    const QString inlineDestNewline = QStringLiteral("[x](\n  <path>)");
    check(split.escapeHtmlTags(inlineDestNewline) == inlineDestNewline,
          "escapeHtmlTags preserves inline destination after line break");
    const QString notLinkDest = QStringLiteral("see [x](\n\n<path> tail");
    check(split.escapeHtmlTags(notLinkDest) == QStringLiteral("see [x](\n\n&lt;path> tail"),
          "escapeHtmlTags does not treat blank-line text as link destination");
    check(split.escapeHtmlTags(QStringLiteral("see [x](<path> tail")) ==
              QStringLiteral("see [x](&lt;path> tail"),
          "escapeHtmlTags escapes unclosed inline link destination");
    check(split.escapeHtmlTags(QStringLiteral("see [x](\n<path> tail")) ==
              QStringLiteral("see [x](\n&lt;path> tail"),
          "escapeHtmlTags escapes unclosed multiline inline destination");
    check(split.escapeHtmlTags(QStringLiteral("foo\n[id]:\n<path> tail")) ==
              QStringLiteral("foo\n[id]:\n&lt;path> tail"),
          "escapeHtmlTags escapes reference-like text mid-paragraph");
    check(split.escapeHtmlTags(QStringLiteral("foo [id]: <path> tail")) ==
              QStringLiteral("foo [id]: &lt;path> tail"),
          "escapeHtmlTags escapes reference-like text after prose");
    const QString consecutiveRefs = QStringLiteral("[a]: <path>\n[b]: <path>\n");
    check(split.escapeHtmlTags(consecutiveRefs) == consecutiveRefs,
          "escapeHtmlTags preserves consecutive reference definitions");
    const QString headingRef = QStringLiteral("# Title\n[id]: <path>\n");
    check(split.escapeHtmlTags(headingRef) == headingRef,
          "escapeHtmlTags preserves reference definition after heading");
    const QString fenceRef = QStringLiteral("```\ncode\n```\n[id]: <path>\n");
    check(split.escapeHtmlTags(fenceRef) == fenceRef,
          "escapeHtmlTags preserves reference definition after fence");
    check(split.escapeHtmlTags(QString()).isEmpty(), "escapeHtmlTags empty");

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}

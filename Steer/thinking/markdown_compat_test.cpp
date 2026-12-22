// markdown_compat_test：遗留 Text.MarkdownText 原始 HTML 标签防护回归
// （QuickIdea 旧调用点桥；新路径走 StreamDown，不依赖本类）。纯控制台。
// 验证：ctest -R markdown_compat 或 ./build/markdown_compat_test
#include <QCoreApplication>
#include <QString>
#include <cstdio>

#include "MarkdownCompat.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    MarkdownCompat compat;

    // ---- escapeHtmlTags：Qt 6.12 MarkdownText 原始 HTML 标签绕过 ----
    check(compat.escapeHtmlTags(QStringLiteral("a < b and 1 < 2")) ==
              QStringLiteral("a < b and 1 < 2"),
          "escapeHtmlTags leaves comparisons");
    check(compat.escapeHtmlTags(QStringLiteral("plain <path> tail")) ==
              QStringLiteral("plain &lt;path> tail"),
          "escapeHtmlTags escapes html tag");
    check(compat.escapeHtmlTags(QStringLiteral("</div> <!-- c --> <!DOCTYPE html> <?xml?>")) ==
              QStringLiteral("&lt;/div> &lt;!-- c --> &lt;!DOCTYPE html> &lt;?xml?>"),
          "escapeHtmlTags escapes closing/comment/declaration/pi");
    check(compat.escapeHtmlTags(QStringLiteral("keep `a <path> b` intact")) ==
              QStringLiteral("keep `a <path> b` intact"),
          "escapeHtmlTags skips inline code");
    const QString fenced = QStringLiteral("```js\nlet p = a <b>;\n```\n\n~~~\n<path>\n~~~\n");
    check(compat.escapeHtmlTags(fenced) == fenced, "escapeHtmlTags skips fenced code");
    const QString indented = QStringLiteral("text\n\n    <path>\n");
    check(compat.escapeHtmlTags(indented) == indented, "escapeHtmlTags skips indented code");
    check(compat.escapeHtmlTags(QStringLiteral("use `<code>` and <path> then plain")) ==
              QStringLiteral("use `<code>` and &lt;path> then plain"),
          "escapeHtmlTags skips code span but escapes prose tag");
    const QString links = QStringLiteral("<https://example.com/a> <a@b.com> <mailto:a@b.com>");
    check(compat.escapeHtmlTags(links) == links, "escapeHtmlTags preserves autolinks and emails");
    const QString escapedText = QStringLiteral("\\<path> and &lt;path&gt;");
    check(compat.escapeHtmlTags(escapedText) == escapedText,
          "escapeHtmlTags preserves escaped/entity text");
    const QString destinations = QStringLiteral("[x](<path>) and ![y](<docs/a.md>)");
    check(compat.escapeHtmlTags(destinations) == destinations,
          "escapeHtmlTags preserves angle link destinations");
    const QString refDest = QStringLiteral("[id]: <path>\n");
    check(compat.escapeHtmlTags(refDest) == refDest,
          "escapeHtmlTags preserves angle reference destinations");
    check(compat.escapeHtmlTags(QStringLiteral("a `open\n<path>` and <path>")) ==
              QStringLiteral("a `open\n<path>` and &lt;path>"),
          "escapeHtmlTags supports multi-line code span");
    check(compat.escapeHtmlTags(QStringLiteral("`unclosed <path>")) ==
              QStringLiteral("`unclosed &lt;path>"),
          "escapeHtmlTags escapes after unclosed backtick");
    check(compat.escapeHtmlTags(QStringLiteral("<T> and <path")) ==
              QStringLiteral("&lt;T> and &lt;path"),
          "escapeHtmlTags escapes template tags and streaming partial tags");
    const QString fencedThenIndented = QStringLiteral("```\ncode\n```\n    <path>\n");
    check(compat.escapeHtmlTags(fencedThenIndented) == fencedThenIndented,
          "escapeHtmlTags skips indented code right after a fence");
    const QString fencedToken = QStringLiteral("~~~\nuse \uE0000\uE001 then <path>\n~~~\n");
    check(compat.escapeHtmlTags(fencedToken) == fencedToken,
          "escapeHtmlTags keeps fence context across math tokens");
    const QString refDestNewline = QStringLiteral("[id]:\n<path>\n");
    check(compat.escapeHtmlTags(refDestNewline) == refDestNewline,
          "escapeHtmlTags preserves reference destination after line break");
    const QString inlineDestNewline = QStringLiteral("[x](\n  <path>)");
    check(compat.escapeHtmlTags(inlineDestNewline) == inlineDestNewline,
          "escapeHtmlTags preserves inline destination after line break");
    const QString notLinkDest = QStringLiteral("see [x](\n\n<path> tail");
    check(compat.escapeHtmlTags(notLinkDest) == QStringLiteral("see [x](\n\n&lt;path> tail"),
          "escapeHtmlTags does not treat blank-line text as link destination");
    check(compat.escapeHtmlTags(QStringLiteral("see [x](<path> tail")) ==
              QStringLiteral("see [x](&lt;path> tail"),
          "escapeHtmlTags escapes unclosed inline link destination");
    check(compat.escapeHtmlTags(QStringLiteral("see [x](\n<path> tail")) ==
              QStringLiteral("see [x](\n&lt;path> tail"),
          "escapeHtmlTags escapes unclosed multiline inline destination");
    check(compat.escapeHtmlTags(QStringLiteral("foo\n[id]:\n<path> tail")) ==
              QStringLiteral("foo\n[id]:\n&lt;path> tail"),
          "escapeHtmlTags escapes reference-like text mid-paragraph");
    check(compat.escapeHtmlTags(QStringLiteral("foo [id]: <path> tail")) ==
              QStringLiteral("foo [id]: &lt;path> tail"),
          "escapeHtmlTags escapes reference-like text after prose");
    const QString consecutiveRefs = QStringLiteral("[a]: <path>\n[b]: <path>\n");
    check(compat.escapeHtmlTags(consecutiveRefs) == consecutiveRefs,
          "escapeHtmlTags preserves consecutive reference definitions");
    const QString headingRef = QStringLiteral("# Title\n[id]: <path>\n");
    check(compat.escapeHtmlTags(headingRef) == headingRef,
          "escapeHtmlTags preserves reference definition after heading");
    const QString fenceRef = QStringLiteral("```\ncode\n```\n[id]: <path>\n");
    check(compat.escapeHtmlTags(fenceRef) == fenceRef,
          "escapeHtmlTags preserves reference definition after fence");
    check(compat.escapeHtmlTags(QString()).isEmpty(), "escapeHtmlTags empty");

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}

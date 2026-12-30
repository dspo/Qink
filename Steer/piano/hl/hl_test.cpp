// hl_test：Piano 高亮 C++ 类型 headless 回归（P2）。
// 纯控制台 QCoreApplication，绝不打开 GUI。覆盖：
//   TsHighlighter：白名单/回退边界、谓词求值（#match? 不误涂常量）、
//   capture→token 映射、缓存命中语义、分段与整块一致性、空白实体化；
//   AnsiHighlighter：SGR 8/256/truecolor、粗体/斜体/下划线、OSC/CSI 剔除。
// 验证：ctest -R hl_test 或 ./build/hl_test（逐条 PASS/FAIL，退出码非 0 即失败）
#include <QCoreApplication>
#include <QVariantMap>
#include <cstdio>

#include "AnsiHighlighter.h"
#include "Highlight.h"
#include "TsHighlighter.h"

namespace {

int g_failures = 0;

void check(bool ok, const char *what) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", what);
    if (!ok) ++g_failures;
}

bool contains(const QString &haystack, const QString &needle) { return haystack.contains(needle); }

// name 节点所在 span 的 token 色（"#rrggbb"）；无 span 包裹返回空串
QString spanColor(const QString &html, const QString &name) {
    const qsizetype pos = html.indexOf(name + QLatin1String("</span>"));
    if (pos < 0) return {};
    const qsizetype spanStart = html.lastIndexOf(QLatin1String("<span"), pos);
    if (spanStart < 0) return {};
    const QString span = html.mid(spanStart, pos - spanStart);
    const qsizetype c = span.indexOf(QLatin1String("color:#"));
    if (c < 0) return {};
    return span.mid(c + 6, 7);
}

QVariantMap testTokens() {
    // 槽位色取互异的可断言值（真色相由 Theme 注入，这里只验映射管道）。
    // 全槽位给足：缺槽回退内置调色板且随深/浅轴变化，会污染深浅一致性断言。
    QVariantMap tokens;
    tokens.insert(QStringLiteral("keyword"), QStringLiteral("#010101"));
    tokens.insert(QStringLiteral("string"), QStringLiteral("#020202"));
    tokens.insert(QStringLiteral("comment"), QStringLiteral("#030303"));
    tokens.insert(QStringLiteral("function"), QStringLiteral("#040404"));
    tokens.insert(QStringLiteral("number"), QStringLiteral("#050505"));
    tokens.insert(QStringLiteral("constant"), QStringLiteral("#060606"));
    tokens.insert(QStringLiteral("variable"), QStringLiteral("#070707"));
    tokens.insert(QStringLiteral("default"), QStringLiteral("#080808"));
    tokens.insert(QStringLiteral("type"), QStringLiteral("#090909"));
    tokens.insert(QStringLiteral("operator"), QStringLiteral("#0a0a0a"));
    tokens.insert(QStringLiteral("property"), QStringLiteral("#0b0b0b"));
    tokens.insert(QStringLiteral("punctuation"), QStringLiteral("#0c0c0c"));
    tokens.insert(QStringLiteral("escape"), QStringLiteral("#0d0d0d"));
    tokens.insert(QStringLiteral("preproc"), QStringLiteral("#0e0e0e"));
    tokens.insert(QStringLiteral("key"), QStringLiteral("#0f0f0f"));
    tokens.insert(QStringLiteral("builtin"), QStringLiteral("#101010"));
    tokens.insert(QStringLiteral("regex"), QStringLiteral("#111111"));
    tokens.insert(QStringLiteral("label"), QStringLiteral("#121212"));
    return tokens;
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);

    TsHighlighter ts;
    AnsiHighlighter ansi;

    // ---- 白名单边界 ----
    check(ts.supports(QStringLiteral("javascript")), "supports javascript");
    check(ts.supports(QStringLiteral("py")), "supports alias py");
    check(ts.supports(QStringLiteral("tsx")), "supports tsx");
    check(ts.supports(QStringLiteral("rust")), "supports rust");
    check(ts.supports(QStringLiteral("golang")), "supports alias golang");
    check(ts.supports(QStringLiteral("md")), "supports alias md");
    check(!ts.supports(QStringLiteral("yaml")), "rejects yaml");
    check(!ts.supports(QString()), "rejects empty lang");

    // ---- 基础映射：关键字/字符串/注释 → token 色 ----
    const QString jsSample = QStringLiteral(
        "// 你好 comment\nconst greeting = \"hi\";\nfunction add(a, b) { return a + b; }\n");
    const QVariantMap tokens = testTokens();
    const QString html = ts.highlight(jsSample, QStringLiteral("js"), true, tokens);
    check(!html.isEmpty(), "highlight non-empty");
    check(contains(html, QStringLiteral("#010101")), "keyword token color present");
    check(contains(html, QStringLiteral("#020202")), "string token color present");
    check(contains(html, QStringLiteral("#030303")), "comment token color present");
    // 中文注释走 UTF-16→UTF-8 偏移映射后不得错位（正文完整保留）
    check(contains(html, QStringLiteral("你好")), "CJK survives byte mapping");

    // ---- 谓词求值：#match? 只涂真正匹配的 capture ----
    // javascript highlights.scm 以 #match? "^[A-Z_][A-Z0-9_]*$" 把大写 identifier
    // 提为 @constant。谓词未实现时该 capture 无条件命中，会把手写小写 identifier
    // 全军误涂常量色（实验已证失败模式）；实现正确时两者应分色。
    const QString predSample = QStringLiteral("const MAX_RETRIES = 3;\nlet counter = 0;\n");
    const QString predHtml = ts.highlight(predSample, QStringLiteral("javascript"), true, tokens);
    const QString constantColor = QStringLiteral("#060606");
    check(spanColor(predHtml, QStringLiteral("MAX_RETRIES")) == constantColor,
          "uppercase identifier keeps constant slot via met #match?");
    check(spanColor(predHtml, QStringLiteral("counter")) != constantColor,
          "lowercase identifier not mis-styled as constant");

    // ---- 缓存语义：(hash, lang, theme) 命中计数增长、theme 轴互不污染 ----
    const qint64 hitsBefore = ts.cacheHits();
    const QString again = ts.highlight(jsSample, QStringLiteral("js"), true, tokens);
    check(again == html, "cached highlight identical");
    check(ts.cacheHits() == hitsBefore + 1, "cache hit counted");
    const QString light = ts.highlight(jsSample, QStringLiteral("js"), false, tokens);
    check(light == html, "token-driven html independent of dark axis");
    // 深/浅轴入键：浅色变体首算未命中，随后深色复算命中
    check(ts.cacheHits() == hitsBefore + 1, "light variant cache miss");
    const QString darkAgain = ts.highlight(jsSample, QStringLiteral("js"), true, tokens);
    check(darkAgain == html, "dark re-highlight identical");
    check(ts.cacheHits() == hitsBefore + 2, "second cache hit counted");
    // 缓存键含全部槽位色：同 dark 换非 keyword 槽也必须重新着色
    QVariantMap altTokens = tokens;
    altTokens.insert(QStringLiteral("string"), QStringLiteral("#131313"));
    const qint64 altHitsBefore = ts.cacheHits();
    const QString altHtml = ts.highlight(jsSample, QStringLiteral("js"), true, altTokens);
    check(altHtml != html, "non-keyword token change busts TsHighlighter cache");
    check(contains(altHtml, QStringLiteral("#131313")), "alt token color present");
    check(ts.cacheHits() == altHitsBefore, "alt token variant is a cache miss");
    const QString altAgain = ts.highlight(jsSample, QStringLiteral("js"), true, altTokens);
    check(altAgain == altHtml, "alt token variant cached identical");
    check(ts.cacheHits() == altHitsBefore + 1, "alt token variant cache hit counted");

    // ---- 分段一致性：整块 == 各段顺序拼接；段数按行切 ----
    QStringList lines;
    for (int i = 0; i < 300; ++i)
        lines.append(QStringLiteral("const value%1 = %2; // 行 %3").arg(i).arg(i).arg(i));
    const QString big = lines.join(QLatin1Char('\n')) + QLatin1Char('\n');
    const QStringList segs = ts.highlightSegments(big, QStringLiteral("js"), true, tokens, 120);
    check(segs.size() == 3, "300-line block split into 3 segments of 120");
    check(ts.highlight(big, QStringLiteral("js"), true, tokens) == segs.join(QString()),
          "segment join equals whole highlight");
    // 段间不泄漏 span：每段独立配对
    bool balanced = true;
    for (const QString &seg : segs) {
        const qsizetype opens = seg.count(QStringLiteral("<span"));
        const qsizetype closes = seg.count(QStringLiteral("</span>"));
        if (opens != closes) balanced = false;
    }
    check(balanced, "span pairs balanced per segment");

    // ---- 空白实体化 ----
    const QString ws =
        ts.highlight(QStringLiteral("a\tb & c\n"), QStringLiteral("json"), true, tokens);
    check(contains(ws, QStringLiteral("&nbsp;&nbsp;&nbsp;&nbsp;")), "tab entity-ized");
    check(contains(ws, QStringLiteral("&amp;")), "ampersand escaped");
    check(contains(ws, QStringLiteral("<br/>")), "newline as br");

    // ---- benchmarkMs（uncached 路径可用）----
    check(ts.benchmarkMs(jsSample, QStringLiteral("js"), true, 2) > 0.0,
          "benchmarkMs positive on supported lang");
    check(ts.benchmarkMs(jsSample, QStringLiteral("yaml"), true, 2) < 0.0,
          "benchmarkMs negative on unsupported lang");

    // ---- ANSI：8/256/truecolor、样式、序列剔除 ----
    const QString ansiTokensIn = QStringLiteral("\x1b[31mred\x1b[0m \x1b[1mbold\x1b[0m plain");
    const QVariantMap aTokens;
    const QString a1 = ansi.toHtml(ansiTokensIn, true, aTokens);
    check(contains(a1, QStringLiteral("<span")), "ansi produces spans");
    check(contains(a1, QStringLiteral("font-weight:bold")), "bold attribute");
    check(!contains(a1, QStringLiteral("\x1b")), "escape bytes stripped");
    // 注意：\x07 后立刻断字符串字面量再拼接，防止 \x 转义吞掉后续 hex 字符
    const QString a2 = ansi.toHtml(QStringLiteral("\x1b]0;title\x07"
                                                  "after\x1b[38;5;196mdeep\x1b[0m"),
                                   true, aTokens);
    check(contains(a2, QStringLiteral("after")), "OSC title stripped, text kept");
    check(!contains(a2, QStringLiteral("title<")), "OSC payload dropped");
    check(contains(a2, QStringLiteral("#")), "256-color resolved to hex");
    const QString a3 = ansi.toHtml(QStringLiteral("\x1b[38;2;10;20;30mtc\x1b[0m"), true, aTokens);
    check(contains(a3, QStringLiteral("#0a141e")), "truecolor passthrough");
    const QString a4 =
        ansi.toHtml(QStringLiteral("\x1b[4mun\x1b[0m \x1b[9mst\x1b[0m"), true, aTokens);
    check(contains(a4, QStringLiteral("text-decoration:underline")), "underline");
    check(contains(a4, QStringLiteral("line-through")), "strikethrough");
    const QString a5 = ansi.toHtml(QStringLiteral("\x1b[3mit\x1b[0m"), true, aTokens);
    check(contains(a5, QStringLiteral("font-style:italic")), "italic");
    const QString plain = ansi.toHtml(QStringLiteral("a & b"), true, aTokens);
    check(contains(plain, QStringLiteral("&amp;")) && !contains(plain, QStringLiteral("<span")),
          "plain text entity-ized without spans");
    // 反显：defaultFg 轴进入 background-color
    QVariantMap invTokens;
    invTokens.insert(QStringLiteral("defaultFg"), QStringLiteral("#111111"));
    invTokens.insert(QStringLiteral("defaultBg"), QStringLiteral("#f7f7f9"));
    const QString a6 = ansi.toHtml(QStringLiteral("\x1b[7minv\x1b[0m"), true, invTokens);
    check(contains(a6, QStringLiteral("background-color:#111111")), "inverse background");
    // 暗淡：向 defaultBg 混 50%（(17,17,17)+(247,247,249) → #848485）
    const QString a7 =
        ansi.toHtml(QStringLiteral("\x1b[2mdim\x1b[0m \x1b[0mbright"), true, invTokens);
    check(contains(a7, QStringLiteral("#848485")), "faint blended toward default bg");

    // ---- Highlight 回退词法器（原 Steer/piano/Highlight.js 迁入 C++）----
    Highlight lexer;
    QVariantMap lexPalette;
    lexPalette.insert(QStringLiteral("keyword"), QStringLiteral("#111111"));
    lexPalette.insert(QStringLiteral("string"), QStringLiteral("#222222"));
    lexPalette.insert(QStringLiteral("number"), QStringLiteral("#333333"));
    lexPalette.insert(QStringLiteral("comment"), QStringLiteral("#444444"));
    lexPalette.insert(QStringLiteral("func"), QStringLiteral("#555555"));
    const QString lexCode =
        QStringLiteral("// hi\nconst n = 42;\nfunction f(x) { return \"a&b\"; }");
    const QString lexHtml =
        lexer.highlight(lexCode, QStringLiteral("js"), lexPalette, QStringLiteral("dark"));
    check(contains(lexHtml, QStringLiteral("color:#111111\">const<")),
          "Highlight keyword slot color");
    check(contains(lexHtml, QStringLiteral("color:#444444\">//&nbsp;hi<")),
          "Highlight line comment slot color");
    check(contains(lexHtml, QStringLiteral("color:#333333\">42<")), "Highlight number slot color");
    check(contains(lexHtml, QStringLiteral("a&amp;b")), "Highlight string escapes ampersand");
    check(contains(lexHtml, QStringLiteral("color:#555555\">f<")),
          "Highlight function-call slot color");
    check(contains(lexHtml, QStringLiteral("&nbsp;")), "Highlight space entity-ized");
    check(contains(lexHtml, QStringLiteral("<br/>")), "Highlight newline as br");
    const QString blockHtml =
        lexer.highlight(QStringLiteral("/* c */ int x = 1;"), QStringLiteral("cpp"), lexPalette,
                        QStringLiteral("dark"));
    check(contains(blockHtml, QStringLiteral("color:#444444\">/*&nbsp;c&nbsp;*/<")),
          "Highlight block comment slot color");
    const QString unknownHtml = lexer.highlight(QStringLiteral("a < b\n"), QStringLiteral("yaml"),
                                                lexPalette, QStringLiteral("dark"));
    check(unknownHtml == QStringLiteral("a&nbsp;&lt;&nbsp;b<br/>"),
          "Highlight unknown language falls back to escaped plain text");
    const QString cachedAgain =
        lexer.highlight(lexCode, QStringLiteral("js"), lexPalette, QStringLiteral("dark"));
    check(cachedAgain == lexHtml, "Highlight cache returns identical html");
    QVariantMap lightPalette = lexPalette;
    lightPalette.insert(QStringLiteral("keyword"), QStringLiteral("#aaaaaa"));
    const QString lightLex =
        lexer.highlight(lexCode, QStringLiteral("js"), lightPalette, QStringLiteral("light"));
    check(contains(lightLex, QStringLiteral("color:#aaaaaa\">const<")),
          "Highlight theme key distinguishes cache entry");
    QVariantMap altPalette = lexPalette;
    altPalette.insert(QStringLiteral("string"), QStringLiteral("#bbbbbb"));
    const QString altLex =
        lexer.highlight(lexCode, QStringLiteral("js"), altPalette, QStringLiteral("dark"));
    check(altLex != lexHtml, "non-keyword palette change busts Highlight cache");
    check(contains(altLex, QStringLiteral("color:#bbbbbb")), "alt palette color present");

    if (g_failures == 0) {
        std::printf("hl_test: ALL PASS\n");
        return 0;
    }
    std::printf("hl_test: %d FAILURES\n", g_failures);
    return 1;
}

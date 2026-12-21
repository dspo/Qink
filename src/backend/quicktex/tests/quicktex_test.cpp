// QuickTeX 差分金测：入库 golden.jsonl（上游 KaTeX JS 0.19.1 对同一语料的
// 输出）逐条比对 renderToMarkup。
//   ok=true ：markup 逐字节一致
//   ok=false：返回错误，message 一致
// 跑法：./build/quicktex_test [其它 golden.jsonl] [选项]；缺省读
// STEER_QUICKTEX_GOLDEN_PATH。也注册进 ctest（ctest -R quicktex）。选项：
//   --has <子串>        只跑 tex 含全部给定子串的用例（可重复）
//   --not-has <子串>    排除 tex 含任一给定子串的用例（可重复）
//   --source <子串>     只跑 source 字段含该子串的用例（如 curated、sweep-env）
//   --hist              打印失败用例中控制序列的直方图
//   --max-report <n>    最多逐条打印 n 个失败（缺省 30），其余只计数
//   --no-unit           跳过单元测试段
// 前半是单元测试段（表无关的内核件）：期望值按上游 TypeScript 源码推导，
// 数值类用 bun 对照真实 KaTeX 0.19.1 复核。
#include "quicktex/QuickTex.h"

#include <QChar>
#include <QCoreApplication>
#include <QFile>
#include <QHash>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QRegularExpression>
#include <QString>
#include <QStringList>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <expected>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <variant>
#include <vector>

#include "quicktex/src/Function.h"
#include "quicktex/src/Lexer.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/SourceLocation.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Token.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/Unicode.h"
#include "quicktex/src/Units.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace {

int g_failures = 0;

// ---- 单元测试段（表无关） ----

void check(const bool condition, const char *what) {
    if (!condition) {
        std::printf("  FAIL unit: %s\n", what);
        ++g_failures;
    }
}

void checkText(const quicktex::Text &actual, const quicktex::Text &expected, const char *what) {
    if (actual != expected) {
        std::printf("  FAIL unit: %s\n    actual  : %s\n    expected: %s\n", what,
                    quicktex::textToUtf8(actual).c_str(), quicktex::textToUtf8(expected).c_str());
        ++g_failures;
    }
}

void checkUtf8(const std::string &actual, const std::string &expected, const char *what) {
    if (actual != expected) {
        std::printf("  FAIL unit: %s\n    actual  : %s\n    expected: %s\n", what, actual.c_str(),
                    expected.c_str());
        ++g_failures;
    }
}

// 非 ASCII 期望值的统一写法：Text 字面量 → UTF-8，避免窄串转码疑义。
std::string utf8Of(const char16_t *literal) {
    return quicktex::textToUtf8(quicktex::Text(literal));
}

void testTextConversions() {
    const std::expected<quicktex::Text, quicktex::ParseError> ascii = quicktex::utf8ToText("abc");
    check(ascii.has_value(), "utf8 ascii parses");
    checkText(*ascii, quicktex::Text(u"abc"), "utf8 ascii value");

    const std::expected<quicktex::Text, quicktex::ParseError> twoByte =
        quicktex::utf8ToText("\xc3\xa9");
    check(twoByte.has_value() && twoByte->size() == 1 && (*twoByte)[0] == 0x00E9,
          "utf8 two-byte e-acute -> single unit");

    const std::expected<quicktex::Text, quicktex::ParseError> threeByte =
        quicktex::utf8ToText("\xe4\xb8\xad\xe2\x82\xac");
    check(threeByte.has_value() && threeByte->size() == 2 && (*threeByte)[0] == 0x4E2D &&
              (*threeByte)[1] == 0x20AC,
          "utf8 three-byte CJK/euro");

    const std::expected<quicktex::Text, quicktex::ParseError> astral =
        quicktex::utf8ToText("\xf0\x9d\x90\x80");
    check(astral.has_value() && astral->size() == 2 && (*astral)[0] == 0xD835 &&
              (*astral)[1] == 0xDC00,
          "utf8 astral -> surrogate pair");

    check(!quicktex::utf8ToText("\xc3").has_value(), "truncated two-byte rejected");
    check(!quicktex::utf8ToText("\xc0\x80").has_value(), "overlong NUL rejected");
    check(!quicktex::utf8ToText("\xe0\x80\x80").has_value(), "overlong three-byte rejected");
    // WTF-8：孤代理项是三字节的代理区码点，出入无损（JS 字符串可含任意
    // 码元；错误上下文窗口按码元截断输入就会产生孤代理）。代理区码元不能
    // 写成字面量，按码元构造。
    const std::expected<quicktex::Text, quicktex::ParseError> wtf8 =
        quicktex::utf8ToText("a\xed\xb2\x80z");
    check(wtf8.has_value() && wtf8->size() == 3 && (*wtf8)[0] == u'a' && (*wtf8)[1] == 0xDC80 &&
              (*wtf8)[2] == u'z',
          "WTF-8 lone surrogate kept as code unit");
    check(!quicktex::utf8ToText("\xed\xbf\xc0").has_value(), "bad surrogate continuation rejected");
    check(!quicktex::utf8ToText("\xf4\x90\x80\x80").has_value(), "beyond U+10FFFF rejected");
    check(!quicktex::utf8ToText("abc\xff").has_value(), "bad leading byte rejected");
    check(!quicktex::utf8ToText("\xe4\xb8").has_value(), "truncated three-byte rejected");

    checkUtf8(quicktex::textToUtf8(quicktex::Text(u"a\u00e9\u4e2d\U0001D400")),
              "a\xc3\xa9\xe4\xb8\xad\xf0\x9d\x90\x80", "utf16 -> utf8");
    check(quicktex::codePointAt(quicktex::Text(u"a\U0001D400b"), 1) == 0x1D400,
          "codePointAt astral");
    check(quicktex::codePointAt(quicktex::Text(u"a\u00e9"), 1) == 0x00E9, "codePointAt BMP");
    check(quicktex::codeUnitWidth(quicktex::Text(u"a\U0001D400"), 1) == 2, "codeUnitWidth pair");
    check(quicktex::codeUnitWidth(quicktex::Text(u"a\u00e9"), 1) == 1, "codeUnitWidth BMP");
}

void testJsNumberToString() {
    // 期望值取自 bun（ECMAScript Number::toString）。
    const std::pair<double, const char *> cases[] = {
        {0.05, "0.05"},
        {1.0 / 3.0, "0.3333333333333333"},
        {1e21, "1e+21"},
        {1e-7, "1e-7"},
        {123456789123456790000.0, "123456789123456800000"},
        {-0.0, "0"},
        {0.1 + 0.2, "0.30000000000000004"},
        {3 * 0.43, "1.29"},
        {0.0, "0"},
        {1.0, "1"},
        {-1.5, "-1.5"},
        {100.0, "100"},
        {1e20, "100000000000000000000"},
        {1e-6, "0.000001"},
        {1e-6 - 1e-7, "9e-7"},
        {1.5e22, "1.5e+22"},
        {5e-324, "5e-324"},
        {1.7976931348623157e308, "1.7976931348623157e+308"},
        {2.5e-9, "2.5e-9"},
        {123.456, "123.456"},
        {1e6, "1000000"},
        {std::nan(""), "NaN"},
        {INFINITY, "Infinity"},
        {-INFINITY, "-Infinity"},
    };
    for (const auto &[value, expected] : cases) {
        checkUtf8(quicktex::jsNumberToString(value), expected, "jsNumberToString vector");
    }
}

void testEscapeMarkup() {
    checkText(quicktex::escapeMarkup(quicktex::Text(u"a&b<c>\"d'e")),
              quicktex::Text(u"a&amp;b&lt;c&gt;&quot;d&#x27;e"), "escapeMarkup specials");
    checkText(quicktex::escapeMarkup(quicktex::Text(u"\U0001D400\u4e2d")),
              quicktex::Text(u"\U0001D400\u4e2d"), "escapeMarkup passthrough");
    checkText(quicktex::escapeMarkup(quicktex::Text()), quicktex::Text(), "escapeMarkup empty");
}

// 词出整个输入，返回 (text, start, end) 列表；出错时返回空。
std::vector<std::tuple<quicktex::Text, int, int>> lexAll(const quicktex::Text &input) {
    quicktex::Lexer lexer(input);
    std::vector<std::tuple<quicktex::Text, int, int>> tokens;
    for (int guard = 0; guard < 64; ++guard) {
        const std::expected<quicktex::Token, quicktex::ParseError> token = lexer.lex();
        if (!token.has_value()) {
            return {};
        }
        if (token->text == u"EOF") {
            return tokens;
        }
        tokens.emplace_back(token->text, token->loc.has_value() ? token->loc->start : -1,
                            token->loc.has_value() ? token->loc->end : -1);
    }
    return tokens;
}

void expectTokens(const quicktex::Text &input,
                  const std::vector<std::tuple<const char16_t *, int, int>> &expected,
                  const char *what) {
    const std::vector<std::tuple<quicktex::Text, int, int>> tokens = lexAll(input);
    if (tokens.size() != expected.size()) {
        std::printf("  FAIL unit: %s (token count %zu != %zu)\n", what, tokens.size(),
                    expected.size());
        ++g_failures;
        return;
    }
    for (std::size_t i = 0; i < expected.size(); ++i) {
        const auto &[text, start, end] = expected[i];
        const auto &[actualText, actualStart, actualEnd] = tokens[i];
        if (actualText != quicktex::Text(text) || actualStart != start || actualEnd != end) {
            std::printf("  FAIL unit: %s (token %zu: %s [%d,%d] != %s [%d,%d])\n", what, i,
                        quicktex::textToUtf8(actualText).c_str(), actualStart, actualEnd,
                        quicktex::textToUtf8(quicktex::Text(text)).c_str(), start, end);
            ++g_failures;
            return;
        }
    }
}

void testLexer() {
    // 控制字：尾随空白计入 loc 但不计入文本。
    // 上游 loc 含尾随空白（lastIndex 覆盖 [ \\r\\n\\t]*，错误下划线同样覆盖）。
    expectTokens(quicktex::Text(u"\\foo   x"), {{u"\\foo", 0, 7}, {u"x", 7, 8}},
                 "lexer control word with trailing spaces");
    // 控制空格：吞掉全部空白，文本恒为 "\\ "。
    expectTokens(quicktex::Text(u"\\   y"), {{u"\\ ", 0, 4}, {u"y", 4, 5}}, "lexer control space");
    expectTokens(quicktex::Text(u"\\ \t\n x"), {{u"\\ ", 0, 5}, {u"x", 5, 6}},
                 "lexer control space with newline");
    // 注释：吞到行尾；无终止换行按 EOF（commentAtEnd 在 strict ignore 下无副作用）。
    expectTokens(quicktex::Text(u"% comment\ntail"),
                 {{u"t", 10, 11}, {u"a", 11, 12}, {u"i", 12, 13}, {u"l", 13, 14}},
                 "lexer comment to end of line");
    expectTokens(quicktex::Text(u"% no newline here"), {}, "lexer comment at end");
    // \verb 两种定界形式；定界符找不到时回退控制字。
    expectTokens(quicktex::Text(u"\\verb|ab|"), {{u"\\verb|ab|", 0, 9}}, "lexer verb");
    expectTokens(quicktex::Text(u"\\verb*<a<b>"),
                 {{u"\\verb*<a<", 0, 9}, {u"b", 9, 10}, {u">", 10, 11}}, "lexer verb star");
    expectTokens(quicktex::Text(u"\\verb x"), {{u"\\verb", 0, 6}, {u"x", 6, 7}},
                 "lexer verb with unmatched delim falls back");
    // 组合记号粘连；组合记号自身也可单独成 token。
    expectTokens(quicktex::Text(u"a\u0301\u0302b"), {{u"a\u0301\u0302", 0, 3}, {u"b", 3, 4}},
                 "lexer combining marks");
    expectTokens(quicktex::Text(u"\u0301x"), {{u"\u0301", 0, 1}, {u"x", 1, 2}},
                 "lexer leading combining mark");
    // 代理对 + 组合记号。
    expectTokens(quicktex::Text(u"\U0001D400\u0301!"), {{u"\U0001D400\u0301", 0, 3}, {u"!", 3, 4}},
                 "lexer astral pair with mark");
    // 普通字符、空白串、双反斜杠、活动字符 ~、控制符号。
    expectTokens(quicktex::Text(u"x"), {{u"x", 0, 1}}, "lexer single char");
    expectTokens(quicktex::Text(u"  \t x"), {{u" ", 0, 4}, {u"x", 4, 5}}, "lexer whitespace run");
    expectTokens(quicktex::Text(u"\\\\y"), {{u"\\\\", 0, 2}, {u"y", 2, 3}},
                 "lexer double backslash");
    expectTokens(quicktex::Text(u"~a"), {{u"~", 0, 1}, {u"a", 1, 2}}, "lexer active tilde");
    expectTokens(quicktex::Text(u"\\%"), {{u"\\%", 0, 2}}, "lexer control symbol percent");
    // EOF。
    quicktex::Lexer emptyLexer{quicktex::Text{}};
    const std::expected<quicktex::Token, quicktex::ParseError> eof = emptyLexer.lex();
    check(eof.has_value() && eof->text == u"EOF" && eof->loc.has_value() && eof->loc->start == 0 &&
              eof->loc->end == 0,
          "lexer EOF token");
    // 非法字符：控制字符与孤代理，消息与上游逐字一致。
    {
        quicktex::Text nulInput;
        nulInput.push_back(u'\0');
        quicktex::Lexer lexer{nulInput};
        const std::expected<quicktex::Token, quicktex::ParseError> result = lexer.lex();
        check(!result.has_value(), "lexer NUL is unexpected");
        if (!result.has_value()) {
            quicktex::Text expectedMessage = u"KaTeX parse error: Unexpected character: '";
            expectedMessage.push_back(u'\0');
            expectedMessage += u"' at position 1: ";
            expectedMessage.push_back(u'\0');
            expectedMessage.push_back(u'\u0332');
            checkUtf8(result.error().message, quicktex::textToUtf8(expectedMessage),
                      "lexer NUL message");
        }
    }
    {
        // 孤代理码元无法写成 \uD835 转义（编译器拒绝代理区 UCN），按码元构造。
        quicktex::Text loneSurrogate;
        loneSurrogate.push_back(static_cast<char16_t>(0xD835));
        quicktex::Lexer lexer(loneSurrogate);
        const std::expected<quicktex::Token, quicktex::ParseError> result = lexer.lex();
        check(!result.has_value(), "lexer lone high surrogate is unexpected");
        if (!result.has_value()) {
            quicktex::Text expectedMessage = u"KaTeX parse error: Unexpected character: '";
            expectedMessage.push_back(static_cast<char16_t>(0xD835));
            expectedMessage += u"' at position 1: ";
            expectedMessage.push_back(static_cast<char16_t>(0xD835));
            expectedMessage.push_back(u'\u0332');
            checkUtf8(result.error().message, quicktex::textToUtf8(expectedMessage),
                      "lexer lone surrogate message");
            check(result.error().position == 0 && result.error().length == 1,
                  "lexer lone surrogate position/length");
        }
    }
    // 组合记号尾串起点（上游 combiningDiacriticalMarksEndRegex）。
    check(quicktex::Lexer::combiningDiacriticalMarkRunStart(quicktex::Text(u"a\u0301\u0302"))
                  .value_or(-1) == 1,
          "combining run start after 'a'");
    check(quicktex::Lexer::combiningDiacriticalMarkRunStart(quicktex::Text(u"a\u0301b\u0302"))
                  .value_or(-1) == 3,
          "combining run start after 'b'");
    check(!quicktex::Lexer::combiningDiacriticalMarkRunStart(quicktex::Text(u"abc")).has_value(),
          "combining run start none");
}

void testParseError() {
    // 期望值与真实 KaTeX 输出逐字对照（bun 复核过同一 tex）。
    auto input = std::make_shared<const quicktex::Text>(quicktex::Text(u"a\\frac{1}{2}x&y"));
    const quicktex::SourceLocation ampLoc{.input = input, .start = 13, .end = 14};
    const quicktex::Token amp(u"&", ampLoc);
    const quicktex::ParseError error = quicktex::makeError(u"Expected 'EOF', got '&'", amp);
    checkUtf8(error.message,
              utf8Of(u"KaTeX parse error: Expected 'EOF', got '&' at position 14: "
                     u"a\\frac{1}{2}x&\u0332y"),
              "ParseError position context");
    check(error.position == 13 && error.length == 1, "ParseError position/length");
    checkUtf8(error.rawMessage, "Expected 'EOF', got '&'", "ParseError rawMessage");

    // start == input.length → " at end of input: "。
    const quicktex::Token eofTok(u"EOF",
                                 quicktex::SourceLocation{.input = input, .start = 15, .end = 15});
    const quicktex::ParseError endError = quicktex::makeError(u"Invalid size: 'EOF'", eofTok);
    checkUtf8(endError.message,
              utf8Of(u"KaTeX parse error: Invalid size: 'EOF' at end of input: a\\frac{1}{2}x&y"),
              "ParseError end of input");

    // start > 15 → 前缀省略号；end + 15 越界 → 右侧全量（下划线取自输入
    // slice，与 token 文本无关）。
    auto longInput =
        std::make_shared<const quicktex::Text>(quicktex::Text(u"0123456789012345678901234"));
    const quicktex::Token mid(u"678",
                              quicktex::SourceLocation{.input = longInput, .start = 16, .end = 19});
    const quicktex::ParseError midError = quicktex::makeError(u"oops", mid);
    checkUtf8(midError.message,
              utf8Of(u"KaTeX parse error: oops at position 17: …1234567890123456\u03327\u03328"
                     u"\u0332901234"),
              "ParseError ellipsis context");

    // 无定位信息。
    const quicktex::ParseError plain = quicktex::makeError(u"boom");
    checkUtf8(plain.message, "KaTeX parse error: boom", "ParseError plain");
    check(plain.position == -1 && plain.length == -1, "ParseError unknown position");

    // loc.start > loc.end：上游不生成上下文。
    const quicktex::Token inverted(u"x",
                                   quicktex::SourceLocation{.input = input, .start = 5, .end = 2});
    const quicktex::ParseError inv = quicktex::makeError(u"bad", inverted);
    checkUtf8(inv.message, "KaTeX parse error: bad", "ParseError inverted loc has no context");
    check(inv.position == -1, "ParseError inverted loc position -1");

    // SourceLocation 透传重载。
    const quicktex::ParseError viaLoc = quicktex::makeError(u"Expected 'EOF', got '&'", ampLoc);
    checkUtf8(viaLoc.message, error.message, "ParseError from SourceLocation");

    // 右侧上下文窗口按码元截断，会把 astral 字符的代理对切成两半：窗口留下
    // 高半（孤代理），UTF-8 侧按 WTF-8 出——与上游 JS 字符串（同样留着孤代理）
    // 经 JSON 转义（\ud835）得到的金测期望一致。
    auto astralInput = std::make_shared<const quicktex::Text>(
        quicktex::Text(u"a") + quicktex::Text(u"abcdefghijklmn") + quicktex::Text(u"\U0001D6AE") +
        quicktex::Text(u"z"));
    const quicktex::ParseError cut = quicktex::makeError(
        u"boom", quicktex::Token(
                     u"a", quicktex::SourceLocation{.input = astralInput, .start = 0, .end = 1}));
    checkUtf8(cut.message,
              "KaTeX parse error: boom at position 1: a\xcc\xb2"
              "abcdefghijklmn\xed\xa0\xb5\xe2\x80\xa6",
              "ParseError context cut inside a surrogate pair");
}

void testUnitsStyleOptions() {
    using quicktex::kDisplayStyle;
    using quicktex::kScriptScriptStyle;
    using quicktex::kScriptStyle;
    using quicktex::kTextStyle;
    constexpr quicktex::Style kScriptCramped = quicktex::Style::ScriptCramped;
    constexpr quicktex::Style kScriptScript = quicktex::Style::ScriptScript;
    constexpr quicktex::Style kDisplayCramped = quicktex::Style::DisplayCramped;
    constexpr quicktex::Style kTextCramped = quicktex::Style::TextCramped;
    // Style.ts 换级表。
    check(quicktex::styleSup(kDisplayStyle) == kScriptStyle, "style.sup display");
    check(quicktex::styleSub(kDisplayStyle) == kScriptCramped, "style.sub display");
    check(quicktex::styleFracNum(kTextStyle) == kScriptStyle, "style.fracNum text");
    check(quicktex::styleFracDen(kTextStyle) == kScriptCramped, "style.fracDen text");
    check(quicktex::styleCramp(kDisplayStyle) == kDisplayCramped, "style.cramp display");
    check(quicktex::styleCramp(kScriptStyle) == kScriptCramped, "style.cramp script");
    check(quicktex::styleText(kScriptStyle) == kTextStyle, "style.text script");
    check(quicktex::styleText(kTextCramped) == kTextCramped, "style.text cramped stays");
    check(quicktex::styleIsTight(kScriptStyle) && !quicktex::styleIsTight(kTextStyle),
          "style.isTight");
    check(quicktex::styleId(kTextStyle) == 2 && quicktex::styleId(kScriptScript) == 6, "style ids");
    check(quicktex::styleSize(kScriptScript) == 3 && quicktex::styleSize(kDisplayStyle) == 0,
          "style sizes");
    check(quicktex::styleCramped(kTextCramped) && !quicktex::styleCramped(kTextStyle),
          "style cramped flag");
    check(quicktex::styleFromStyleStr(quicktex::StyleStr::ScriptScript) == kScriptScriptStyle,
          "styleFromStyleStr");
    check(quicktex::styleStrFromString(u"scriptscript").has_value() &&
              !quicktex::styleStrFromString(u"nope").has_value(),
          "styleStrFromString validity");

    // TexOptions：fromSettings / having* / 尺寸乘数。
    const quicktex::TexOptions options = quicktex::TexOptions::fromSettings(false, INFINITY, 0.05);
    check(options.size == 6 && options.sizeMultiplier == 1.0 && options.style == kTextStyle,
          "TexOptions defaults from settings");
    const quicktex::TexOptions script = options.havingStyle(kScriptStyle);
    check(script.style == kScriptStyle && script.size == 3 && script.sizeMultiplier == 0.7,
          "havingStyle script sizing");
    check(options.havingCrampedStyle().style == kTextCramped, "havingCrampedStyle");
    const quicktex::TexOptions huge = options.havingSize(8);
    check(huge.sizeMultiplier == 1.44 && huge.style == kTextStyle && huge.textSize == 8,
          "havingSize multiplier");
    check(huge.havingBaseStyle().size == 6, "havingBaseStyle resets size");
    check(options.havingBaseStyle(kDisplayStyle).style == kDisplayStyle,
          "havingBaseStyle explicit style");

    // calculateSize / validUnit。
    check(quicktex::validUnit(quicktex::Text(u"em")) &&
              quicktex::validUnit(quicktex::Text(u"mu")) &&
              quicktex::validUnit(quicktex::Text(u"pt")) &&
              quicktex::validUnit(quicktex::Text(u"sp")),
          "validUnit accepts known units");
    check(!quicktex::validUnit(quicktex::Text(u"emx")) && !quicktex::validUnit(quicktex::Text()),
          "validUnit rejects unknown units");
    check(quicktex::validUnit(quicktex::Measurement{1.0, u"ex"}), "validUnit measurement");

    const auto sizeOf = [&options](const double number, const char16_t *unit) {
        return quicktex::calculateSize(quicktex::Measurement{number, quicktex::Text(unit)},
                                       options);
    };
    check(sizeOf(1.0, u"em").value_or(-1) == 1.0, "calculateSize em at textstyle");
    check(std::abs(sizeOf(12.0, u"pt").value_or(-1) - 1.2) < 1e-12, "calculateSize pt -> ptPerEm");
    check(std::abs(sizeOf(1.0, u"mu").value_or(-1) - 1.0 / 18.0) < 1e-15,
          "calculateSize mu -> cssEmPerMu");
    check(std::abs(sizeOf(1.0, u"ex").value_or(-1) - 0.431) < 1e-15, "calculateSize ex -> xHeight");
    check(std::abs(quicktex::calculateSize(quicktex::Measurement{1.0, u"em"}, script).value_or(-1) -
                   1.0 / 0.7) < 1e-12,
          "calculateSize em in scriptstyle uses text quad rescaled");
    quicktex::TexOptions clamped = options;
    clamped.maxSize = 0.5;
    check(quicktex::calculateSize(quicktex::Measurement{5.0, u"em"}, clamped).value_or(-1) == 0.5,
          "calculateSize clamps to maxSize");
    {
        const std::expected<double, quicktex::ParseError> bad = sizeOf(1.0, u"emx");
        check(!bad.has_value(), "calculateSize invalid unit errors");
        if (!bad.has_value()) {
            checkUtf8(bad.error().message, utf8Of(u"KaTeX parse error: Invalid unit: 'emx'"),
                      "calculateSize invalid unit message");
        }
    }

    // makeEm（+n.toFixed(4) + "em"）。
    const std::pair<double, const char16_t *> emCases[] = {
        {1.0 / 6.0, u"0.1667em"}, {1.0, u"1em"},
        {0.05, u"0.05em"},        {-0.00001, u"0em"},
        {3 * 0.43, u"1.29em"},    {0.03125, u"0.0313em"},
        {2.5e-5, u"0em"},         {1000.0 / 9.0, u"111.1111em"},
        {1e21, u"1e+21em"},       {-0.05, u"-0.05em"},
    };
    for (const auto &[value, expected] : emCases) {
        checkText(quicktex::makeEm(value), quicktex::Text(expected), "makeEm vector");
    }
}

void testUnicodeAndRanges() {
    check(quicktex::supportedCodepoint(0x4E00) && quicktex::supportedCodepoint(0x036F) &&
              quicktex::supportedCodepoint(0xAC00),
          "supportedCodepoint hits");
    check(!quicktex::supportedCodepoint(0x00E9) && !quicktex::supportedCodepoint(0x4DFF) &&
              !quicktex::supportedCodepoint(0xD800),
          "supportedCodepoint misses");
    check(quicktex::isUnicodeSub(quicktex::Text(u"₃")) &&
              !quicktex::isUnicodeSub(quicktex::Text(u"⁷")) &&
              !quicktex::isUnicodeSub(quicktex::Text(u"x")),
          "isUnicodeSub set");
    checkText(quicktex::Text(quicktex::unicodeSubSup(quicktex::Text(u"₊"))), quicktex::Text(u"+"),
              "unicodeSubSup sub plus");
    checkText(quicktex::Text(quicktex::unicodeSubSup(quicktex::Text(u"⁷"))), quicktex::Text(u"7"),
              "unicodeSubSup sup seven");
    checkText(quicktex::Text(quicktex::unicodeSubSup(quicktex::Text(u"ᵦ"))), quicktex::Text(u"β"),
              "unicodeSubSup astral-ish beta");
    checkText(quicktex::Text(quicktex::unicodeSubSup(quicktex::Text(u"\U0001D400"))),
              quicktex::Text(), "unicodeSubSup absent");
    check(quicktex::isAtom(quicktex::Text(u"rel")) && quicktex::isAtom(quicktex::Text(u"open")),
          "isAtom hits");
    check(
        !quicktex::isAtom(quicktex::Text(u"mord")) && !quicktex::isAtom(quicktex::Text(u"spacing")),
        "isAtom misses");
}

void testTokenAndLocation() {
    auto input = std::make_shared<const quicktex::Text>(quicktex::Text(u"ab\\cd"));
    const quicktex::Token first(u"a",
                                quicktex::SourceLocation{.input = input, .start = 0, .end = 1});
    const quicktex::Token last(u"d",
                               quicktex::SourceLocation{.input = input, .start = 4, .end = 5});
    const quicktex::Token merged = first.range(last, quicktex::Text(u"abcd"));
    checkText(merged.text, quicktex::Text(u"abcd"), "Token.range text");
    check(merged.loc.has_value() && merged.loc->start == 0 && merged.loc->end == 5,
          "Token.range merges loc");

    auto other = std::make_shared<const quicktex::Text>(quicktex::Text(u"zz"));
    const quicktex::Token foreign(u"z",
                                  quicktex::SourceLocation{.input = other, .start = 0, .end = 1});
    check(!first.range(foreign, quicktex::Text(u"x")).loc.has_value(),
          "Token.range across inputs has no loc");
    const quicktex::Token noLoc(u"?", std::nullopt);
    check(!noLoc.range(last, quicktex::Text(u"?")).loc.has_value(),
          "Token.range without first loc");
}

void testNodesHelpers() {
    quicktex::OrdgroupNode group;
    group.kind = quicktex::NodeKind::Ordgroup;
    group.mode = quicktex::Mode::Math;
    const quicktex::Node *base = &group;
    check(quicktex::isNode<quicktex::OrdgroupNode>(base), "isNode hit");
    check(!quicktex::isNode<quicktex::ColorNode>(base), "isNode miss");
    check(quicktex::nodeAs<quicktex::OrdgroupNode>(base) == &group, "nodeAs hit");
    check(quicktex::nodeAs<quicktex::ColorNode>(base) == nullptr, "nodeAs miss");
    check(quicktex::nodeAs<quicktex::OrdgroupNode>(base) == &group, "nodeAs const hit");
    checkUtf8(std::string(quicktex::nodeKindName(quicktex::NodeKind::LeftrightRight)),
              "leftright-right", "nodeKindName leftright-right");
    checkUtf8(std::string(quicktex::nodeKindName(quicktex::NodeKind::XArrow)), "xArrow",
              "nodeKindName xArrow");
    checkUtf8(std::string(quicktex::nodeKindName(quicktex::NodeKind::AccentToken)), "accent-token",
              "nodeKindName accent-token");

    // normalizeArgument / ordargument（defineFunction.ts）。
    quicktex::NodePtr inner = std::make_unique<quicktex::MathOrdNode>();
    inner->kind = quicktex::NodeKind::Mathord;
    inner->mode = quicktex::Mode::Math;
    auto single = std::make_unique<quicktex::OrdgroupNode>();
    single->kind = quicktex::NodeKind::Ordgroup;
    single->mode = quicktex::Mode::Math;
    single->body.push_back(std::move(inner));
    quicktex::NodePtr normalized = quicktex::normalizeArgument(std::move(single));
    check(quicktex::isNode<quicktex::MathOrdNode>(normalized.get()),
          "normalizeArgument unwraps single-child ordgroup");

    auto pair = std::make_unique<quicktex::OrdgroupNode>();
    pair->kind = quicktex::NodeKind::Ordgroup;
    pair->mode = quicktex::Mode::Math;
    for (int i = 0; i < 2; ++i) {
        auto child = std::make_unique<quicktex::MathOrdNode>();
        child->kind = quicktex::NodeKind::Mathord;
        child->mode = quicktex::Mode::Math;
        pair->body.push_back(std::move(child));
    }
    const quicktex::NodeList listed = quicktex::ordargument(std::move(pair));
    check(listed.size() == 2, "ordargument spreads ordgroup body");

    auto leaf = std::make_unique<quicktex::MathOrdNode>();
    leaf->kind = quicktex::NodeKind::Mathord;
    leaf->mode = quicktex::Mode::Math;
    const quicktex::NodeList wrapped = quicktex::ordargument(std::move(leaf));
    check(wrapped.size() == 1, "ordargument wraps non-ordgroup");
}

void testMathmlSerialization() {
    namespace mathml = quicktex::mathml;
    // <mo mathvariant="normal">≥</mo>
    mathml::MathNode mo(mathml::MathNodeType::Mo);
    mo.setAttribute(quicktex::Text(u"mathvariant"), quicktex::Text(u"normal"));
    mo.children.push_back(mathml::MathmlChild{mathml::TextNode{quicktex::Text(u"\u2265")}});
    checkText(mathml::toMarkup(mathml::MathmlChild{mo}),
              quicktex::Text(u"<mo mathvariant=\"normal\">\u2265</mo>"), "mathml mo markup");
    checkText(mathml::toText(mathml::MathmlChild{mo}), quicktex::Text(u"\u2265"),
              "mathml mo toText");

    // 属性值转义；setAttribute 原位替换保持插入序。
    mathml::MathNode node(mathml::MathNodeType::Mspace);
    node.setAttribute(quicktex::Text(u"lspace"), quicktex::Text(u"0em"));
    node.setAttribute(quicktex::Text(u"rspace"), quicktex::Text(u"a\"b<c>"));
    node.setAttribute(quicktex::Text(u"lspace"), quicktex::Text(u"1em"));
    checkText(mathml::toMarkup(mathml::MathmlChild{node}),
              quicktex::Text(u"<mspace lspace=\"1em\" rspace=\"a&quot;b&lt;c&gt;\"></mspace>"),
              "mathml attribute escape and in-place replace");
    const std::optional<quicktex::TextView> lspace = node.getAttribute(quicktex::Text(u"lspace"));
    check(lspace.has_value() && lspace.value() == quicktex::TextView(u"1em"),
          "mathml getAttribute");
    check(!node.getAttribute(quicktex::Text(u"missing")).has_value(),
          "mathml getAttribute missing");

    // class 过滤空串（上游 createClass）。
    mathml::MathNode withClass(mathml::MathNodeType::Mspace, {},
                               {quicktex::Text(u"pstrut"), quicktex::Text(u"")});
    withClass.addClass(quicktex::Text(u"delimsplit"));
    checkText(mathml::toMarkup(mathml::MathmlChild{withClass}),
              quicktex::Text(u"<mspace class =\"pstrut delimsplit\"></mspace>"),
              "mathml class attribute with empty filter");

    // 空白节点两种形态。
    mathml::SpaceNode thin(1.0 / 6.0);
    checkText(mathml::toMarkup(mathml::MathmlChild{thin}), quicktex::Text(u"<mtext>\u2009</mtext>"),
              "mathml space with character");
    mathml::SpaceNode wide(1.0);
    checkText(mathml::toMarkup(mathml::MathmlChild{wide}),
              quicktex::Text(u"<mspace width=\"1em\"/>"), "mathml space without character");
    checkText(wide.toText(), quicktex::Text(u" "), "mathml space toText fallback");

    // DocumentFragment 直接拼接子节点。
    mathml::DocumentFragment fragment;
    fragment.children.push_back(mathml::MathmlChild{mathml::TextNode{quicktex::Text(u"a")}});
    fragment.children.push_back(mathml::MathmlChild{mathml::TextNode{quicktex::Text(u"b")}});
    checkText(mathml::toMarkup(mathml::MathmlChild{fragment}), quicktex::Text(u"ab"),
              "mathml fragment markup");

    // 公开结构树转换：UTF-8、class 折叠为最后一个属性、文本子节点保留原文。
    mathml::MathNode root(mathml::MathNodeType::Math);
    root.setAttribute(quicktex::Text(u"xmlns"),
                      quicktex::Text(u"http://www.w3.org/1998/Math/MathML"));
    root.setAttribute(quicktex::Text(u"display"), quicktex::Text(u"block"));
    root.addClass(quicktex::Text(u"katex"));
    root.children.push_back(mathml::MathmlChild{mathml::TextNode{quicktex::Text(u"x&")}});
    const quicktex::MathmlElement tree = mathml::toMathmlElement(root);
    check(tree.tag == "math", "toMathmlElement tag");
    check(tree.attributes.size() == 3 && tree.attributes[0].name == "xmlns" &&
              tree.attributes[1].name == "display" && tree.attributes[2].name == "class" &&
              tree.attributes[2].value == "katex",
          "toMathmlElement attribute order with class last");
    check(tree.children.size() == 1 && std::holds_alternative<std::string>(tree.children[0]) &&
              std::get<std::string>(tree.children[0]) == "x&",
          "toMathmlElement text child keeps raw text");
}

void runUnitTests() {
    const int before = g_failures;
    testTextConversions();
    testJsNumberToString();
    testEscapeMarkup();
    testLexer();
    testParseError();
    testUnitsStyleOptions();
    testUnicodeAndRanges();
    testTokenAndLocation();
    testNodesHelpers();
    testMathmlSerialization();
    const int failed = g_failures - before;
    std::printf("%s quicktex unit: %d failures\n", failed == 0 ? "PASS" : "FAIL", failed);
}

// ---- 差分金测段 ----

// 打印首个差异位置附近的上下文（两侧各 60 字节）
void reportMismatch(const QString &tex, bool display, std::string_view actual,
                    std::string_view expected) {
    std::size_t at = 0;
    const std::size_t common = actual.size() < expected.size() ? actual.size() : expected.size();
    while (at < common && actual[at] == expected[at]) ++at;
    const auto clip = [at](std::string_view s) {
        const std::size_t from = at > 60 ? at - 60 : 0;
        const std::size_t to = s.size() < at + 60 ? s.size() : at + 60;
        return std::string(s.substr(from, to - from));
    };
    std::printf("  tex(display=%d): %s\n", display ? 1 : 0, qPrintable(tex));
    std::printf("  at byte %zu\n  actual  : …%s…\n  expected: …%s…\n", at, clip(actual).c_str(),
                clip(expected).c_str());
}

// 命令行选项（见文件头）。
struct GoldenCli {
    QString goldenPath;
    QStringList has;
    QStringList notHas;
    QString source;  // 只跑 source 字段含该子串的用例
    bool histogram = false;
    bool unit = true;
    int maxReport = 30;
};

GoldenCli g_cli;
int g_reported = 0;  // 已逐条打印的失败数

enum class Verdict { Pass, Fail };

bool parseCli(int argc, char **argv) {
    for (int i = 1; i < argc; ++i) {
        const QString arg = QString::fromLocal8Bit(argv[i]);
        const bool hasValue = i + 1 < argc;
        if (arg == QStringLiteral("--has") && hasValue) {
            g_cli.has.push_back(QString::fromUtf8(argv[++i]));
        } else if (arg == QStringLiteral("--not-has") && hasValue) {
            g_cli.notHas.push_back(QString::fromUtf8(argv[++i]));
        } else if (arg == QStringLiteral("--source") && hasValue) {
            g_cli.source = QString::fromUtf8(argv[++i]);
        } else if (arg == QStringLiteral("--max-report") && hasValue) {
            bool ok = false;
            g_cli.maxReport = QString::fromLocal8Bit(argv[++i]).toInt(&ok);
            if (!ok) return false;
        } else if (arg == QStringLiteral("--hist")) {
            g_cli.histogram = true;
        } else if (arg == QStringLiteral("--no-unit")) {
            g_cli.unit = false;
        } else if (!arg.startsWith(QLatin1String("--")) && g_cli.goldenPath.isEmpty()) {
            g_cli.goldenPath = arg;
        } else {
            std::printf("unknown or incomplete option: %s\n", qPrintable(arg));
            return false;
        }
    }
    if (g_cli.goldenPath.isEmpty()) {
        g_cli.goldenPath = QString::fromUtf8(STEER_QUICKTEX_GOLDEN_PATH);
    }
    return true;
}

// --has / --not-has / --source 子集筛选。
bool selected(const QString &tex, const QString &source) {
    if (!g_cli.source.isEmpty() && !source.contains(g_cli.source)) return false;
    const auto inTex = [&tex](const QString &needle) { return tex.contains(needle); };
    return std::ranges::all_of(g_cli.has, inTex) && std::ranges::none_of(g_cli.notHas, inTex);
}

// 频次表降序打印（同频按名字升序），最多 limit 项。
void printTally(const QHash<QString, int> &tally, const char *title, int limit) {
    std::vector<std::pair<QString, int>> entries;
    entries.reserve(static_cast<std::size_t>(tally.size()));
    for (auto it = tally.cbegin(); it != tally.cend(); ++it) {
        entries.emplace_back(it.key(), it.value());
    }
    std::ranges::sort(entries, [](const auto &a, const auto &b) {
        return a.second != b.second ? a.second > b.second : a.first < b.first;
    });
    const std::size_t maxEntries = limit > 0 ? static_cast<std::size_t>(limit) : 0;
    std::printf("%s\n", title);
    for (std::size_t i = 0; i < entries.size() && i < maxEntries; ++i) {
        std::printf("  %5d  %s\n", entries[i].second, qPrintable(entries[i].first));
    }
}

// 失败用例里的控制序列（\\[a-zA-Z@]+）计入直方图。
void tallyControlSequences(const QString &tex, QHash<QString, int> &tally) {
    const QRegularExpression controlSequence(QStringLiteral("\\\\[a-zA-Z@]+"));
    for (auto it = controlSequence.globalMatch(tex); it.hasNext();) {
        ++tally[it.next().captured(0)];
    }
}

// 逐条打印受 --max-report 限制；超限后只计数。返回是否应打印。
bool reportDetails() { return g_reported++ < g_cli.maxReport; }

// QString → UTF-8 经库的编码器（孤代理项按 WTF-8）。Qt 的 toStdString 会
// 丢弃孤代理，含 `\ud835` 之类上下文截断的金测行会失真。
std::string toUtf8(const QString &text) {
    quicktex::Text units;
    units.reserve(static_cast<std::size_t>(text.size()));
    for (const QChar unit : text) units.push_back(unit.unicode());
    return quicktex::textToUtf8(units);
}

Verdict checkGoldenCase(const QJsonObject &line, int lineNo) {
    const QString tex = line.value(QStringLiteral("tex")).toString();
    const bool display = line.value(QStringLiteral("display")).toBool();
    const bool ok = line.value(QStringLiteral("ok")).toBool();
    quicktex::Options options{.displayMode = display};
    std::expected<std::string, quicktex::ParseError> result =
        quicktex::renderToMarkup(toUtf8(tex), options);

    if (ok) {
        const std::string expectedMarkup = toUtf8(line.value(QStringLiteral("mathml")).toString());
        if (result.has_value() && *result == expectedMarkup) {
            return Verdict::Pass;
        }
        if (reportDetails()) {
            std::printf("FAIL line %d expected success\n", lineNo);
            if (result.has_value()) {
                reportMismatch(tex, display, *result, expectedMarkup);
            } else {
                std::printf("  got error: %s\n", result.error().message.c_str());
            }
        }
        return Verdict::Fail;
    }

    // 上游偶发非 ParseError 的异常（TypeError / RangeError 等）：只要求
    // C++ 同样以错误返回，不比对消息（见 tests/fixtures/quicktex/README.md）
    const QString name = line.value(QStringLiteral("name")).toString(QStringLiteral("ParseError"));
    const std::string expectedError = toUtf8(line.value(QStringLiteral("error")).toString());
    const bool compareMessage = name == QStringLiteral("ParseError");
    if (!result.has_value() && (!compareMessage || result.error().message == expectedError)) {
        return Verdict::Pass;
    }
    if (reportDetails()) {
        std::printf("FAIL line %d expected error\n", lineNo);
        if (result.has_value()) {
            std::printf("  got success: %.120s…\n", result->c_str());
        } else {
            std::printf("  actual  : %s\n  expected: %s\n", result.error().message.c_str(),
                        expectedError.c_str());
        }
    }
    return Verdict::Fail;
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    if (!parseCli(argc, argv)) return 2;

    if (g_cli.unit) runUnitTests();

    QFile file(g_cli.goldenPath);
    if (!file.open(QIODevice::ReadOnly)) {
        std::printf("FAIL cannot open golden file %s (生成：bun script/quicktex/gen-golden.ts)\n",
                    qPrintable(g_cli.goldenPath));
        return 2;
    }

    int total = 0;
    int failures = 0;
    int lineNo = 0;
    QHash<QString, int> histogram;
    while (!file.atEnd()) {
        const QByteArray raw = file.readLine().trimmed();
        ++lineNo;
        if (raw.isEmpty()) continue;
        QJsonParseError error;
        const QJsonDocument doc = QJsonDocument::fromJson(raw, &error);
        if (error.error != QJsonParseError::NoError || !doc.isObject()) {
            std::printf("FAIL golden line %d is not a JSON object: %s\n", lineNo,
                        qPrintable(error.errorString()));
            ++failures;
            continue;
        }
        const QJsonObject object = doc.object();
        const QString tex = object.value(QStringLiteral("tex")).toString();
        if (!selected(tex, object.value(QStringLiteral("source")).toString())) continue;
        const Verdict verdict = checkGoldenCase(object, lineNo);
        ++total;
        if (verdict == Verdict::Fail) {
            ++failures;
            if (g_cli.histogram) tallyControlSequences(tex, histogram);
        }
    }

    if (g_cli.histogram && failures > 0) {
        printTally(histogram, "failure histogram (control sequences in failing tex):", 40);
    }
    const bool pass = g_failures == 0 && failures == 0;
    std::printf("%s quicktex golden: %d cases, %d failures\n", pass ? "PASS" : "FAIL", total,
                failures);
    return pass ? 0 : 1;
}

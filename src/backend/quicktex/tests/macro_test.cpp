// QuickTeX 宏系统单元测试（Qt 无关）：Namespace / MacroExpander /
// 字符串体宏替换 / 20 个函数体宏。期望值按上游 KaTeX 0.19.1 TypeScript
// 推导，报错文案对照真实实现（bun）复核。
//
// 跑法：./build/quicktex_macro_test；注册进 ctest（ctest -R quicktex_macro）。
#include <algorithm>
#include <optional>
#include <utility>
#include <variant>
#include <vector>

#include "quicktex/src/CodeMacros.h"
#include "quicktex/src/MacroExpander.h"
#include "quicktex/src/Namespace.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/tables/Tables.h"
#include "quicktex/tests/TestCheck.h"

namespace {

using quicktex::builtinMacros;
using quicktex::findCodeMacro;
using quicktex::Lexer;
using quicktex::MacroDefinition;
using quicktex::MacroExpander;
using quicktex::MacroExpansion;
using quicktex::MacroFunction;
using quicktex::Mode;
using quicktex::Namespace;
using quicktex::ParseError;
using quicktex::Settings;
using quicktex::Text;
using quicktex::Token;
using quicktex::utf8ToText;
using quicktex::test::check;
using quicktex::test::report;
namespace tables = quicktex::tables;

// UTF-8 测试字面量 → Text（字面量恒合法；坏编码记一次失败）。
Text T(std::string_view utf8) {
    auto text = utf8ToText(utf8);
    if (!text.has_value()) {
        check(false, "test literal is valid utf-8");
        return Text{};
    }
    return std::move(*text);
}

// 把字符串体按宏展开体的栈序（逆序）词出。
std::vector<Token> reverseLex(const Text &body) {
    Lexer lexer(body);
    std::vector<Token> tokens;
    for (;;) {
        auto tok = lexer.lex();
        if (!tok.has_value() || tok->text == u"EOF") break;
        tokens.push_back(std::move(*tok));
    }
    std::reverse(tokens.begin(), tokens.end());
    return tokens;
}

// 全展开结果：ok 时 text 为全部 token 文本拼接（EOF 止），否则带错误。
struct Expanded {
    bool ok = false;
    Text text;
    ParseError error;
};

Expanded expandAllOf(MacroExpander &expander) {
    Expanded out;
    for (;;) {
        auto token = expander.expandNextToken();
        if (!token.has_value()) {
            out.error = token.error();
            return out;
        }
        if (token->text == u"EOF") break;
        out.text += token->text;
    }
    out.ok = true;
    return out;
}

Expanded expandAll(const Text &input) {
    MacroExpander expander(input, Settings{}, Mode::Math);
    return expandAllOf(expander);
}

// 期望成功且文本一致。
void checkExpansion(const Expanded &out, const Text &expected, std::string_view what) {
    check(out.ok, what);
    if (out.ok) check(out.text == expected, what);
}

// 期望失败且 rawMessage 一致。
void checkFailure(const Expanded &out, std::string_view rawMessage, std::string_view what) {
    check(!out.ok, what);
    if (!out.ok) check(out.error.rawMessage == rawMessage, what);
}

void testBuiltinMacros() {
    const auto &macros = builtinMacros();
    std::size_t codeCount = 0;
    bool allCodeFound = true;
    for (const auto name : tables::codeMacroNames()) {
        ++codeCount;
        const auto *code = findCodeMacro(name);
        if (code == nullptr) allCodeFound = false;
        auto it = macros.find(Text{name});
        if (it == macros.end() || !std::holds_alternative<MacroFunction>(it->second)) {
            allCodeFound = false;
        }
    }
    check(allCodeFound, "builtinMacros registers every codeMacroName as MacroFunction");
    check(macros.size() == tables::stringMacros().size() + codeCount,
          "builtinMacros size = stringMacros + codeMacros");
    bool allStrings = true;
    for (const auto &entry : tables::stringMacros()) {
        auto it = macros.find(Text{entry.name});
        if (it == macros.end() || !std::holds_alternative<Text>(it->second) ||
            std::get<Text>(it->second) != Text{entry.body}) {
            allStrings = false;
        }
    }
    check(allStrings, "builtinMacros covers every string macro body verbatim");
    auto bgroup = macros.find(Text{u"\\bgroup"});
    check(bgroup != macros.end() && std::get<Text>(bgroup->second) == u"{",
          "\\bgroup expands to {");
}

void testNamespace() {
    Namespace ns;
    check(!ns.has(u"x"), "empty namespace lacks x");
    const MacroDefinition def{Text{u"1"}};
    ns.set(u"x", def);
    check(ns.has(u"x"), "set makes has true");
    auto got = ns.get(u"x");
    check(got.has_value() && std::holds_alternative<Text>(*got) && std::get<Text>(*got) == u"1",
          "get returns set value");

    // 局部 set 在组结束处撤销
    ns.beginGroup();
    ns.set(u"x", MacroDefinition{Text{u"2"}});
    got = ns.get(u"x");
    check(got.has_value() && std::get<Text>(*got) == u"2", "group-local set visible inside");
    check(ns.endGroup().has_value(), "endGroup ok");
    got = ns.get(u"x");
    check(got.has_value() && std::get<Text>(*got) == u"1", "endGroup restores previous value");

    // 组内新增名随组消失
    ns.beginGroup();
    ns.set(u"y", def);
    check(ns.has(u"y"), "group-local new name visible");
    check(ns.endGroup().has_value(), "endGroup ok");
    check(!ns.has(u"y"), "endGroup removes group-local name");

    // set(nullopt) 删除并按撤销恢复
    ns.set(u"x", def);
    ns.beginGroup();
    ns.set(u"x", std::nullopt);
    check(!ns.has(u"x"), "set(nullopt) deletes");
    check(ns.endGroup().has_value(), "endGroup ok");
    check(ns.has(u"x"), "endGroup restores deleted name");

    // 全局 set 跨 endGroup 存活
    ns.beginGroup();
    ns.beginGroup();
    ns.set(u"g", def, true);
    check(ns.endGroup().has_value(), "endGroup ok");
    check(ns.has(u"g"), "global set survives inner endGroup");
    check(ns.endGroup().has_value(), "endGroup ok");
    check(ns.has(u"g"), "global set survives all endGroups");

    // 全局删除同样跨组存活
    ns.beginGroup();
    ns.set(u"g", std::nullopt, true);
    check(ns.endGroup().has_value(), "endGroup ok");
    check(!ns.has(u"g"), "global delete survives endGroup");

    // 未平衡 endGroup：上游 ParseError 文案
    auto unbalanced = Namespace{}.endGroup();
    check(!unbalanced.has_value() &&
              unbalanced.error().rawMessage ==
                  "Unbalanced namespace destruction: attempt to pop global namespace; "
                  "please report this as a bug",
          "unbalanced endGroup error message");

    // endGroups 全部撤销
    ns.beginGroup();
    ns.set(u"z", def);
    ns.beginGroup();
    ns.set(u"z", MacroDefinition{Text{u"9"}});
    ns.endGroups();
    check(!ns.has(u"z"), "endGroups undoes nested sets");

    // builtins 层可见
    Namespace withBuiltins(builtinMacros());
    check(withBuiltins.has(u"\\noexpand"), "builtin macro visible via has");
    check(withBuiltins.get(u"\\noexpand").has_value(), "builtin macro gettable");
}

void testTokenStackBasics() {
    MacroExpander expander(T("ab"), Settings{}, Mode::Math);
    auto f1 = expander.future();
    check(f1.has_value() && f1->text == u"a", "future lexes first token");
    auto f2 = expander.future();
    check(f2.has_value() && f2->text == u"a", "future is idempotent");
    auto p1 = expander.popToken();
    check(p1.has_value() && p1->text == u"a", "popToken returns top");
    auto p2 = expander.popToken();
    check(p2.has_value() && p2->text == u"b", "popToken advances");
    expander.pushToken(Token{T("X"), std::nullopt});
    auto p3 = expander.popToken();
    check(p3.has_value() && p3->text == u"X", "pushToken puts token back");

    MacroExpander fed(T("a"), Settings{}, Mode::Math);
    fed.macros.set(u"\\m", MacroDefinition{Text{u"x"}});
    fed.feed(T("\\m"));
    auto t = fed.expandNextToken();
    check(t.has_value() && t->text == u"x", "feed replaces input, macros persist");
    fed.switchMode(Mode::Textual);
    check(fed.mode == Mode::Textual, "switchMode changes mode");

    MacroExpander spaced(T("  x"), Settings{}, Mode::Math);
    check(spaced.consumeSpaces().has_value(), "consumeSpaces ok");
    auto f = spaced.future();
    check(f.has_value() && f->text == u"x", "consumeSpaces stops at non-space");
}

void testStringMacros() {
    // #1 替换
    {
        MacroExpander e(T("\\greet{x}"), Settings{}, Mode::Math);
        e.macros.set(u"\\greet", MacroDefinition{Text{u"hello #1!"}});
        checkExpansion(expandAllOf(e), T("hello x!"), "string macro substitutes #1");
    }
    // ## → #
    {
        MacroExpander e(T("\\m{X}"), Settings{}, Mode::Math);
        e.macros.set(u"\\m", MacroDefinition{Text{u"a#1b##c"}});
        checkExpansion(expandAllOf(e), T("aXb#c"), "string macro collapses ## to #");
    }
    // 多参
    {
        MacroExpander e(T("\\m{A}{B}"), Settings{}, Mode::Math);
        e.macros.set(u"\\m", MacroDefinition{Text{u"#2-#1"}});
        checkExpansion(expandAllOf(e), T("B-A"), "string macro multi-arg substitution");
    }
    // 空体展开为空（控制字吞掉尾随空格，无空格 token）
    {
        MacroExpander e(T("\\m z"), Settings{}, Mode::Math);
        e.macros.set(u"\\m", MacroDefinition{Text{u""}});
        checkExpansion(expandAllOf(e), T("z"), "empty body expands to nothing");
    }
    // 参数缺失 → 上游报错文案
    {
        MacroExpander e(T("\\m"), Settings{}, Mode::Math);
        e.macros.set(u"\\m", MacroDefinition{Text{u"#1"}});
        checkFailure(expandAllOf(e), "Unexpected end of input in a macro argument, expected '}'",
                     "missing argument errors at end of input");
    }
    // 占位符越过 numArgs（上游为 TypeError；归一为 ParseError）
    {
        MacroExpander e(T("\\m{a}"), Settings{}, Mode::Math);
        MacroExpansion bad;
        bad.tokens = reverseLex(T("#2"));
        bad.numArgs = 1;
        e.macros.set(u"\\m", MacroDefinition{std::move(bad)});
        checkFailure(expandAllOf(e), "Not a valid argument number",
                     "placeholder beyond numArgs errors");
    }
    // 末尾悬挂 #
    {
        MacroExpander e(T("\\m{a}"), Settings{}, Mode::Math);
        MacroExpansion dangling;
        dangling.tokens = reverseLex(T("a#"));
        dangling.numArgs = 1;
        e.macros.set(u"\\m", MacroDefinition{std::move(dangling)});
        checkFailure(expandAllOf(e), "Incomplete placeholder at end of macro body",
                     "trailing # errors");
    }
    // 非法参数号
    {
        MacroExpander e(T("\\m{a}"), Settings{}, Mode::Math);
        MacroExpansion invalid;
        invalid.tokens = reverseLex(T("#x"));
        invalid.numArgs = 1;
        e.macros.set(u"\\m", MacroDefinition{std::move(invalid)});
        checkFailure(expandAllOf(e), "Not a valid argument number", "non-digit placeholder errors");
    }
    // 宏体文本经 token loc 保活（展开器析构后仍可读）
    {
        std::optional<Token> kept;
        {
            MacroExpander e(T("\\m"), Settings{}, Mode::Math);
            e.macros.set(u"\\m", MacroDefinition{Text{u"xy"}});
            auto token = e.expandNextToken();
            check(token.has_value(), "macro expands");
            if (token.has_value()) kept = std::move(*token);
        }
        check(kept.has_value() && kept->loc.has_value() && kept->loc->input != nullptr &&
                  kept->loc->input->size() == 2 && (*kept->loc->input)[0] == u'x',
              "macro body text kept alive via token loc");
    }
    // catcode 门：单码元名字非活动字符（≠13）不展开
    {
        MacroExpander e(T("é"), Settings{}, Mode::Math);
        e.macros.set(u"é", MacroDefinition{Text{u"Q"}});
        e.lexer.setCatcode(Text{u"é"}, 12);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"é", "non-active catcode char not expanded");
    }
    {
        MacroExpander e(T("é"), Settings{}, Mode::Math);
        e.macros.set(u"é", MacroDefinition{Text{u"Q"}});
        e.lexer.setCatcode(Text{u"é"}, 13);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"Q", "active char (catcode 13) expands");
    }
}

void testNoexpand() {
    {
        MacroExpander e(T("\\noexpand\\m z"), Settings{}, Mode::Math);
        e.macros.set(u"\\m", MacroDefinition{Text{u"x"}});
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\relax", "\\noexpand on expandable yields \\relax");
        auto next = e.popToken();
        check(next.has_value() && next->text == u"z", "\\noexpand does not consume beyond token");
    }
    {
        // 不可展开 token 原样保留（无 relax 改写）；单字符后空格 token 保留
        MacroExpander e(T("\\noexpand+ q"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"+", "\\noexpand on non-expandable keeps token");
        auto space = e.popToken();
        auto next = e.popToken();
        check(space.has_value() && space->text == u" " && next.has_value() && next->text == u"q",
              "rest of input intact");
    }
    // expandTokens 里 \noexpand 的展开是 token 本身（标志清除）
    {
        MacroExpander e(T(""), Settings{}, Mode::Math);
        e.macros.set(u"\\m", MacroDefinition{Text{u"x"}});
        Token flagged{T("\\m"), std::nullopt};
        flagged.noexpand = true;
        flagged.treatAsRelax = true;
        std::vector<Token> input;
        input.push_back(std::move(flagged));
        auto out = e.expandTokens(std::move(input));
        check(out.has_value() && out->size() == 1 && (*out)[0].text == u"\\m" &&
                  !(*out)[0].noexpand && !(*out)[0].treatAsRelax,
              "expandTokens clears \\noexpand flags");
    }
}

void testExpandafter() {
    {
        MacroExpander e(T("\\expandafter\\relax\\m z"), Settings{}, Mode::Math);
        e.macros.set(u"\\m", MacroDefinition{Text{u"x"}});
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\relax", "\\expandafter yields the held token");
        auto next = e.popToken();
        check(next.has_value() && next->text == u"x", "\\expandafter expanded the token after t");
        auto last = e.popToken();
        check(last.has_value() && last->text == u"z", "rest of input intact");
        check(e.expansionCount >= 1, "expansion was counted");
    }
    // expandAfterFuture
    {
        MacroExpander e(T("\\m q"), Settings{}, Mode::Math);
        e.macros.set(u"\\m", MacroDefinition{Text{u"y"}});
        auto f = e.expandAfterFuture();
        check(f.has_value() && f->text == u"y", "expandAfterFuture returns expanded top");
    }
    {
        MacroExpander e(T("q r"), Settings{}, Mode::Math);
        auto f = e.expandAfterFuture();
        check(f.has_value() && f->text == u"q", "expandAfterFuture keeps unexpandable top");
    }
}

void testArgSelectionMacros() {
    // \@ifnextchar 的 consumeSpaces 吞掉前瞻前空格，故 yes/no 后无空格 token
    checkExpansion(expandAll(T("\\@ifnextchar{x}{yes}{no} x")), T("yesx"),
                   "\\@ifnextchar matches next char");
    checkExpansion(expandAll(T("\\@ifnextchar{x}{yes}{no} y")), T("noy"),
                   "\\@ifnextchar takes else branch");
    checkExpansion(expandAll(T("\\@firstoftwo{a}{b}")), T("a"), "\\@firstoftwo picks first");
    checkExpansion(expandAll(T("\\@secondoftwo{a}{b}")), T("b"), "\\@secondoftwo picks second");
    checkExpansion(expandAll(T("\\TextOrMath{t}{m}")), T("m"), "\\TextOrMath math branch");
    {
        MacroExpander e(T("\\TextOrMath{t}{m}"), Settings{}, Mode::Textual);
        checkExpansion(expandAllOf(e), T("t"), "\\TextOrMath text branch");
    }
    {
        MacroExpander e(T("\\TextOrMath{t}{m}"), Settings{}, Mode::Math);
        e.switchMode(Mode::Textual);
        checkExpansion(expandAllOf(e), T("t"), "\\TextOrMath follows switchMode");
    }
}

void testMaxExpand() {
    {
        MacroExpander e(T("\\loop"), Settings{}, Mode::Math);
        e.macros.set(u"\\loop", MacroDefinition{Text{u"\\loop"}});
        auto t = e.expandNextToken();
        check(!t.has_value() && t.error().rawMessage ==
                                    "Too many expansions: infinite loop or need to increase "
                                    "maxExpand setting",
              "self-recursive macro hits maxExpand message");
    }
    {
        Settings settings;
        settings.maxExpand = 3;
        MacroExpander e(T("\\m\\m\\m\\m"), settings, Mode::Math);
        e.macros.set(u"\\m", MacroDefinition{Text{u"x"}});
        auto out = expandAllOf(e);
        check(!out.ok && out.error.rawMessage ==
                             "Too many expansions: infinite loop or need to increase "
                             "maxExpand setting",
              "maxExpand override takes effect");
    }
}

void testCharMacro() {
    checkExpansion(expandAll(T("\\char65")), T("\\@char{65}"), "\\char decimal");
    checkExpansion(expandAll(T("\\char'101")), T("\\@char{65}"), "\\char octal");
    checkExpansion(expandAll(T("\\char\"41")), T("\\@char{65}"), "\\char hex");
    checkExpansion(expandAll(T("\\char`a")), T("\\@char{97}"), "\\char backtick char");
    checkExpansion(expandAll(T("\\char`\\%")), T("\\@char{37}"), "\\char backtick escaped");
    checkExpansion(expandAll(T("\\char 8g")), T("\\@char{8}g"), "\\char stops at non-digit");
    checkFailure(expandAll(T("\\char x")), "Invalid base-10 digit x", "\\char invalid digit");
    checkFailure(expandAll(T("\\char'8")), "Invalid base-8 digit 8", "\\char invalid octal digit");
    checkFailure(expandAll(T("\\char`")), "\\char` missing argument", "\\char` missing argument");
}

void testDotsFamily() {
    // \dots 按 后随 token 选分支；\, 链路深，只查首个不可展开 token 与后续。
    {
        MacroExpander e(T("\\dots+"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\@cdots", "\\dots before bin picks \\cdots");
        auto next = e.popToken();
        check(next.has_value() && next->text == u"+", "\\cdots adds no space before +");
    }
    {
        MacroExpander e(T("\\dots,"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\ldots", "\\dots before comma picks \\dotsc");
        auto next = e.popToken();
        check(next.has_value() && next->text == u",", "\\dotsc adds no space after comma");
    }
    {
        MacroExpander e(T("\\dots)"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\ldots", "\\dots before ) picks \\dotso");
        auto mid = e.popToken();
        check(mid.has_value() && mid->text == u"\\,", "\\dotso adds \\, before close delim");
    }
    {
        MacroExpander e(T("\\dots\\sum"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\@cdots", "\\dots before \\sum picks \\dotsb");
        auto next = e.popToken();
        check(next.has_value() && next->text == u"\\sum", "\\sum preserved");
    }
    {
        // \not 是宏，expandAfterFuture 先展开它 → next = "\\html@mathml" →
        // 落 \dotso（真实 KaTeX 对 \dots\not= 亦产出 \ldots）
        MacroExpander e(T("\\dots\\not"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\ldots",
              "\\dots before \\not macro expands to \\ldots");
        auto next = e.popToken();
        check(next.has_value() && next->text == u"\\html@mathml",
              "\\not expansion sits below the dots");
    }
    {
        // 单步展开后以 "\\not" 开头的 token 命中 slice(0,4) 分支
        MacroExpander e(T("\\dots\\m"), Settings{}, Mode::Math);
        e.macros.set(u"\\m", MacroDefinition{Text{u"\\not"}});
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\@cdots",
              "\\dots before macro expanding to \\not picks \\dotsb");
        auto next = e.popToken();
        check(next.has_value() && next->text == u"\\not", "\\not preserved");
    }
    {
        MacroExpander e(T("\\dots\\Gamma"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\ldots", "\\dots before mathord picks \\dotso");
        auto next = e.popToken();
        check(next.has_value() && next->text == u"\\Gamma", "\\Gamma preserved");
    }
    {
        MacroExpander e(T("\\dots"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\ldots", "\\dots at end of input defaults to \\dotso");
    }
    {
        MacroExpander e(T("\\dotso x"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\ldots", "\\dotso plain adds no space");
        auto next = e.popToken();
        check(next.has_value() && next->text == u"x", "following token preserved");
    }
    {
        MacroExpander e(T("\\dotsc;"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\ldots", "\\dotsc before ; adds space");
        auto mid = e.popToken();
        check(mid.has_value() && mid->text == u"\\,", "\\dotsc emits \\, before ;");
    }
    {
        MacroExpander e(T("\\dotsc,"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\ldots", "\\dotsc before , adds no space");
        auto next = e.popToken();
        check(next.has_value() && next->text == u",", "comma directly follows");
    }
    {
        MacroExpander e(T("\\cdots)"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\@cdots", "\\cdots before ) adds space");
        auto mid = e.popToken();
        check(mid.has_value() && mid->text == u"\\,", "\\cdots emits \\,");
    }
    {
        MacroExpander e(T("\\cdots+"), Settings{}, Mode::Math);
        auto t = e.expandNextToken();
        check(t.has_value() && t->text == u"\\@cdots", "\\cdots before + adds no space");
    }
}

void testNewcommand() {
    checkExpansion(expandAll(T("\\newcommand{\\foo}{bar}\\foo")), T("bar"),
                   "\\newcommand defines and expands");
    checkExpansion(expandAll(T("\\newcommand{\\foo}[2]{#1+#2}\\foo{p}{q}")), T("p+q"),
                   "\\newcommand with args substitutes");
    checkExpansion(expandAll(T("\\newcommand{\\foo}[ 2 ]{#1+#2}\\foo{p}{q}")), T("p+q"),
                   "\\newcommand arg count trims whitespace");
    checkExpansion(expandAll(T("\\newcommand{\\foo}{x}\\renewcommand{\\foo}{y}\\foo")), T("y"),
                   "\\renewcommand redefines");
    checkExpansion(expandAll(T("\\providecommand{\\zz}{y}\\zz")), T("y"),
                   "\\providecommand defines missing");
    checkExpansion(expandAll(T("\\providecommand{+}{y}+")), T("+"),
                   "\\providecommand keeps existing");
    checkExpansion(expandAll(T("\\newcommand{\\foo}{bar}z")), T("z"),
                   "\\newcommand itself expands to nothing");
    checkFailure(expandAll(T("\\newcommand{ab}{x}")),
                 "\\newcommand's first argument must be a macro name",
                 "\\newcommand multi-token name error");
    checkFailure(expandAll(T("\\newcommand{+}{x}")),
                 "\\newcommand{+} attempting to redefine +; use \\renewcommand",
                 "\\newcommand redefinition error");
    checkFailure(expandAll(T("\\renewcommand{\\zzz}{x}")),
                 "\\renewcommand{\\zzz} when command \\zzz does not yet exist; use \\newcommand",
                 "\\renewcommand missing definition error");
    checkFailure(expandAll(T("\\newcommand{\\x}[a]{y}")), "Invalid number of arguments: a",
                 "\\newcommand invalid arg count error");
}

void testTagLiteral() {
    checkExpansion(expandAll(T("\\tag@literal{lbl}")), T("\\gdef\\df@tag{\\text{lbl}}"),
                   "\\tag@literal inlines its argument");
    {
        MacroExpander e(T("\\tag@literal{lbl}"), Settings{}, Mode::Math);
        e.macros.set(u"\\df@tag", MacroDefinition{Text{u"1"}});
        checkFailure(expandAllOf(e), "Multiple \\tag", "\\tag twice errors");
    }
    {
        // 空串定义按 JS 真值不算已定义；注意该测试里 \df@tag 是空串宏，
        // gullet 全展开时它自身展开为空（展开体不含 \df@tag token）
        MacroExpander e(T("\\tag@literal{lbl}"), Settings{}, Mode::Math);
        e.macros.set(u"\\df@tag", MacroDefinition{Text{u""}});
        checkExpansion(expandAllOf(e), T("\\gdef{\\text{lbl}}"),
                       "empty \\df@tag definition is not \"set\"");
    }
}

void testBraket() {
    // consumeArg 产出逆序 token，expandTokens 又自顶向下弹出，最终可见序
    // 为 L…R（与真实 KaTeX 对同一输入的 MathML mi 序一致）。
    checkExpansion(expandAll(T("\\bra@ket{L}{M}{}{R}{b}")), T("LbR"), "\\bra@ket basic");
    checkExpansion(expandAll(T("\\bra@ket{L}{M}{}{R}{x|y}")), T("LxMyR"),
                   "\\bra@ket | expands to middle");
    checkExpansion(expandAll(T("\\bra@ket{L}{M}{MM}{R}{x||y}")), T("LxMMyR"),
                   "\\bra@ket || expands to middleDouble");
    checkExpansion(expandAll(T("\\bra@set{L}{M}{}{R}{x|y}")), T("LxMyR"),
                   "\\bra@set | expands to middle");
    checkExpansion(expandAll(T("\\bra@set{L}{M}{MM}{R}{x||y}")), T("LxMMyR"),
                   "\\bra@set doubling lookahead consumes the second |");
    {
        // 分组收尾后 |/\| 定义被撤销
        MacroExpander e(T("\\bra@ket{L}{M}{}{R}{b}"), Settings{}, Mode::Math);
        checkExpansion(expandAllOf(e), T("LbR"), "\\bra@ket group cleanup ok");
        check(!e.macros.has(u"|"), "\\bra@ket leaves no | macro behind");
        check(!e.macros.has(u"\\|"), "\\bra@ket leaves no \\| macro behind");
    }
}

void testTerminalMacros() {
    // 上游走 console.log/error；内核无日志器，只消费参数不产生输出。
    checkExpansion(expandAll(T("\\message{hi}z")), T("z"),
                   "\\message consumes and outputs nothing");
    checkExpansion(expandAll(T("\\show+ z")), T(" z"), "\\show consumes one token");
    checkExpansion(expandAll(T("\\errmessage{bad}z")), T("z"),
                   "\\errmessage consumes and outputs nothing");
}

void testScanAndConsumeArg() {
    {
        MacroExpander e(T("[x]y"), Settings{}, Mode::Math);
        auto scanned = e.scanArgument(true);
        check(scanned.has_value() && scanned->has_value(), "optional argument found");
        check(scanned->has_value() && (*scanned)->text.empty(),
              "scanArgument result has empty text");
        auto a = e.popToken();
        auto eof = e.popToken();
        auto b = e.popToken();
        check(a.has_value() && a->text == u"x", "argument tokens pushed");
        check(eof.has_value() && eof->text == u"EOF", "EOF marker pushed after argument");
        check(b.has_value() && b->text == u"y", "input after argument intact");
    }
    {
        MacroExpander e(T("y"), Settings{}, Mode::Math);
        auto scanned = e.scanArgument(true);
        check(scanned.has_value() && !scanned->has_value(), "missing optional argument");
        auto f = e.future();
        check(f.has_value() && f->text == u"y", "input untouched when optional missing");
    }
    {
        MacroExpander e(T("{a b}"), Settings{}, Mode::Math);
        auto scanned = e.scanArgument(false);
        check(scanned.has_value() && scanned->has_value(), "mandatory argument scanned");
        auto a = e.popToken();
        auto s = e.popToken();
        auto b = e.popToken();
        auto eof = e.popToken();
        check(a.has_value() && a->text == u"a", "scanArgument pushes argument tokens");
        check(s.has_value() && s->text == u" ", "interior space kept");
        check(b.has_value() && b->text == u"b", "outer braces stripped");
        check(eof.has_value() && eof->text == u"EOF", "EOF marker present");
    }
    {
        MacroExpander e(T("}"), Settings{}, Mode::Math);
        auto scanned = e.scanArgument(false);
        check(!scanned.has_value() && scanned.error().rawMessage == "Extra }",
              "scanArgument extra } error");
    }
    {
        MacroExpander e(T(""), Settings{}, Mode::Math);
        auto scanned = e.scanArgument(false);
        check(
            !scanned.has_value() && scanned.error().rawMessage ==
                                        "Unexpected end of input in a macro argument, expected '}'",
            "scanArgument eof error message");
    }
    {
        MacroExpander e(T(""), Settings{}, Mode::Math);
        const std::vector<Text> delims{u"]"};
        auto arg = e.consumeArg(&delims);
        check(!arg.has_value() && arg.error().rawMessage ==
                                      "Unexpected end of input in a macro argument, expected ']'",
              "consumeArg delimited eof message");
    }
    {
        // 定界参数：定界符前的最短序列（可空）
        MacroExpander e(T("_"), Settings{}, Mode::Math);
        const std::vector<Text> delims{u"_"};
        auto arg = e.consumeArg(&delims);
        check(arg.has_value() && arg->tokens.empty(), "empty shortest delimited argument");
    }
    {
        MacroExpander e(T("a_b"), Settings{}, Mode::Math);
        const std::vector<Text> delims{u"_"};
        auto arg = e.consumeArg(&delims);
        check(arg.has_value() && arg->tokens.size() == 1 && arg->tokens[0].text == u"a",
              "delimited argument is the shortest pre-delimiter run");
    }
    {
        MacroExpander e(T("{a}_z"), Settings{}, Mode::Math);
        const std::vector<Text> delims{u"_"};
        auto arg = e.consumeArg(&delims);
        check(arg.has_value() && arg->tokens.size() == 1 && arg->tokens[0].text == u"a",
              "delimited argument strips group braces");
        auto f = e.future();
        check(f.has_value() && f->text == u"z", "delimiter itself is consumed");
    }
    {
        MacroExpander e(T("{a{b}c}"), Settings{}, Mode::Math);
        auto arg = e.consumeArg();
        check(arg.has_value() && arg->tokens.size() == 5 && arg->tokens[0].text == u"c" &&
                  arg->tokens[1].text == u"}" && arg->tokens[2].text == u"b" &&
                  arg->tokens[3].text == u"{" && arg->tokens[4].text == u"a",
              "nested group argument reversed");
    }
    {
        // consumeArgs 定界串不匹配
        MacroExpander e(T("q"), Settings{}, Mode::Math);
        const std::vector<std::vector<Text>> delimiters{{u"$"}, {}};
        auto args = e.consumeArgs(1, &delimiters);
        check(!args.has_value() &&
                  args.error().rawMessage == "Use of the macro doesn't match its definition",
              "consumeArgs delimiter mismatch error");
    }
    {
        // 定界串个数与参数数不符
        MacroExpander e(T("q"), Settings{}, Mode::Math);
        const std::vector<std::vector<Text>> delimiters{{}};
        auto args = e.consumeArgs(1, &delimiters);
        check(!args.has_value() && args.error().rawMessage ==
                                       "The length of delimiters doesn't match the number "
                                       "of args!",
              "consumeArgs delimiter length error");
    }
    {
        // consumeArgs 定界成功路径；arg token 为逆序，第二个 $ 落入 arg2
        MacroExpander e(T("$a,$b,"), Settings{}, Mode::Math);
        const std::vector<std::vector<Text>> delimiters{{u"$"}, {u","}, {u","}};
        auto args = e.consumeArgs(2, &delimiters);
        check(args.has_value() && args->size() == 2 && (*args)[0].size() == 1 &&
                  (*args)[0][0].text == u"a" && (*args)[1].size() == 2 &&
                  (*args)[1][0].text == u"b" && (*args)[1][1].text == u"$",
              "consumeArgs delimited success");
    }
}

void testExpandTokens() {
    {
        MacroExpander e(T(""), Settings{}, Mode::Math);
        std::vector<Token> input;
        input.emplace_back(T("3"), std::nullopt);
        input.emplace_back(T("2"), std::nullopt);
        input.emplace_back(T("1"), std::nullopt);  // 逆序输入
        auto out = e.expandTokens(std::move(input));
        check(out.has_value() && out->size() == 3 && (*out)[0].text == u"1" &&
                  (*out)[1].text == u"2" && (*out)[2].text == u"3",
              "expandTokens returns forward order");
    }
    {
        MacroExpander e(T(""), Settings{}, Mode::Math);
        e.macros.set(u"\\m", MacroDefinition{Text{u"a"}});
        std::vector<Token> input;
        input.emplace_back(T("c"), std::nullopt);
        input.emplace_back(T("b"), std::nullopt);
        input.emplace_back(T("\\m"), std::nullopt);  // 逆序输入
        auto out = e.expandTokens(std::move(input));
        check(out.has_value() && out->size() == 3 && (*out)[0].text == u"a" &&
                  (*out)[1].text == u"b" && (*out)[2].text == u"c",
              "expandTokens expands macros in stream");
    }
}

void testDefinedAndExpandable() {
    MacroExpander e(T(""), Settings{}, Mode::Math);
    check(e.isDefined(u"+"), "symbol is defined");
    check(e.isDefined(u"\\noexpand"), "builtin macro is defined");
    check(e.isDefined(u"^"), "implicit ^ is defined");
    check(e.isDefined(u"\\nolimits"), "implicit \\nolimits is defined");
    check(e.isDefined(u"\\limits"), "implicit \\limits is defined");
    check(e.isDefined(u"_"), "implicit _ is defined");
    check(!e.isDefined(u"\\zznosuch"), "unknown name undefined");
    check(e.isExpandable(u"\\noexpand"), "function macro expandable");
    check(!e.isExpandable(u"+"), "symbol not expandable");

    MacroExpansion let;
    let.tokens = reverseLex(T("x"));
    let.numArgs = 0;
    let.unexpandable = true;
    e.macros.set(u"\\u", MacroDefinition{std::move(let)});
    check(!e.isExpandable(u"\\u"), "unexpandable expansion not expandable");
    e.feed(T("\\u"));
    auto blocked = e.expandOnce(true);
    check(blocked.has_value() && !blocked->has_value(),
          "expandOnce(true) skips unexpandable macro");
    auto expanded = e.expandOnce(false);
    check(expanded.has_value() && expanded->has_value() && *expanded == 1,
          "expandOnce(false) expands unexpandable macro");
}

void testExpanderGroups() {
    MacroExpander e(T(""), Settings{}, Mode::Math);
    e.beginGroup();
    e.macros.set(u"\\m", MacroDefinition{Text{u"1"}});
    check(e.macros.has(u"\\m"), "macro set inside expander group");
    check(e.endGroup().has_value(), "expander endGroup ok");
    check(!e.macros.has(u"\\m"), "expander endGroup removes macro");
    e.endGroups();
    auto unbalanced = e.endGroup();
    check(!unbalanced.has_value(), "expander endGroup propagates unbalanced error");
}

}  // namespace

int main() {
    testBuiltinMacros();
    testNamespace();
    testTokenStackBasics();
    testStringMacros();
    testNoexpand();
    testExpandafter();
    testArgSelectionMacros();
    testMaxExpand();
    testCharMacro();
    testDotsFamily();
    testNewcommand();
    testTagLiteral();
    testBraket();
    testTerminalMacros();
    testScanAndConsumeArg();
    testExpandTokens();
    testDefinedAndExpandable();
    testExpanderGroups();
    return report("macro");
}

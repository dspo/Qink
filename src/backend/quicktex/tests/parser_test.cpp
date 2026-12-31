// QuickTeX 解析器单元测试（Qt 无关）。只测 Parser 本体，不依赖函数 handler
// 是否注册：符号节点、ordgroup、supsub、连字、上下标扫描器、错误消息与
// 位置上下文、嵌套深度防护，以及经公开胶水入口 renderToMarkup 的金测
// 断言（只取不触达函数 handler 的输入）。期望值全部对上游 katex 0.19.1
// 实测取得。

#include "quicktex/src/Parser.h"

#include <cstddef>
#include <expected>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "quicktex/QuickTex.h"
#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/tests/TestCheck.h"

namespace {

using quicktex::AccentNode;
using quicktex::AtomNode;
using quicktex::ColorNode;
using quicktex::ColorTokenNode;
using quicktex::isNode;
using quicktex::MathOrdNode;
using quicktex::Node;
using quicktex::nodeAs;
using quicktex::NodeList;
using quicktex::NodePtr;
using quicktex::OrdgroupNode;
using quicktex::ParseError;
using quicktex::Parser;
using quicktex::parseTree;
using quicktex::Settings;
using quicktex::StylingNode;
using quicktex::SupsubNode;
using quicktex::Text;
using quicktex::TextNode;
using quicktex::TextOrdNode;
using quicktex::Token;
using quicktex::VerbNode;

// 单根断言：解析成功且树恰为一个节点；移动出该节点（调用方持有 NodePtr，
// 与 parseTree 的返回值生命周期解耦，节点指针不悬垂）。
NodePtr single(std::expected<NodeList, ParseError> result, const std::string_view what) {
    quicktex::test::check(result.has_value(), std::string(what) + ": parses");
    if (!result.has_value()) return nullptr;
    quicktex::test::check(result->size() == 1, std::string(what) + ": single root");
    if (result->size() != 1) return nullptr;
    return std::move((*result)[0]);
}

// 多根断言：解析成功且节点数恰为 n。
bool hasNodes(const std::expected<NodeList, ParseError> &result, const std::size_t n,
              const std::string_view what) {
    quicktex::test::check(result.has_value(), std::string(what) + ": parses");
    if (!result.has_value()) return false;
    quicktex::test::check(result->size() == n, std::string(what) + ": node count");
    return result->size() == n;
}

// 失败断言 + 逐字节消息对比。
void checkError(const std::expected<NodeList, ParseError> &result, const std::string &message,
                const std::string_view what) {
    quicktex::test::check(!result.has_value(), std::string(what) + ": is error");
    if (result.has_value()) return;
    quicktex::test::check(result.error().message == message,
                          std::string(what) + ": message (got: " + result.error().message + ")");
}

void checkErrorFields(const std::expected<NodeList, ParseError> &result, const int position,
                      const int length, const std::string_view what) {
    quicktex::test::check(!result.has_value(), std::string(what) + ": is error");
    if (result.has_value()) return;
    quicktex::test::check(
        result.error().position == position,
        std::string(what) + ": position (got: " + std::to_string(result.error().position) + ")");
    quicktex::test::check(
        result.error().length == length,
        std::string(what) + ": length (got: " + std::to_string(result.error().length) + ")");
}

// 直连 Parser 方法跑扫描器的 helper。
template <typename Method>
auto runScanner(const Text &input, const bool optional, Method method) {
    Parser parser(input, Settings{});
    return (parser.*method)(optional);
}

void testSymbolNodes() {
    // x → mathord，loc [0,1)。
    const NodePtr xNode = single(parseTree(Text(u"x"), Settings{}), "x");
    const Node *root = xNode.get();
    quicktex::test::check(isNode<MathOrdNode>(root), "x: mathord");
    const auto *mathord = nodeAs<MathOrdNode>(root);
    quicktex::test::check(mathord->mode == quicktex::Mode::Math, "x: math mode");
    quicktex::test::check(mathord->text == u"x", "x: text");
    quicktex::test::check(
        mathord->loc.has_value() && mathord->loc->start == 0 && mathord->loc->end == 1,
        "x: loc [0,1)");

    // a+b → [mathord, atom bin, mathord]。
    const auto sum = parseTree(Text(u"a+b"), Settings{});
    if (hasNodes(sum, 3, "a+b")) {
        const auto *plus = nodeAs<AtomNode>((*sum)[1].get());
        quicktex::test::check(plus != nullptr && plus->family == quicktex::AtomFamily::Bin,
                              "a+b: + is atom bin");
        quicktex::test::check(plus != nullptr && plus->text == u"+", "a+b: + text");
        quicktex::test::check(plus != nullptr && plus->loc.has_value() && plus->loc->start == 1 &&
                                  plus->loc->end == 2,
                              "a+b: + loc [1,2)");
    }

    // \alpha → mathord 全名。
    const NodePtr alphaNode = single(parseTree(Text(u"\\alpha"), Settings{}), "\\alpha");
    const auto *alphaOrd = nodeAs<MathOrdNode>(alphaNode.get());
    quicktex::test::check(alphaOrd != nullptr && alphaOrd->text == u"\\alpha",
                          "\\alpha: text is control word");
    quicktex::test::check(
        alphaOrd != nullptr && alphaOrd->loc.has_value() && alphaOrd->loc->end == 6,
        "\\alpha: loc end 6");

    // \cdot → atom bin。
    const NodePtr cdotNode = single(parseTree(Text(u"\\cdot"), Settings{}), "\\cdot");
    const auto *cdotAtom = nodeAs<AtomNode>(cdotNode.get());
    quicktex::test::check(cdotAtom != nullptr && cdotAtom->family == quicktex::AtomFamily::Bin,
                          "\\cdot: atom bin");

    // \vert → textord。
    const NodePtr vertNode = single(parseTree(Text(u"\\vert"), Settings{}), "\\vert");
    quicktex::test::check(isNode<TextOrdNode>(vertNode.get()), "\\vert: textord");
}

void testOrdgroups() {
    const NodePtr bracesNode = single(parseTree(Text(u"{x+y}"), Settings{}), "{x+y}");
    const auto *ordgroup = nodeAs<OrdgroupNode>(bracesNode.get());
    quicktex::test::check(ordgroup != nullptr, "{x+y}: ordgroup");
    quicktex::test::check(ordgroup != nullptr && ordgroup->body.size() == 3, "{x+y}: three body");
    quicktex::test::check(ordgroup != nullptr && !ordgroup->semisimple.has_value(),
                          "{x+y}: not semisimple");
    quicktex::test::check(ordgroup != nullptr && ordgroup->loc.has_value() &&
                              ordgroup->loc->start == 0 && ordgroup->loc->end == 5,
                          "{x+y}: loc [0,5)");

    const NodePtr semiNode = single(parseTree(Text(u"\\begingroup x\\endgroup"), Settings{}),
                                    "\\begingroup x\\endgroup");
    const auto *semi = nodeAs<OrdgroupNode>(semiNode.get());
    quicktex::test::check(semi != nullptr && semi->semisimple.has_value() && *semi->semisimple,
                          "\\begingroup: semisimple");
    quicktex::test::check(
        semi != nullptr && semi->loc.has_value() && semi->loc->start == 0 && semi->loc->end == 22,
        "\\begingroup: loc [0,22)");
    quicktex::test::check(semi != nullptr && semi->body.size() == 1 &&
                              nodeAs<MathOrdNode>(semi->body.front().get()) != nullptr,
                          "\\begingroup: body mathord x");
}

void testSupSub() {
    // x^2 → supsub，sup 为裸 textord（上游实测形态）。
    const NodePtr xsupNode = single(parseTree(Text(u"x^2"), Settings{}), "x^2");
    const auto *supsub = nodeAs<SupsubNode>(xsupNode.get());
    quicktex::test::check(supsub != nullptr, "x^2: supsub");
    quicktex::test::check(supsub != nullptr && supsub->sub == nullptr, "x^2: no sub");
    quicktex::test::check(supsub != nullptr && isNode<MathOrdNode>(supsub->base.get()) &&
                              nodeAs<MathOrdNode>(supsub->base.get())->text == u"x",
                          "x^2: base mathord x");
    quicktex::test::check(supsub != nullptr && isNode<TextOrdNode>(supsub->sup.get()),
                          "x^2: sup bare textord");
    quicktex::test::check(supsub != nullptr && supsub->sup != nullptr &&
                              nodeAs<TextOrdNode>(supsub->sup.get())->text == u"2",
                          "x^2: sup text 2");

    // x_2 → 对称。
    const NodePtr xsubNode = single(parseTree(Text(u"x_2"), Settings{}), "x_2");
    const auto *sub = nodeAs<SupsubNode>(xsubNode.get());
    quicktex::test::check(
        sub != nullptr && sub->sup == nullptr && isNode<TextOrdNode>(sub->sub.get()),
        "x_2: sub textord");

    // x^{2} → sup 是 ordgroup。
    const NodePtr bracedNode = single(parseTree(Text(u"x^{2}"), Settings{}), "x^{2}");
    const auto *braced = nodeAs<SupsubNode>(bracedNode.get());
    quicktex::test::check(braced != nullptr && isNode<OrdgroupNode>(braced->sup.get()),
                          "x^{2}: sup ordgroup");

    // x' → sup 是 ordgroup [textord \prime]（prime 节点无 loc）。
    const NodePtr primeNode = single(parseTree(Text(u"x'"), Settings{}), "x'");
    const auto *primeSupsub = nodeAs<SupsubNode>(primeNode.get());
    const auto *primeGroup =
        primeSupsub != nullptr ? nodeAs<OrdgroupNode>(primeSupsub->sup.get()) : nullptr;
    quicktex::test::check(primeGroup != nullptr, "x': sup ordgroup");
    quicktex::test::check(primeGroup != nullptr && primeGroup->body.size() == 1, "x': one prime");
    if (primeGroup != nullptr && primeGroup->body.size() == 1) {
        const auto *primeOrd = nodeAs<TextOrdNode>(primeGroup->body.front().get());
        quicktex::test::check(primeOrd != nullptr && primeOrd->text == u"\\prime",
                              "x': prime text");
        quicktex::test::check(primeOrd != nullptr && !primeOrd->loc.has_value(),
                              "x': prime no loc");
    }

    // x'' → 两个 prime。
    const NodePtr ppNode = single(parseTree(Text(u"x''"), Settings{}), "x''");
    const auto *pp = nodeAs<SupsubNode>(ppNode.get());
    const auto *ppGroup = pp != nullptr ? nodeAs<OrdgroupNode>(pp->sup.get()) : nullptr;
    quicktex::test::check(ppGroup != nullptr && ppGroup->body.size() == 2, "x'': two primes");

    // x'^2 → primes 与上标并入同一 ordgroup。
    const NodePtr psNode = single(parseTree(Text(u"x'^2"), Settings{}), "x'^2");
    const auto *ps = nodeAs<SupsubNode>(psNode.get());
    const auto *psGroup = ps != nullptr ? nodeAs<OrdgroupNode>(ps->sup.get()) : nullptr;
    quicktex::test::check(psGroup != nullptr && psGroup->body.size() == 2,
                          "x'^2: prime + sup merged");

    // Unicode 上下标：x² → sup ordgroup [textord 2]；x₂ → sub；xₐ → sub mathord a；
    // x⁺ → sup atom bin +（上游实测）。
    const NodePtr usupNode = single(parseTree(Text(u"x\x00b2"), Settings{}), "x²-unicode");
    const auto *usupSupsub = nodeAs<SupsubNode>(usupNode.get());
    const auto *usupGroup =
        usupSupsub != nullptr ? nodeAs<OrdgroupNode>(usupSupsub->sup.get()) : nullptr;
    quicktex::test::check(usupGroup != nullptr && usupGroup->body.size() == 1 &&
                              nodeAs<TextOrdNode>(usupGroup->body.front().get()) != nullptr,
                          "x²: sup ordgroup [textord 2]");

    const NodePtr usubNode = single(parseTree(Text(u"x\x2082"), Settings{}), "x₂-unicode");
    const auto *usubSupsub = nodeAs<SupsubNode>(usubNode.get());
    quicktex::test::check(usubSupsub != nullptr && usubSupsub->sup == nullptr, "x₂: sub only");
    const auto *usubGroup =
        usubSupsub != nullptr ? nodeAs<OrdgroupNode>(usubSupsub->sub.get()) : nullptr;
    quicktex::test::check(usubGroup != nullptr && usubGroup->body.size() == 1 &&
                              nodeAs<TextOrdNode>(usubGroup->body.front().get()) != nullptr,
                          "x₂: sub ordgroup [textord 2]");

    const NodePtr usubANode = single(parseTree(Text(u"x\x2090"), Settings{}), "xₐ-unicode");
    const auto *usubASupsub = nodeAs<SupsubNode>(usubANode.get());
    const auto *usubAGroup =
        usubASupsub != nullptr ? nodeAs<OrdgroupNode>(usubASupsub->sub.get()) : nullptr;
    quicktex::test::check(usubAGroup != nullptr && usubAGroup->body.size() == 1 &&
                              isNode<MathOrdNode>(usubAGroup->body.front().get()),
                          "xₐ: sub ordgroup [mathord a]");

    const NodePtr usupPlusNode = single(parseTree(Text(u"x\u207a"), Settings{}), "x⁺-unicode");
    const auto *usupPlusSupsub = nodeAs<SupsubNode>(usupPlusNode.get());
    const auto *usupPlusGroup =
        usupPlusSupsub != nullptr ? nodeAs<OrdgroupNode>(usupPlusSupsub->sup.get()) : nullptr;
    quicktex::test::check(usupPlusGroup != nullptr && usupPlusGroup->body.size() == 1,
                          "x⁺: sup ordgroup one node");
    if (usupPlusGroup != nullptr && usupPlusGroup->body.size() == 1) {
        const auto *atom = nodeAs<AtomNode>(usupPlusGroup->body.front().get());
        quicktex::test::check(atom != nullptr && atom->family == quicktex::AtomFamily::Bin,
                              "x⁺: sup ordgroup [atom bin +]");
    }

    // 上下标并存：x^2_3 → supsub 双侧。
    const NodePtr bothNode = single(parseTree(Text(u"x^2_3"), Settings{}), "x^2_3");
    const auto *both = nodeAs<SupsubNode>(bothNode.get());
    quicktex::test::check(both != nullptr && both->sup != nullptr && both->sub != nullptr,
                          "x^2_3: both sides");
}

void testSupSubErrors() {
    checkError(parseTree(Text(u"x^2^3"), Settings{}),
               "KaTeX parse error: Double superscript at position 4: x^2^\u03323", "x^2^3");
    checkErrorFields(parseTree(Text(u"x^2^3"), Settings{}), 3, 1, "x^2^3: fields");
    checkError(parseTree(Text(u"x_1_2"), Settings{}),
               "KaTeX parse error: Double subscript at position 4: x_1_\u03322", "x_1_2");
    checkErrorFields(parseTree(Text(u"x_1_2"), Settings{}), 3, 1, "x_1_2: fields");

    // 限位控制符必须跟数学算子（当前无 op 函数注册，base 非算子）。
    checkError(parseTree(Text(u"x\\limits"), Settings{}),
               "KaTeX parse error: Limit controls must follow a math operator at position 2: "
               "x\\\u0332l\u0332i\u0332m\u0332i\u0332t\u0332s\u0332",
               "x\\limits");
    checkError(parseTree(Text(u"\\nolimits"), Settings{}),
               "KaTeX parse error: Limit controls must follow a math operator at position 1: "
               "\\\u0332n\u0332o\u0332l\u0332i\u0332m\u0332i\u0332t\u0332s\u0332",
               "\\nolimits");

    // 空 '^' / '_'（golden 7972 / 6591 逐字）。
    checkError(parseTree(Text(u"^"), Settings{}),
               "KaTeX parse error: Expected group after '^' at position 1: ^\u0332", "^");
    checkError(parseTree(Text(u"_"), Settings{}),
               "KaTeX parse error: Expected group after '_' at position 1: _\u0332", "_");
    checkError(parseTree(Text(u"x^"), Settings{}),
               "KaTeX parse error: Expected group after '^' at position 2: x^\u0332", "x^");
}

void testVerb() {
    const NodePtr verbNode = single(parseTree(Text(u"\\verb|x|"), Settings{}), "\\verb|x|");
    const auto *verb = nodeAs<VerbNode>(verbNode.get());
    quicktex::test::check(verb != nullptr, "\\verb|x|: verb node");
    quicktex::test::check(verb != nullptr && verb->mode == quicktex::Mode::Textual,
                          "\\verb|x|: text mode");
    quicktex::test::check(verb != nullptr && verb->body == u"x", "\\verb|x|: body x");
    quicktex::test::check(verb != nullptr && !verb->star, "\\verb|x|: no star");
    quicktex::test::check(verb != nullptr && !verb->loc.has_value(), "\\verb|x|: no loc");

    const NodePtr starredNode = single(parseTree(Text(u"\\verb*|x|"), Settings{}), "\\verb*|x|");
    const auto *starred = nodeAs<VerbNode>(starredNode.get());
    quicktex::test::check(starred != nullptr && starred->star, "\\verb*|x|: star");
    quicktex::test::check(starred != nullptr && starred->body == u"x", "\\verb*|x|: body");

    const NodePtr escapedNode = single(parseTree(Text(u"\\verb|\\x|"), Settings{}), "\\verb|\\x|");
    const auto *escaped = nodeAs<VerbNode>(escapedNode.get());
    quicktex::test::check(escaped != nullptr && escaped->body == u"\\x",
                          "\\verb|\\x|: body keeps backslash");
}

void testAccents() {
    // 组合记号：a + U+0301 → accent \acute 包 mathord a。
    const NodePtr combiningNode = single(parseTree(Text(u"a\u0301"), Settings{}), "a+U+0301");
    const auto *accent = nodeAs<AccentNode>(combiningNode.get());
    quicktex::test::check(accent != nullptr, "a+U+0301: accent node");
    quicktex::test::check(accent != nullptr && accent->label == u"\\acute",
                          "a+U+0301: label \\acute");
    quicktex::test::check(
        accent != nullptr && accent->isStretchy.has_value() && !*accent->isStretchy,
        "a+U+0301: not stretchy");
    quicktex::test::check(accent != nullptr && accent->isShifty.has_value() && *accent->isShifty,
                          "a+U+0301: shifty");
    quicktex::test::check(accent != nullptr && isNode<MathOrdNode>(accent->base.get()) &&
                              nodeAs<MathOrdNode>(accent->base.get())->text == u"a",
                          "a+U+0301: base mathord a");

    // 预组合 á（U+00E1）经 unicodeSymbols 分解 → 同一树形。
    const NodePtr precomposedNode = single(parseTree(Text(u"\u00e1"), Settings{}), "U+00E1");
    const auto *preAccent = nodeAs<AccentNode>(precomposedNode.get());
    quicktex::test::check(preAccent != nullptr && preAccent->label == u"\\acute",
                          "U+00E1: accent \\acute");
    quicktex::test::check(preAccent != nullptr && isNode<MathOrdNode>(preAccent->base.get()) &&
                              nodeAs<MathOrdNode>(preAccent->base.get())->text == u"a",
                          "U+00E1: base mathord a");

    // 连续两个组合记号嵌套两层 accent。
    const NodePtr doubleMarkNode =
        single(parseTree(Text(u"a\u0301\u0308"), Settings{}), "a+0301+0308");
    const auto *outer = nodeAs<AccentNode>(doubleMarkNode.get());
    quicktex::test::check(outer != nullptr && outer->label == u"\\ddot",
                          "double marks: outer \\ddot");
    const auto *inner = outer != nullptr ? nodeAs<AccentNode>(outer->base.get()) : nullptr;
    quicktex::test::check(inner != nullptr && inner->label == u"\\acute",
                          "double marks: inner \\acute");
}

void testLigatures() {
    // 文本模式连字（parser 直切 text 模式驱动 formLigatures）。
    auto parseTextMode = [](const Text &tex) {
        Parser parser(tex, Settings{});
        parser.switchMode(quicktex::Mode::Textual);
        return parser.parse();
    };

    const NodePtr dashNode = single(parseTextMode(Text(u"--")), "--");
    const auto *dash = nodeAs<TextOrdNode>(dashNode.get());
    quicktex::test::check(dash != nullptr && dash->text == u"--", "--: merged textord");
    quicktex::test::check(dash != nullptr && dash->mode == quicktex::Mode::Textual,
                          "--: text mode");
    quicktex::test::check(
        dash != nullptr && dash->loc.has_value() && dash->loc->start == 0 && dash->loc->end == 2,
        "--: loc [0,2)");

    const auto triple = parseTextMode(Text(u"a---b"));
    if (hasNodes(triple, 3, "a---b")) {
        const auto *emDash = nodeAs<TextOrdNode>((*triple)[1].get());
        quicktex::test::check(emDash != nullptr && emDash->text == u"---", "a---b: --- merged");
    }

    const NodePtr tickNode = single(parseTextMode(Text(u"``")), "``");
    const auto *tick = nodeAs<TextOrdNode>(tickNode.get());
    quicktex::test::check(tick != nullptr && tick->text == u"``", "``: merged");

    const NodePtr quoteNode = single(parseTextMode(Text(u"''")), "''");
    const auto *quote = nodeAs<TextOrdNode>(quoteNode.get());
    quicktex::test::check(quote != nullptr && quote->text == u"''", "'': merged");
}

void testUnsupportedCmd() {
    Settings noThrow;
    noThrow.throwOnError = false;
    const NodePtr colorNode = single(parseTree(Text(u"\\foo"), noThrow), "\\foo no-throw");
    const auto *color = nodeAs<ColorNode>(colorNode.get());
    quicktex::test::check(color != nullptr, "\\foo no-throw: color node");
    quicktex::test::check(color != nullptr && color->mode == quicktex::Mode::Math,
                          "\\foo no-throw: math mode");
    quicktex::test::check(color != nullptr && color->color == u"#cc0000",
                          "\\foo no-throw: default errorColor");
    const auto *text = color != nullptr && color->body.size() == 1
                           ? nodeAs<TextNode>(color->body.front().get())
                           : nullptr;
    quicktex::test::check(text != nullptr, "\\foo no-throw: text node");
    quicktex::test::check(text != nullptr && text->body.size() == 4,
                          "\\foo no-throw: four textords");
    if (text != nullptr && text->body.size() == 4) {
        const char16_t expected[] = {u'\\', u'f', u'o', u'o'};
        bool allMatch = true;
        for (std::size_t i = 0; i < 4; ++i) {
            const auto *unit = nodeAs<TextOrdNode>(text->body[i].get());
            allMatch = allMatch && unit != nullptr && unit->mode == quicktex::Mode::Textual &&
                       unit->text == Text(1, expected[i]);
        }
        quicktex::test::check(allMatch, "\\foo no-throw: per-unit textords in text mode");
    }
}

void testSubparse() {
    Parser parser(Text(u"x"), Settings{});
    // 逆序 token 序列（subparse 约定）：栈顶先弹 a，再 +、b。
    const auto parse = parser.subparse(std::vector<Token>{Token(Text(u"b"), std::nullopt),
                                                          Token(Text(u"+"), std::nullopt),
                                                          Token(Text(u"a"), std::nullopt)});
    quicktex::test::check(parse.has_value() && parse->size() == 3, "subparse: three nodes");
    if (parse.has_value() && parse->size() == 3) {
        quicktex::test::check(nodeAs<MathOrdNode>((*parse)[0].get()) != nullptr &&
                                  nodeAs<MathOrdNode>((*parse)[0].get())->text == u"a",
                              "subparse: first mathord a");
        quicktex::test::check(nodeAs<MathOrdNode>((*parse)[2].get()) != nullptr &&
                                  nodeAs<MathOrdNode>((*parse)[2].get())->text == u"b",
                              "subparse: last mathord b");
    }
    // lookahead 已恢复，主输入仍可正常解析。
    const auto main = parser.parse();
    quicktex::test::check(main.has_value() && main->size() == 1, "subparse: main job intact");
}

void testScanners() {
    // ---- parseSizeGroup ----
    const auto sizePlain = runScanner(Text(u"1em"), false, &Parser::parseSizeGroup);
    quicktex::test::check(sizePlain.has_value() && *sizePlain != nullptr, "size 1em: parsed");
    if (sizePlain.has_value() && *sizePlain != nullptr) {
        const auto *size = nodeAs<quicktex::SizeNode>(sizePlain->get());
        quicktex::test::check(size != nullptr && size->value.number == 1.0 &&
                                  size->value.unit == u"em" && !size->isBlank,
                              "size 1em: number/unit");
    }
    {
        Parser parser(Text(u"  1.5em"), Settings{});
        const auto r = parser.parseSizeGroup(false);
        const auto *size =
            r.has_value() && *r != nullptr ? nodeAs<quicktex::SizeNode>(r->get()) : nullptr;
        quicktex::test::check(size != nullptr && size->value.number == 1.5, "size ' 1.5em': 1.5");
    }
    {
        Parser parser(Text(u".5mu"), Settings{});
        const auto r = parser.parseSizeGroup(false);
        const auto *size =
            r.has_value() && *r != nullptr ? nodeAs<quicktex::SizeNode>(r->get()) : nullptr;
        quicktex::test::check(
            size != nullptr && size->value.number == 0.5 && size->value.unit == u"mu",
            "size .5mu: 0.5 mu");
    }
    {
        Parser parser(Text(u"-1.5ex"), Settings{});
        const auto r = parser.parseSizeGroup(false);
        const auto *size =
            r.has_value() && *r != nullptr ? nodeAs<quicktex::SizeNode>(r->get()) : nullptr;
        quicktex::test::check(size != nullptr && size->value.number == -1.5, "size -1.5ex: -1.5");
    }
    {
        Parser parser(Text(u"+.5em"), Settings{});
        const auto r = parser.parseSizeGroup(false);
        const auto *size =
            r.has_value() && *r != nullptr ? nodeAs<quicktex::SizeNode>(r->get()) : nullptr;
        quicktex::test::check(size != nullptr && size->value.number == 0.5, "size +.5em: 0.5");
    }
    {  // 0.16 之类的两位小数逐字节等于 JS Number。
        Parser parser(Text(u"0.16em"), Settings{});
        const auto r = parser.parseSizeGroup(false);
        const auto *size =
            r.has_value() && *r != nullptr ? nodeAs<quicktex::SizeNode>(r->get()) : nullptr;
        quicktex::test::check(size != nullptr && size->value.number == 0.16, "size 0.16em: 0.16");
    }
    {  // 花括号路径 + 空串补 0pt（isBlank）。
        Parser parser(Text(u"{}"), Settings{});
        const auto r = parser.parseSizeGroup(false);
        const auto *size =
            r.has_value() && *r != nullptr ? nodeAs<quicktex::SizeNode>(r->get()) : nullptr;
        quicktex::test::check(size != nullptr && size->isBlank && size->value.unit == u"pt" &&
                                  size->value.number == 0.0,
                              "size {}: blank 0pt");
    }
    {  // 可选参数缺 "[" → null。
        Parser parser(Text(u"5em"), Settings{});
        const auto r = parser.parseSizeGroup(true);
        quicktex::test::check(r.has_value() && *r == nullptr, "size optional without [: null");
    }
    {  // 可选参数带 "["。
        Parser parser(Text(u"[1em]"), Settings{});
        const auto r = parser.parseSizeGroup(true);
        const auto *size =
            r.has_value() && *r != nullptr ? nodeAs<quicktex::SizeNode>(r->get()) : nullptr;
        quicktex::test::check(size != nullptr && size->value.number == 1.0, "size [1em]: parsed");
    }

    // 尺寸错误消息（上游实测逐字）。
    const auto checkSizeError = [](const Text &input, const std::string &message,
                                   const std::string_view what) {
        Parser parser(input, Settings{});
        const auto r = parser.parseSizeGroup(false);
        quicktex::test::check(!r.has_value(), std::string(what) + ": is error");
        if (r.has_value()) return;
        quicktex::test::check(r.error().message == message,
                              std::string(what) + ": message (got: " + r.error().message + ")");
    };
    checkSizeError(Text(u"1e"),
                   "KaTeX parse error: Invalid size: '1e' at position 1: 1\u0332e\u0332",
                   "size 1e");
    checkSizeError(Text(u"1.5"),
                   "KaTeX parse error: Invalid size: '1.5' at position 1: 1\u0332.\u03325\u0332",
                   "size 1.5");
    checkSizeError(Text(u"1..em"),
                   "KaTeX parse error: Invalid size: '1.' at position 1: 1\u0332.\u0332.em",
                   "size 1..em");
    checkSizeError(Text(u"5"), "KaTeX parse error: Invalid size: '5' at position 1: 5\u0332",
                   "size 5");
    checkSizeError(Text(u"1m"),
                   "KaTeX parse error: Invalid size: '1m' at position 1: 1\u0332m\u0332",
                   "size 1m");
    checkSizeError(Text(u"5zz"),
                   "KaTeX parse error: Invalid unit: 'zz' at position 1: 5\u0332z\u0332z\u0332",
                   "size 5zz unit");

    // ---- parseColorGroup ----
    const auto checkColor = [](const Text &input, const Text &expected,
                               const std::string_view what) {
        Parser parser(input, Settings{});
        const auto r = parser.parseColorGroup(false);
        quicktex::test::check(r.has_value() && *r != nullptr, std::string(what) + ": parsed");
        if (!r.has_value() || *r == nullptr) return;
        const auto *color = nodeAs<ColorTokenNode>(r->get());
        quicktex::test::check(color != nullptr && color->color == expected,
                              std::string(what) + ": color value");
    };
    checkColor(Text(u"{abcdef}"), Text(u"#abcdef"), "color abcdef: # added");
    checkColor(Text(u"{ABCDEF}"), Text(u"#ABCDEF"), "color ABCDEF: uppercase kept");
    checkColor(Text(u"{123456}"), Text(u"#123456"), "color 123456: # added");
    checkColor(Text(u"{abc}"), Text(u"abc"), "color abc: named color");
    checkColor(Text(u"{abcd}"), Text(u"abcd"), "color abcd: named color");
    checkColor(Text(u"{abcde}"), Text(u"abcde"), "color abcde: named color");
    checkColor(Text(u"{#abc}"), Text(u"#abc"), "color #abc: kept");
    checkColor(Text(u"{#abcd}"), Text(u"#abcd"), "color #abcd: kept");
    checkColor(Text(u"{black}"), Text(u"black"), "color black: named color");
    {
        Parser parser(Text(u"{#12g}"), Settings{});
        const auto r = parser.parseColorGroup(false);
        quicktex::test::check(
            !r.has_value() && r.error().message ==
                                  "KaTeX parse error: Invalid color: '#12g' at position 1: "
                                  "{\u0332#\u03321\u03322\u0332g\u0332}\u0332",
            "color #12g: invalid");
    }
    {
        Parser parser(Text(u"{}"), Settings{});
        const auto r = parser.parseColorGroup(false);
        quicktex::test::check(!r.has_value() && r.error().message ==
                                                    "KaTeX parse error: Invalid color: '' at "
                                                    "position 1: {\u0332}\u0332",
                              "color {}: invalid");
    }

    // ---- parseUrlGroup ----
    {
        Parser parser(Text(u"{http://a.com\\#x}"), Settings{});
        const auto r = parser.parseUrlGroup(false);
        quicktex::test::check(r.has_value() && *r != nullptr, "url: parsed");
        if (r.has_value() && *r != nullptr) {
            const auto *url = nodeAs<quicktex::UrlNode>(r->get());
            quicktex::test::check(url != nullptr && url->url == Text(u"http://a.com#x"),
                                  "url: unescaped #");
            quicktex::test::check(url != nullptr && url->mode == quicktex::Mode::Math,
                                  "url: math mode");
        }
    }
    {
        Parser parser(Text(u"{~x}"), Settings{});
        const auto r = parser.parseUrlGroup(false);
        quicktex::test::check(r.has_value() && *r != nullptr, "url ~: parsed");
        if (r.has_value() && *r != nullptr) {
            const auto *url = nodeAs<quicktex::UrlNode>(r->get());
            quicktex::test::check(url != nullptr && url->url == u"~x", "url ~: kept literal");
        }
    }
    {
        Parser parser(Text(u"5"), Settings{});
        const auto r = parser.parseUrlGroup(true);
        quicktex::test::check(r.has_value() && *r == nullptr, "url optional without [: null");
    }
}

void testParseGroupOfType() {
    {  // raw 可选参数 "[x]" → RawNode。
        Parser parser(Text(u"[x]"), Settings{});
        const auto r =
            parser.parseGroupOfType(Text(u"argument to 't'"), quicktex::ArgType::Raw, true);
        const auto *raw =
            r.has_value() && *r != nullptr ? nodeAs<quicktex::RawNode>(r->get()) : nullptr;
        quicktex::test::check(
            raw != nullptr && raw->mode == quicktex::Mode::Textual && raw->string == u"x",
            "raw [x]: RawNode text mode");
    }
    {  // primitive 不可选。
        Parser parser(Text(u"x"), Settings{});
        const auto r =
            parser.parseGroupOfType(Text(u"argument to 't'"), quicktex::ArgType::Primitive, true);
        quicktex::test::check(!r.has_value() && r.error().message ==
                                                    "KaTeX parse error: A primitive argument "
                                                    "cannot be optional",
                              "primitive optional: error");
    }
    {  // hbox → styling 包 ordgroup。
        Parser parser(Text(u"{x}"), Settings{});
        const auto r =
            parser.parseGroupOfType(Text(u"argument to 't'"), quicktex::ArgType::Hbox, false);
        const auto *styling =
            r.has_value() && *r != nullptr ? nodeAs<StylingNode>(r->get()) : nullptr;
        quicktex::test::check(styling != nullptr && styling->style == quicktex::StyleStr::Textual,
                              "hbox: styling text");
        quicktex::test::check(
            styling != nullptr && styling->resetFont.has_value() && *styling->resetFont,
            "hbox: resetFont");
        quicktex::test::check(styling != nullptr && styling->body.size() == 1 &&
                                  isNode<OrdgroupNode>(styling->body.front().get()),
                              "hbox: body ordgroup");
    }
}

void testParserPrimitives() {
    // fetch 缓存与 consume 推进。
    Parser parser(Text(u"xy"), Settings{});
    const auto first = parser.fetch();
    const auto cached = parser.fetch();
    quicktex::test::check(
        first.has_value() && cached.has_value() && first->text == u"x" && cached->text == u"x",
        "fetch: cached lookahead");
    parser.consume();
    const auto second = parser.fetch();
    quicktex::test::check(second.has_value() && second->text == u"y", "consume: advances");

    // expect 失败消息。
    Parser closer(Text(u"}"), Settings{});
    const auto expect = closer.expect(u"EOF");
    quicktex::test::check(
        !expect.has_value() && expect.error().message ==
                                   "KaTeX parse error: Expected 'EOF', got '}' at position 1: "
                                   "}\u0332",
        "expect mismatch: message");

    // 未注册函数的 handler 调用 → No function handler。
    Parser handlerless(Text(u""), Settings{});
    const auto call = handlerless.callFunction(Text(u"\\nonexistent"), {}, {});
    quicktex::test::check(
        !call.has_value() &&
            call.error().message == "KaTeX parse error: No function handler for \\nonexistent",
        "callFunction: no handler message");
    quicktex::test::check(
        !call.has_value() && call.error().position == -1 && call.error().length == -1,
        "callFunction: no position");
}

void testNestingDepth() {
    // 金测 robustness 用例：1000 层未闭合 "{" 仍是上游的 EOF 错误（限值之下）。
    Text unclosed1000;
    for (int i = 0; i < 1000; ++i) unclosed1000 += u"{";
    std::string expected = "KaTeX parse error: Expected '}', got 'EOF' at end of input: \u2026";
    expected.append(15, '{');
    checkError(parseTree(unclosed1000, Settings{}), expected, "1000 unclosed braces");

    // 1000/1023 层闭合花括号正常解析；树深恰为层数 + 1（1024 层会让最内层
    // 原子的 parseFunction 受护帧达到限值，故此处验证到 1023——限值按受护
    // 帧总数计，见 README「语言与规约」）。
    const auto ordgroupDepth = [](const auto &self, const Node *node) -> int {
        const auto *ordgroup = nodeAs<OrdgroupNode>(node);
        if (ordgroup == nullptr || ordgroup->body.empty()) return 1;
        return 1 + self(self, ordgroup->body.front().get());
    };
    for (const int depth : {1000, 1023}) {
        Text input;
        for (int i = 0; i < depth; ++i) input += u"{";
        input += u"x";
        for (int i = 0; i < depth; ++i) input += u"}";
        const auto tree = parseTree(input, Settings{});
        quicktex::test::check(tree.has_value(), "closed braces depth 1000/1023: parses");
        if (tree.has_value()) {
            quicktex::test::check(ordgroupDepth(ordgroupDepth, tree->front().get()) == depth + 1,
                                  "closed braces: full nesting depth in tree");
        }
    }

    // 1025 层触发硬上限（上游靠 RangeError，这里显式 ParseError）。
    Text unclosed1025;
    for (int i = 0; i < 1025; ++i) unclosed1025 += u"{";
    const auto guarded = parseTree(unclosed1025, Settings{});
    checkError(guarded, "KaTeX parse error: Too many nesting levels", "1025 unclosed braces");
    if (!guarded.has_value()) {
        quicktex::test::check(guarded.error().rawMessage == "Too many nesting levels",
                              "nesting guard: rawMessage");
        quicktex::test::check(guarded.error().position == -1 && guarded.error().length == -1,
                              "nesting guard: no position");
    }

    // ^ 与花括号混合链每层经过两个受护帧（parseAtomScript + parseGroup 花
    // 括号分支），约 512 层起触及限值——上游 JS 在此深度仍可解析，属深度
    // 硬上限的有意截断（README「语言与规约」；金测最深 ^{ 链仅 12 层）。
    Text deepSuperscripts = u"x";
    for (int i = 0; i < 600; ++i) deepSuperscripts += u"^{x";
    checkError(parseTree(deepSuperscripts, Settings{}),
               "KaTeX parse error: Too many nesting levels", "600-deep ^{ chain");

    // 连续 Unicode 下标合并进一次 subparse（上游实测：x₂ₐ → 一个 ordgroup
    // [textord 2, mathord a]；迭代而非递归）。
    const auto twoSubs = parseTree(Text(u"x\x2082\u2090"), Settings{});
    quicktex::test::check(twoSubs.has_value(), "x₂ₐ: parses");
    if (twoSubs.has_value()) {
        const auto *supsub = nodeAs<SupsubNode>(twoSubs->front().get());
        const auto *sub = supsub != nullptr ? nodeAs<OrdgroupNode>(supsub->sub.get()) : nullptr;
        quicktex::test::check(sub != nullptr && sub->body.size() == 2 &&
                                  isNode<TextOrdNode>(sub->body.front().get()) &&
                                  isNode<MathOrdNode>(sub->body.back().get()),
                              "x₂ₐ: merged sub ordgroup [2, a]");
    }
}

void testParseErrorContext() {
    // 位置上下文（含 U+0332 逐码元下划线）与 position/length 字段。
    checkError(parseTree(Text(u"\\alpha}"), Settings{}),
               "KaTeX parse error: Expected 'EOF', got '}' at position 7: \\alpha}\u0332",
               "\\alpha}");
    checkErrorFields(parseTree(Text(u"\\alpha}"), Settings{}), 6, 1, "\\alpha}: fields");

    checkError(parseTree(Text(u"\\foo"), Settings{}),
               "KaTeX parse error: Undefined control sequence: \\foo at position 1: "
               "\\\u0332f\u0332o\u0332o\u0332",
               "\\foo");
    checkErrorFields(parseTree(Text(u"\\foo"), Settings{}), 0, 4, "\\foo: fields");

    checkError(parseTree(Text(u"{"), Settings{}),
               "KaTeX parse error: Expected '}', got 'EOF' at end of input: {", "{");
    checkError(parseTree(Text(u"}"), Settings{}),
               "KaTeX parse error: Expected 'EOF', got '}' at position 1: }\u0332", "}");
    checkError(parseTree(Text(u"\\begingroup x"), Settings{}),
               "KaTeX parse error: Expected '\\endgroup', got 'EOF' at end of input: "
               "\\begingroup x",
               "\\begingroup x");
}

void testGlueGolden() {
    // 金测错误用例：renderToMarkup 的错误与上游逐字一致（错误路径不触达
    // buildMathML，但断言走公开胶水入口）。
    const quicktex::Options options;
    const auto checkGlueError = [&options](const std::string_view tex, const std::string &message,
                                           const std::string_view what) {
        const auto markup = quicktex::renderToMarkup(tex, options);
        quicktex::test::check(!markup.has_value(), std::string(what) + ": is error");
        if (markup.has_value()) return;
        quicktex::test::check(
            markup.error().message == message,
            std::string(what) + ": message (got: " + markup.error().message + ")");
    };
    checkGlueError("\\foo",
                   "KaTeX parse error: Undefined control sequence: \\foo at position 1: "
                   "\\\u0332f\u0332o\u0332o\u0332",
                   "glue \\foo");
    checkGlueError("^", "KaTeX parse error: Expected group after '^' at position 1: ^\u0332",
                   "glue ^");
    checkGlueError("_", "KaTeX parse error: Expected group after '_' at position 1: _\u0332",
                   "glue _");
    checkGlueError("{", "KaTeX parse error: Expected '}', got 'EOF' at end of input: {", "glue {");
    checkGlueError("}", "KaTeX parse error: Expected 'EOF', got '}' at position 1: }\u0332",
                   "glue }");
    checkGlueError("x^", "KaTeX parse error: Expected group after '^' at position 2: x^\u0332",
                   "glue x^");
    checkGlueError("\\alpha}",
                   "KaTeX parse error: Expected 'EOF', got '}' at position 7: \\alpha}\u0332",
                   "glue \\alpha}");
    {
        const auto markup = quicktex::renderToMarkup("\\alpha}", options);
        if (!markup.has_value()) {
            quicktex::test::check(markup.error().position == 6 && markup.error().length == 1,
                                  "glue \\alpha}: error fields");
            quicktex::test::check(markup.error().rawMessage == "Expected 'EOF', got '}'",
                                  "glue \\alpha}: rawMessage");
        }
    }

    // 金测成功用例：符号级输入 markup 逐字节一致（golden.jsonl 同 tex 行）。
    const auto checkGlueMarkup = [&options](const std::string_view tex, const std::string &expected,
                                            const std::string_view what) {
        const auto markup = quicktex::renderToMarkup(tex, options);
        quicktex::test::check(markup.has_value(), std::string(what) + ": ok");
        if (markup.has_value()) {
            quicktex::test::check(*markup == expected, std::string(what) + ": markup bytes");
        }
    };
    checkGlueMarkup(
        "x",
        "<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
        "<semantics><mrow><mi>x</mi></mrow>"
        "<annotation encoding=\"application/x-tex\">x</annotation></semantics></math></span>",
        "glue x");
    checkGlueMarkup(
        "a+b",
        "<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
        "<semantics><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow>"
        "<annotation encoding=\"application/x-tex\">a+b</annotation></semantics></math></span>",
        "glue a+b");
    checkGlueMarkup(
        "\\alpha",
        "<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
        "<semantics><mrow><mi>\u03b1</mi></mrow>"
        "<annotation encoding=\"application/x-tex\">\\alpha</annotation></semantics></math></span>",
        "glue \\alpha");

    // displayMode → display="block" 属性（golden sweep-symbol-text 行）。
    quicktex::Options display;
    display.displayMode = true;
    const auto displayMarkup = quicktex::renderToMarkup("x", display);
    quicktex::test::check(
        displayMarkup.has_value() && displayMarkup->contains(" display=\"block\""),
        "glue displayMode: display block");

    // renderToTree：公开结构树根为 math 元素。
    const auto tree = quicktex::renderToTree("x", options);
    quicktex::test::check(tree.has_value() && tree->tag == "math", "renderToTree: math root");
}

}  // namespace

int main() {
    testSymbolNodes();
    testOrdgroups();
    testSupSub();
    testSupSubErrors();
    testVerb();
    testAccents();
    testLigatures();
    testUnsupportedCmd();
    testSubparse();
    testScanners();
    testParseGroupOfType();
    testParserPrimitives();
    testNestingDepth();
    testParseErrorContext();
    testGlueGolden();
    return quicktex::test::report("quicktex_parser");
}

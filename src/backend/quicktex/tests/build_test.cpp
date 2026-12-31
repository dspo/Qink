// MathML 构建单元测试：手搭解析树（与上游 Parser 对这些简单输入的产物
// 一致），经 builtinRegistry() 构建 MathML 并包上游外层
// <span class="katex">（isMathMLOnly=true），与 KaTeX 0.19.1 的输出逐字节
// 比对。期望串全部与 tests/fixtures/quicktex/golden.jsonl 对应 tex 的行
// （ok 行的 mathml 字段）逐字节核对；fixture 未收录的输入（空表达式、
// {,}、1.、.1、\nobreak、12）则与 pi-app/node_modules/katex@0.19.1 的
// renderToString(output:"mathml") 逐字节核对。
//
// 树里只用 symbolsOrd / symbolsOp / symbolsSpacing / ordgroup 登记的节点
// 类型（mathord / textord / atom / spacing / ordgroup）。

#include <cmath>
#include <expected>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

#include "quicktex/QuickTex.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/functions/Registers.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"
#include "quicktex/tests/TestCheck.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// ---- 手搭节点（字段形态与上游 Parser 的产物一致） ----

NodePtr mathOrd(const TextView text) {
    auto node = std::make_unique<MathOrdNode>();
    node->kind = MathOrdNode::kKind;
    node->mode = Mode::Math;
    node->text = Text(text);
    return node;
}

NodePtr textOrd(const TextView text, const Mode mode = Mode::Math) {
    auto node = std::make_unique<TextOrdNode>();
    node->kind = TextOrdNode::kKind;
    node->mode = mode;
    node->text = Text(text);
    return node;
}

NodePtr atom(const TextView text, const AtomFamily family) {
    auto node = std::make_unique<AtomNode>();
    node->kind = AtomNode::kKind;
    node->mode = Mode::Math;
    node->text = Text(text);
    node->family = family;
    return node;
}

NodePtr spacing(const TextView text) {
    auto node = std::make_unique<SpacingNode>();
    node->kind = SpacingNode::kKind;
    node->mode = Mode::Math;
    node->text = Text(text);
    return node;
}

NodePtr ordgroup(NodeList body) {
    auto node = std::make_unique<OrdgroupNode>();
    node->kind = OrdgroupNode::kKind;
    node->mode = Mode::Math;
    node->body = std::move(body);
    return node;
}

NodeList listOf() { return NodeList(); }

NodeList listOf(NodePtr single) {
    NodeList out;
    out.push_back(std::move(single));
    return out;
}

NodeList listOf(NodePtr first, NodePtr second) {
    NodeList out;
    out.push_back(std::move(first));
    out.push_back(std::move(second));
    return out;
}

NodeList listOf(NodePtr first, NodePtr second, NodePtr third) {
    NodeList out;
    out.push_back(std::move(first));
    out.push_back(std::move(second));
    out.push_back(std::move(third));
    return out;
}

// 构建 <math> 并包上游外层 span；isMathMLOnly=true 时上游 class 为 "katex"。
// 构建失败返回含前缀的错误标记（期望串对比随即失败，错误细节由错误专项
// 测试覆盖）。
Text renderMarkup(const NodeList &tree, const TextView expression, const bool displayMode) {
    const TexOptions options = TexOptions::fromSettings(displayMode, INFINITY, 0.05);
    const std::expected<mml::MathNode, ParseError> math =
        mml::buildMathML(builtinRegistry(), tree, expression, options, displayMode, true);
    if (!math.has_value()) {
        return Text(u"<build error>");
    }
    return Text(u"<span class=\"katex\">") + math->toMarkup() + Text(u"</span>");
}

void checkGolden(const NodeList &tree, const TextView expression, const bool displayMode,
                 const Text &golden, const std::string_view what) {
    test::check(renderMarkup(tree, expression, displayMode) == golden, what);
}

void runGoldenTests() {
    // ---- 单一符号：mathord（golden.jsonl: "x" inline / display） ----
    checkGolden(listOf(mathOrd(u"x")), u"x", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mi>x</mi></mrow>"
                u"<annotation encoding=\"application/x-tex\">x</annotation></semantics></math>"
                u"</span>",
                "mathord x inline");
    checkGolden(listOf(mathOrd(u"x")), u"x", true,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\" "
                u"display=\"block\"><semantics><mrow><mi>x</mi></mrow>"
                u"<annotation encoding=\"application/x-tex\">x</annotation></semantics></math>"
                u"</span>",
                "mathord x display");

    // ---- atom bin（golden.jsonl: "+"）----
    checkGolden(listOf(atom(u"+", AtomFamily::Bin)), u"+", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mo>+</mo></mrow>"
                u"<annotation encoding=\"application/x-tex\">+</annotation></semantics></math>"
                u"</span>",
                "atom bin +");

    // ---- atom open（golden.jsonl: "("）----
    checkGolden(listOf(atom(u"(", AtomFamily::Open)), u"(", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mo stretchy=\"false\">(</mo></mrow>"
                u"<annotation encoding=\"application/x-tex\">(</annotation></semantics></math>"
                u"</span>",
                "atom open (");

    // ---- atom punct（golden.jsonl: ","）----
    checkGolden(listOf(atom(u",", AtomFamily::Punct)), u",", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mo separator=\"true\">,</mo></mrow>"
                u"<annotation encoding=\"application/x-tex\">,</annotation></semantics></math>"
                u"</span>",
                "atom punct ,");

    // ---- mathord 希腊字母（golden.jsonl: "\\alpha"）----
    checkGolden(listOf(mathOrd(u"\u03b1")), u"\\alpha", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mi>\u03b1</mi></mrow>"
                u"<annotation encoding=\"application/x-tex\">\\alpha</annotation></semantics>"
                u"</math></span>",
                "mathord alpha");

    // ---- textord 数字、点与 prime ----
    // golden.jsonl: "12" 型相邻 <mn> 合并（1/2 均为 textord）。
    checkGolden(listOf(textOrd(u"1"), textOrd(u"2")), u"12", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mn>12</mn></mrow>"
                u"<annotation encoding=\"application/x-tex\">12</annotation></semantics></math>"
                u"</span>",
                "textord digits merge into mn");
    // golden.jsonl: "." → textord mi，mathvariant normal 与缺省 italic 不同。
    checkGolden(listOf(textOrd(u".")), u".", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mi mathvariant=\"normal\">.</mi></mrow>"
                u"<annotation encoding=\"application/x-tex\">.</annotation></semantics></math>"
                u"</span>",
                "textord dot");
    // golden.jsonl: "\\prime" → textord mo（defaultVariant 无 mo 项 → 设
    // normal，与上游 undefined 比较结果一致）。
    checkGolden(listOf(textOrd(u"\\prime")), u"\\prime", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mo mathvariant=\"normal\">\u2032</mo></mrow>"
                u"<annotation encoding=\"application/x-tex\">\\prime</annotation></semantics>"
                u"</math></span>",
                "textord prime");
    // "<mn>…</mn> 后接 <mi>.</mi>" 合并（buildExpression isNumberPunctuation）。
    checkGolden(listOf(textOrd(u"1"), textOrd(u".")), u"1.", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mn>1.</mn></mrow>"
                u"<annotation encoding=\"application/x-tex\">1.</annotation></semantics></math>"
                u"</span>",
                "mn followed by mi dot merge");
    // "<mi>.</mi> 后接 <mn>…</mn>" 合并（前串并入后组）。
    checkGolden(listOf(textOrd(u"."), textOrd(u"1")), u".1", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mn>.1</mn></mrow>"
                u"<annotation encoding=\"application/x-tex\">.1</annotation></semantics></math>"
                u"</span>",
                "mi dot followed by mn merge");

    // ---- spacing（golden.jsonl: "~" 展开为 \nobreakspace；"\\space"）----
    checkGolden(listOf(spacing(u"\\nobreakspace")), u"~", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mtext>\u00a0</mtext></mrow>"
                u"<annotation encoding=\"application/x-tex\">~</annotation></semantics></math>"
                u"</span>",
                "spacing nobreakspace");
    checkGolden(listOf(spacing(u"\\space")), u"\\space", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mtext>\u00a0</mtext></mrow>"
                u"<annotation encoding=\"application/x-tex\">\\space</annotation></semantics>"
                u"</math></span>",
                "spacing space");
    // cssSpace 侧空白输出空 <mspace/>。
    checkGolden(listOf(spacing(u"\\nobreak")), u"\\nobreak", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mspace></mspace></mrow>"
                u"<annotation encoding=\"application/x-tex\">\\nobreak</annotation>"
                u"</semantics></math></span>",
                "spacing css nobreak");

    // ---- ordgroup（golden.jsonl: "{x+y}"：ordgroup 的 mrow 因 rowLike 直接
    // 作顶层 wrapper，无再包一层）----
    checkGolden(listOf(ordgroup(listOf(mathOrd(u"x"), atom(u"+", AtomFamily::Bin), mathOrd(u"y")))),
                u"{x+y}", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mi>x</mi><mo>+</mo><mi>y</mi></mrow>"
                u"<annotation encoding=\"application/x-tex\">{x+y}</annotation></semantics></math>"
                u"</span>",
                "ordgroup x+y rowlike wrapper");

    // ordgroup 内 lone <mo> 抑制算子间距（isOrdgroup → lspace/rspace 0em）。
    checkGolden(listOf(ordgroup(listOf(atom(u",", AtomFamily::Punct)))), u"{,}", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mo separator=\"true\" lspace=\"0em\" rspace=\"0em\">,</mo>"
                u"</mrow>"
                u"<annotation encoding=\"application/x-tex\">{,}</annotation></semantics></math>"
                u"</span>",
                "ordgroup lone mo spacing suppressed");

    // ---- 空表达式 ----
    checkGolden(listOf(), u"", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow></mrow>"
                u"<annotation encoding=\"application/x-tex\"></annotation></semantics></math>"
                u"</span>",
                "empty expression");
}

void runHelperTests() {
    // 相邻 <mtext> 合并（mathvariant 均缺省视为相同）；上游对 \text{ab} 输出
    // 单一 <mtext>ab</mtext>。
    const NodeList tree = listOf(textOrd(u"a", Mode::Textual), textOrd(u"b", Mode::Textual));
    checkGolden(tree, u"ab", false,
                u"<span class=\"katex\"><math xmlns=\"http://www.w3.org/1998/Math/MathML\">"
                u"<semantics><mrow><mtext>ab</mtext></mrow>"
                u"<annotation encoding=\"application/x-tex\">ab</annotation></semantics></math>"
                u"</span>",
                "adjacent mtext merged");

    // buildGroup(nullptr)：上游 null 分支返回空 <mrow>。
    const TexOptions options = TexOptions::fromSettings(false, INFINITY, 0.05);
    const std::expected<mml::MathmlChild, ParseError> group =
        mml::buildGroup(static_cast<const Node *>(nullptr), options);
    test::check(group.has_value() && std::holds_alternative<mml::MathNode>(group->value) &&
                    mml::toMarkup(*group) == u"<mrow></mrow>",
                "buildGroup null yields empty mrow");
}

void runErrorTests() {
    // 上游未注册 op-token / accent-token 的 builder（Parser 在解析期消化这些
    // 符号节点）；泄露到 buildGroup 即报「Got group of unknown type」。
    auto node = std::make_unique<OperatorTokenNode>();
    node->kind = OperatorTokenNode::kKind;
    node->mode = Mode::Math;
    node->text = Text(u"\\sin");
    const NodeList tree = listOf(std::move(node));

    const TexOptions options = TexOptions::fromSettings(false, INFINITY, 0.05);
    const std::expected<mml::MathNode, ParseError> math =
        mml::buildMathML(builtinRegistry(), tree, u"\\sin", options, false, true);
    test::check(!math.has_value(), "unknown kind fails");
    if (!math.has_value()) {
        test::check(math.error().rawMessage == "Got group of unknown type: 'op-token'",
                    "unknown kind rawMessage");
        test::check(
            math.error().message == "KaTeX parse error: Got group of unknown type: 'op-token'",
            "unknown kind message");
        test::check(math.error().position == -1 && math.error().length == -1,
                    "unknown kind has no position");
    }

    // spacing 节点不在 regularSpace/cssSpace 内：上游报 Unknown type of space。
    const std::expected<mml::MathNode, ParseError> badSpace =
        mml::buildMathML(builtinRegistry(), listOf(spacing(u"\\,")), u"\\,", options, false, true);
    test::check(!badSpace.has_value(), "unknown space fails");
    if (!badSpace.has_value()) {
        test::check(badSpace.error().rawMessage == "Unknown type of space \"\\,\"",
                    "unknown space rawMessage");
    }
}

}  // namespace

}  // namespace quicktex

int main() {
    quicktex::runGoldenTests();
    quicktex::runHelperTests();
    quicktex::runErrorTests();
    return quicktex::test::report("quicktex_build");
}

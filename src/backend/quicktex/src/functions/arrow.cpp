#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/arrow.ts（MIT，见 LICENSE）：可伸长箭头（\xrightarrow
// 等带可选下参数的 stretchy 箭头，含 {CD} 环境内部用的 \\cd* 三个名字）。
// htmlBuilder（makeVList 排版）不移植，HTML 路径不在范围。
//
// MathML 侧类型一律经 mml:: 别名引用；可伸缩记号的 stretchyMathML 见
// src/Stretchy.h。

#include <expected>
#include <memory>
#include <optional>
#include <utility>
#include <vector>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Stretchy.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// ---- xArrow handler / mathmlBuilder ----

// 上游 paddedNode(group?)：空 mpadded 包裹（+0.6em 宽、0.3em lspace）。
mml::MathmlChild paddedNode(std::optional<mml::MathmlChild> group) {
    std::vector<mml::MathmlChild> children;
    if (group.has_value()) {
        children.push_back(std::move(*group));
    }
    mml::MathNode node(mml::MathNodeType::Mpadded, std::move(children));
    node.setAttribute(u"width", u"+0.6em");
    node.setAttribute(u"lspace", u"0.3em");
    mml::MathmlChild child;
    child.value = std::move(node);
    return child;
}

std::expected<NodePtr, ParseError> xArrowHandler(FunctionContext &context, NodeList &args,
                                                 std::vector<NodePtr> &optArgs) {
    auto node = std::make_unique<ExtensibleArrowNode>();
    node->kind = ExtensibleArrowNode::kKind;
    node->mode = context.parser->mode;
    node->label = context.funcName;
    // CD 环境以空参数直接调用 \\cdlongequal 等标签（parseCD 的 callFunction），
    // 上游此时 body / below 取到 undefined；常规解析路径参数齐全。
    if (!args.empty()) node->body = std::move(args[0]);
    if (!optArgs.empty()) node->below = std::move(optArgs[0]);
    return node;
}

std::expected<mml::MathmlChild, ParseError> xArrowMathmlBuilder(const Node &node,
                                                                const TexOptions &options) {
    const ExtensibleArrowNode &group = *nodeAs<ExtensibleArrowNode>(&node);
    mml::MathmlChild arrowChild{mml::stretchyMathml(group.label)};
    mml::MathNode *arrowNode = std::get_if<mml::MathNode>(&arrowChild.value);
    // 上游 charAt(0) === "x"：所有 label 以 '\' 开头恒不成立，恒取
    // "3.0em"（含 \\cd* 名字；上游原样保留，忠实移植）。
    const bool labelStartsWithX = !group.label.empty() && group.label.front() == u'x';
    arrowNode->setAttribute(u"minsize", labelStartsWithX ? Text(u"1.75em") : Text(u"3.0em"));

    mml::MathNode result;
    if (group.body != nullptr) {
        mml::MathmlChild upper;
        if (auto upperResult = mml::buildGroup(group.body.get(), options)) {
            upper = paddedNode(std::move(*upperResult));
        } else {
            return std::unexpected(upperResult.error());
        }
        if (group.below != nullptr) {
            mml::MathmlChild lower;
            if (auto lowerResult = mml::buildGroup(group.below.get(), options)) {
                lower = paddedNode(std::move(*lowerResult));
            } else {
                return std::unexpected(lowerResult.error());
            }
            result = mml::MathNode(mml::MathNodeType::Munderover,
                                   {std::move(arrowChild), std::move(lower), std::move(upper)});
        } else {
            result =
                mml::MathNode(mml::MathNodeType::Mover, {std::move(arrowChild), std::move(upper)});
        }
    } else if (group.below != nullptr) {
        mml::MathmlChild lower;
        if (auto lowerResult = mml::buildGroup(group.below.get(), options)) {
            lower = paddedNode(std::move(*lowerResult));
        } else {
            return std::unexpected(lowerResult.error());
        }
        result =
            mml::MathNode(mml::MathNodeType::Munder, {std::move(arrowChild), std::move(lower)});
    } else {
        // 上游注释：This should never happen（Parser 保证必有必选参数）。
        result = mml::MathNode(mml::MathNodeType::Mover,
                               {std::move(arrowChild), paddedNode(std::nullopt)});
    }
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerArrow(Registry &registry) {
    // Stretchy arrows with an optional argument
    registry.defineFunction(
        FunctionSpec{
            .type = NodeKind::XArrow, .numArgs = 1, .numOptionalArgs = 1, .handler = xArrowHandler},
        FunctionBuilders{xArrowMathmlBuilder},
        {Text(u"\\xleftarrow"), Text(u"\\xrightarrow"), Text(u"\\xLeftarrow"),
         Text(u"\\xRightarrow"), Text(u"\\xleftrightarrow"), Text(u"\\xLeftrightarrow"),
         Text(u"\\xhookleftarrow"), Text(u"\\xhookrightarrow"), Text(u"\\xmapsto"),
         Text(u"\\xrightharpoondown"), Text(u"\\xrightharpoonup"), Text(u"\\xleftharpoondown"),
         Text(u"\\xleftharpoonup"), Text(u"\\xrightleftharpoons"), Text(u"\\xleftrightharpoons"),
         Text(u"\\xlongequal"), Text(u"\\xtwoheadrightarrow"), Text(u"\\xtwoheadleftarrow"),
         Text(u"\\xtofrom"),
         // The next 3 functions are here to support the mhchem extension.
         // Direct use of these functions is discouraged and may break someday.
         Text(u"\\xrightleftarrows"), Text(u"\\xrightequilibrium"), Text(u"\\xleftequilibrium"),
         // The next 3 functions are here only to support the {CD} environment.
         Text(u"\\\\cdrightarrow"), Text(u"\\\\cdleftarrow"), Text(u"\\\\cdlongequal")});
}

}  // namespace quicktex

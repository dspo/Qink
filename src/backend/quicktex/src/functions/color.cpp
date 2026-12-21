#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/color.ts（MIT，见 LICENSE）：\textcolor 与 \color 的
// handler 与 mathmlBuilder。htmlBuilder（makeFragment 包装）不移植。
//
// MathML 侧类型一律经 mml:: 别名引用（quicktex::MathmlChild 等名字已被
// QuickTex.h 占用）。

#include <expected>
#include <memory>
#include <optional>
#include <utility>
#include <vector>

#include "quicktex/src/Macro.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// ---- handlers ----

// \textcolor（numArgs 2, allowedInText, argTypes [color, original]）。
std::expected<NodePtr, ParseError> textColorHandler(FunctionContext &context, NodeList &args,
                                                    std::vector<NodePtr> & /*optArgs*/) {
    const ColorTokenNode *colorToken = nodeAs<ColorTokenNode>(args[0].get());
    const Text color = colorToken->color;
    NodePtr body = std::move(args[1]);

    auto group = std::make_unique<ColorNode>();
    group->kind = ColorNode::kKind;
    group->mode = context.parser->mode;
    group->color = color;
    group->body = ordargument(std::move(body));
    return group;
}

// \color（numArgs 1, allowedInText, argTypes [color]）：设置 \current@color
// 后解析隐式体。
std::expected<NodePtr, ParseError> colorHandler(FunctionContext &context, NodeList &args,
                                                std::vector<NodePtr> & /*optArgs*/) {
    const ColorTokenNode *colorToken = nodeAs<ColorTokenNode>(args[0].get());
    const Text color = colorToken->color;

    // 模拟 color.sty：把当前色存进命名空间的 \current@color（\right 接在
    // \color 之后取色用）。上游无 global 标志（局部 set）。
    context.parser->gullet.macros.set(u"\\current@color", MacroDefinition{color});

    // 解析待着色的隐式体；上游 breakOnTokenText 为 undefined 时以空 Text 表达。
    std::optional<TextView> breakOnTokenText;
    if (!context.breakOnTokenText.empty()) breakOnTokenText = context.breakOnTokenText;
    std::expected<NodeList, ParseError> body =
        context.parser->parseExpression(true, breakOnTokenText);
    if (!body.has_value()) return std::unexpected(body.error());

    auto group = std::make_unique<ColorNode>();
    group->kind = ColorNode::kKind;
    group->mode = context.parser->mode;
    group->color = color;
    group->body = std::move(*body);
    return group;
}

// ---- mathmlBuilder ----

std::expected<mml::MathmlChild, ParseError> colorMathmlBuilder(const Node &node,
                                                               const TexOptions &options) {
    const ColorNode &group = *nodeAs<ColorNode>(&node);
    std::expected<mml::DocumentFragment, ParseError> inner =
        mml::buildExpression(group.body, options.withColor(group.color));
    if (!inner.has_value()) return std::unexpected(inner.error());

    mml::MathNode result(mml::MathNodeType::Mstyle, std::move(inner->children));
    result.setAttribute(u"mathcolor", group.color);
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerColor(Registry &registry) {
    FunctionSpec textColorSpec;
    textColorSpec.type = NodeKind::Color;
    textColorSpec.numArgs = 2;
    textColorSpec.allowedInText = true;
    textColorSpec.argTypes = std::vector<ArgType>{ArgType::Color, ArgType::Original};
    textColorSpec.handler = textColorHandler;
    registry.defineFunction(std::move(textColorSpec), FunctionBuilders{colorMathmlBuilder},
                            {Text(u"\\textcolor")});

    FunctionSpec colorSpec;
    colorSpec.type = NodeKind::Color;
    colorSpec.numArgs = 1;
    colorSpec.allowedInText = true;
    colorSpec.argTypes = std::vector<ArgType>{ArgType::Color};
    colorSpec.handler = colorHandler;
    registry.defineFunction(std::move(colorSpec), FunctionBuilders{colorMathmlBuilder},
                            {Text(u"\\color")});
}

}  // namespace quicktex

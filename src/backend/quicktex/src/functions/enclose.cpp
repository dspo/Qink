#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/enclose.ts（MIT，见 LICENSE）：\cancel \bcancel
// \xcancel \phase \sout \fbox \colorbox \fcolorbox \angl 的 handler 与
// mathmlBuilder。htmlBuilder（stretchy SVG 包裹布局）不移植。
//
// MathML 侧类型一律经 mml:: 别名引用（quicktex::MathmlChild 等名字已被
// QuickTex.h 占用）。

#include <algorithm>
#include <expected>
#include <memory>
#include <utility>
#include <vector>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/Units.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// ---- handlers ----

// \colorbox（numArgs 2, allowedInText, argTypes [color, hbox]）。
std::expected<NodePtr, ParseError> encloseColorboxHandler(FunctionContext &context, NodeList &args,
                                                          std::vector<NodePtr> & /*optArgs*/) {
    const ColorTokenNode *colorToken = nodeAs<ColorTokenNode>(args[0].get());
    const Text color = colorToken->color;
    NodePtr body = std::move(args[1]);

    auto group = std::make_unique<EncloseNode>();
    group->kind = EncloseNode::kKind;
    group->mode = context.parser->mode;
    group->label = context.funcName;
    group->backgroundColor = color;
    group->body = std::move(body);
    return group;
}

// \fcolorbox（numArgs 3, allowedInText, argTypes [color, color, hbox]）。
std::expected<NodePtr, ParseError> encloseFcolorboxHandler(FunctionContext &context, NodeList &args,
                                                           std::vector<NodePtr> & /*optArgs*/) {
    const ColorTokenNode *borderToken = nodeAs<ColorTokenNode>(args[0].get());
    const Text borderColor = borderToken->color;
    const ColorTokenNode *backgroundToken = nodeAs<ColorTokenNode>(args[1].get());
    const Text backgroundColor = backgroundToken->color;
    NodePtr body = std::move(args[2]);

    auto group = std::make_unique<EncloseNode>();
    group->kind = EncloseNode::kKind;
    group->mode = context.parser->mode;
    group->label = context.funcName;
    group->backgroundColor = backgroundColor;
    group->borderColor = borderColor;
    group->body = std::move(body);
    return group;
}

// \fbox（numArgs 1, argTypes [hbox], allowedInText）。
std::expected<NodePtr, ParseError> encloseFboxHandler(FunctionContext &context, NodeList &args,
                                                      std::vector<NodePtr> & /*optArgs*/) {
    auto group = std::make_unique<EncloseNode>();
    group->kind = EncloseNode::kKind;
    group->mode = context.parser->mode;
    group->label = u"\\fbox";
    group->body = std::move(args[0]);
    return group;
}

// \cancel \bcancel \xcancel \phase（numArgs 1）。
std::expected<NodePtr, ParseError> encloseCancelHandler(FunctionContext &context, NodeList &args,
                                                        std::vector<NodePtr> & /*optArgs*/) {
    NodePtr body = std::move(args[0]);

    auto group = std::make_unique<EncloseNode>();
    group->kind = EncloseNode::kKind;
    group->mode = context.parser->mode;
    group->label = context.funcName;
    group->body = std::move(body);
    return group;
}

// \sout（numArgs 1, allowedInText）。
std::expected<NodePtr, ParseError> encloseSoutHandler(FunctionContext &context, NodeList &args,
                                                      std::vector<NodePtr> & /*optArgs*/) {
    // 上游 handleStrict({errorCode: "mathVsSout", report: true})：strict 固定
    // "ignore" 时为 no-op（README「错误与位置」），不移植告警分支。
    NodePtr body = std::move(args[0]);

    auto group = std::make_unique<EncloseNode>();
    group->kind = EncloseNode::kKind;
    group->mode = context.parser->mode;
    group->label = context.funcName;
    group->body = std::move(body);
    return group;
}

// \angl（numArgs 1, argTypes [hbox], allowedInText 显式 false）。
std::expected<NodePtr, ParseError> encloseAnglHandler(FunctionContext &context, NodeList &args,
                                                      std::vector<NodePtr> & /*optArgs*/) {
    auto group = std::make_unique<EncloseNode>();
    group->kind = EncloseNode::kKind;
    group->mode = context.parser->mode;
    group->label = u"\\angl";
    group->body = std::move(args[0]);
    return group;
}

// ---- mathmlBuilder ----

std::expected<mml::MathmlChild, ParseError> encloseMathmlBuilder(const Node &node,
                                                                 const TexOptions &options) {
    const EncloseNode &group = *nodeAs<EncloseNode>(&node);
    std::expected<mml::MathmlChild, ParseError> bodyResult = mml::buildGroup(*group.body, options);
    if (!bodyResult.has_value()) return std::unexpected(bodyResult.error());

    const mml::MathNodeType type = group.label.contains(u"colorbox") ? mml::MathNodeType::Mpadded
                                                                     : mml::MathNodeType::Menclose;
    mml::MathNode result(type, {std::move(*bodyResult)});

    if (group.label == u"\\cancel") {
        result.setAttribute(u"notation", u"updiagonalstrike");
    } else if (group.label == u"\\bcancel") {
        result.setAttribute(u"notation", u"downdiagonalstrike");
    } else if (group.label == u"\\phase") {
        result.setAttribute(u"notation", u"phasorangle");
    } else if (group.label == u"\\sout") {
        result.setAttribute(u"notation", u"horizontalstrike");
    } else if (group.label == u"\\fbox") {
        result.setAttribute(u"notation", u"box");
    } else if (group.label == u"\\angl") {
        result.setAttribute(u"notation", u"actuarial");
    } else if (group.label == u"\\fcolorbox" || group.label == u"\\colorbox") {
        // <menclose> 没有合适的 notation：用 <mpadded> 并补出 menclose 自带的
        // 内边距属性（上游注释）。
        const double fboxsep = options.fontMetrics().fboxsep * options.fontMetrics().ptPerEm;
        result.setAttribute(u"width", u"+" + jsNumberToText(2 * fboxsep) + u"pt");
        result.setAttribute(u"height", u"+" + jsNumberToText(2 * fboxsep) + u"pt");
        result.setAttribute(u"lspace", jsNumberToText(fboxsep) + u"pt");
        result.setAttribute(u"voffset", jsNumberToText(fboxsep) + u"pt");
        if (group.label == u"\\fcolorbox" && group.borderColor.has_value()) {
            const double thk = std::max(options.fontMetrics().fboxrule, options.minRuleThickness);
            result.setAttribute(u"style",
                                u"border: " + makeEm(thk) + u" solid " + *group.borderColor);
        }
    } else if (group.label == u"\\xcancel") {
        result.setAttribute(u"notation", u"updiagonalstrike downdiagonalstrike");
    }

    // 上游 `if (group.backgroundColor)`：非空字符串为真。
    if (group.backgroundColor.has_value() && !group.backgroundColor->empty()) {
        result.setAttribute(u"mathbackground", *group.backgroundColor);
    }
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerEnclose(Registry &registry) {
    FunctionSpec colorboxSpec;
    colorboxSpec.type = NodeKind::Enclose;
    colorboxSpec.numArgs = 2;
    colorboxSpec.allowedInText = true;
    colorboxSpec.argTypes = std::vector<ArgType>{ArgType::Color, ArgType::Hbox};
    colorboxSpec.handler = encloseColorboxHandler;
    registry.defineFunction(std::move(colorboxSpec), FunctionBuilders{encloseMathmlBuilder},
                            {Text(u"\\colorbox")});

    FunctionSpec fcolorboxSpec;
    fcolorboxSpec.type = NodeKind::Enclose;
    fcolorboxSpec.numArgs = 3;
    fcolorboxSpec.allowedInText = true;
    fcolorboxSpec.argTypes = std::vector<ArgType>{ArgType::Color, ArgType::Color, ArgType::Hbox};
    fcolorboxSpec.handler = encloseFcolorboxHandler;
    // 上游 \fcolorbox 不带 builders（defineFunction 只登记非空 builder）；
    // Registry::defineFunction 恒登记，传同一 builder 即幂等重登记，行为一致。
    registry.defineFunction(std::move(fcolorboxSpec), FunctionBuilders{encloseMathmlBuilder},
                            {Text(u"\\fcolorbox")});

    FunctionSpec fboxSpec;
    fboxSpec.type = NodeKind::Enclose;
    fboxSpec.numArgs = 1;
    fboxSpec.argTypes = std::vector<ArgType>{ArgType::Hbox};
    fboxSpec.allowedInText = true;
    fboxSpec.handler = encloseFboxHandler;
    registry.defineFunction(std::move(fboxSpec), FunctionBuilders{encloseMathmlBuilder},
                            {Text(u"\\fbox")});

    FunctionSpec cancelSpec;
    cancelSpec.type = NodeKind::Enclose;
    cancelSpec.numArgs = 1;
    cancelSpec.handler = encloseCancelHandler;
    registry.defineFunction(
        std::move(cancelSpec), FunctionBuilders{encloseMathmlBuilder},
        {Text(u"\\cancel"), Text(u"\\bcancel"), Text(u"\\xcancel"), Text(u"\\phase")});

    FunctionSpec soutSpec;
    soutSpec.type = NodeKind::Enclose;
    soutSpec.numArgs = 1;
    soutSpec.allowedInText = true;
    soutSpec.handler = encloseSoutHandler;
    registry.defineFunction(std::move(soutSpec), FunctionBuilders{encloseMathmlBuilder},
                            {Text(u"\\sout")});

    FunctionSpec anglSpec;
    anglSpec.type = NodeKind::Enclose;
    anglSpec.numArgs = 1;
    anglSpec.argTypes = std::vector<ArgType>{ArgType::Hbox};
    anglSpec.allowedInText = false;  // 上游显式给出，缺省值一致
    anglSpec.handler = encloseAnglHandler;
    registry.defineFunction(std::move(anglSpec), FunctionBuilders{encloseMathmlBuilder},
                            {Text(u"\\angl")});
}

}  // namespace quicktex

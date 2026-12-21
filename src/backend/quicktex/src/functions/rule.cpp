#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/rule.ts（MIT，见 LICENSE）：\rule（可选 shift + 宽高）。
// htmlBuilder（边框样式 span）不移植；mathmlBuilder 用 mathbackground 的
// <mspace> + <mpadded> 包裹。MathML 侧类型一律经 mml:: 别名引用
//（quicktex::MathmlChild 等名字已被 QuickTex.h 占用）。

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
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// \rule（numArgs 2, numOptionalArgs 1, allowedInText/Math, argTypes 全 size）。
std::expected<NodePtr, ParseError> ruleHandler(FunctionContext &context, NodeList &args,
                                               std::vector<NodePtr> &optArgs) {
    const SizeNode *width = nodeAs<SizeNode>(args[0].get());
    const SizeNode *height = nodeAs<SizeNode>(args[1].get());
    if (width == nullptr || height == nullptr) {
        // argTypes 全 ["size"] 保证的类型不变量（上游 assertNodeType）。
        return std::unexpected(makeError(u"Expected node of type size, but got node"));
    }
    auto group = std::make_unique<RuleNode>();
    group->kind = RuleNode::kKind;
    group->mode = context.parser->mode;
    if (!optArgs.empty() && optArgs[0] != nullptr) {
        const SizeNode *shift = nodeAs<SizeNode>(optArgs[0].get());
        if (shift == nullptr) {
            return std::unexpected(makeError(u"Expected node of type size, but got node"));
        }
        group->shift = shift->value;
    }
    group->width = width->value;
    group->height = height->value;
    return group;
}

// 颜色取 options.color && options.getColor() || "black"（上游 JS 逻辑：
// color 未设 → "black"；phantom → "transparent"）。
std::expected<mml::MathmlChild, ParseError> ruleMathmlBuilder(const Node &node,
                                                              const TexOptions &options) {
    const RuleNode &group = *nodeAs<RuleNode>(&node);
    std::expected<double, ParseError> width = calculateSize(group.width, options);
    if (!width.has_value()) return std::unexpected(width.error());
    std::expected<double, ParseError> height = calculateSize(group.height, options);
    if (!height.has_value()) return std::unexpected(height.error());
    double shift = 0;
    if (group.shift.has_value()) {
        std::expected<double, ParseError> shifted = calculateSize(*group.shift, options);
        if (!shifted.has_value()) return std::unexpected(shifted.error());
        shift = *shifted;
    }
    const Text color = options.color.has_value() && options.getColor().has_value()
                           ? *options.getColor()
                           : Text(u"black");

    mml::MathNode rule(mml::MathNodeType::Mspace);
    rule.setAttribute(u"mathbackground", color);
    rule.setAttribute(u"width", makeEm(*width));
    rule.setAttribute(u"height", makeEm(*height));

    mml::MathNode wrapper(mml::MathNodeType::Mpadded, {mml::MathmlChild{std::move(rule)}});
    if (shift >= 0) {
        wrapper.setAttribute(u"height", makeEm(shift));
    } else {
        wrapper.setAttribute(u"height", makeEm(shift));
        wrapper.setAttribute(u"depth", makeEm(-shift));
    }
    wrapper.setAttribute(u"voffset", makeEm(shift));

    return mml::MathmlChild{std::move(wrapper)};
}

}  // namespace

void registerRule(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Rule;
    spec.numArgs = 2;
    spec.numOptionalArgs = 1;
    spec.allowedInText = true;
    spec.allowedInMath = true;
    spec.argTypes = std::vector<ArgType>{ArgType::Size, ArgType::Size, ArgType::Size};
    spec.handler = ruleHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{ruleMathmlBuilder},
                            {Text(u"\\rule")});
}

}  // namespace quicktex

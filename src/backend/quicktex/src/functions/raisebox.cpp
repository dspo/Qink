#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/raisebox.ts（MIT，见 LICENSE）：\raisebox（盒子抬升）。
// htmlBuilder（makeVList shift）不移植。MathML 侧类型一律经 mml:: 别名引用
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
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// \raisebox（numArgs 2, argTypes ["size", "hbox"], allowedInText）。
std::expected<NodePtr, ParseError> raiseboxHandler(FunctionContext &context, NodeList &args,
                                                   std::vector<NodePtr> & /*optArgs*/) {
    const SizeNode *size = nodeAs<SizeNode>(args[0].get());
    if (size == nullptr) {
        // argTypes ["size"] 保证的类型不变量（上游 assertNodeType）。
        return std::unexpected(makeError(u"Expected node of type size, but got node"));
    }
    auto group = std::make_unique<RaiseboxNode>();
    group->kind = RaiseboxNode::kKind;
    group->mode = context.parser->mode;
    group->dy = size->value;
    group->body = std::move(args[1]);
    return group;
}

// voffset 属性 = String(dy.number) + dy.unit（JS 的 number + string 拼接）。
std::expected<mml::MathmlChild, ParseError> raiseboxMathmlBuilder(const Node &node,
                                                                  const TexOptions &options) {
    const RaiseboxNode &group = *nodeAs<RaiseboxNode>(&node);
    std::expected<mml::MathmlChild, ParseError> body = mml::buildGroup(*group.body, options);
    if (!body.has_value()) return std::unexpected(body.error());
    mml::MathNode result(mml::MathNodeType::Mpadded, {std::move(*body)});
    const Text dy = asciiToText(jsNumberToString(group.dy.number)) + group.dy.unit;
    result.setAttribute(u"voffset", dy);
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerRaisebox(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Raisebox;
    spec.numArgs = 2;
    spec.argTypes = std::vector<ArgType>{ArgType::Size, ArgType::Hbox};
    spec.allowedInText = true;
    spec.handler = raiseboxHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{raiseboxMathmlBuilder},
                            {Text(u"\\raisebox")});
}

}  // namespace quicktex

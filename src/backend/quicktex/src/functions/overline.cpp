#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/overline.ts（MIT，见 LICENSE）：\overline 的 handler
// 与 mathmlBuilder。htmlBuilder 不移植（HTML 路径不在范围）。MathML 侧类型
// 一律经 mml:: 别名引用。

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
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

std::expected<NodePtr, ParseError> overlineHandler(FunctionContext &context, NodeList &args,
                                                   std::vector<NodePtr> &) {
    auto node = std::make_unique<OverlineNode>();
    node->kind = OverlineNode::kKind;
    node->mode = context.parser->mode;
    node->body = std::move(args.front());
    return node;
}

std::expected<mml::MathmlChild, ParseError> overlineMathmlBuilder(const Node &node,
                                                                  const TexOptions &options) {
    const OverlineNode &group = *nodeAs<OverlineNode>(&node);
    mml::MathNode operatorNode(mml::MathNodeType::Mo,
                               {mml::MathmlChild{mml::TextNode{Text(u"\u203e")}}});
    operatorNode.setAttribute(u"stretchy", u"true");

    auto body = mml::buildGroup(group.body.get(), options);
    if (!body.has_value()) return std::unexpected(body.error());

    mml::MathNode result(mml::MathNodeType::Mover,
                         {std::move(*body), mml::MathmlChild{std::move(operatorNode)}});
    result.setAttribute(u"accent", u"true");

    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerOverline(Registry &registry) {
    registry.defineFunction(
        FunctionSpec{.type = NodeKind::Overline, .numArgs = 1, .handler = Handler{overlineHandler}},
        FunctionBuilders{MathmlBuilder{overlineMathmlBuilder}}, {Text(u"\\overline")});
}

}  // namespace quicktex

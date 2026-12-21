#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/underline.ts（MIT，见 LICENSE）：\underline 的 handler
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

std::expected<NodePtr, ParseError> underlineHandler(FunctionContext &context, NodeList &args,
                                                    std::vector<NodePtr> &) {
    auto node = std::make_unique<UnderlineNode>();
    node->kind = UnderlineNode::kKind;
    node->mode = context.parser->mode;
    node->body = std::move(args.front());
    return node;
}

std::expected<mml::MathmlChild, ParseError> underlineMathmlBuilder(const Node &node,
                                                                   const TexOptions &options) {
    const UnderlineNode &group = *nodeAs<UnderlineNode>(&node);
    mml::MathNode operatorNode(mml::MathNodeType::Mo,
                               {mml::MathmlChild{mml::TextNode{Text(u"\u203e")}}});
    operatorNode.setAttribute(u"stretchy", u"true");

    auto body = mml::buildGroup(group.body.get(), options);
    if (!body.has_value()) return std::unexpected(body.error());

    mml::MathNode result(mml::MathNodeType::Munder,
                         {std::move(*body), mml::MathmlChild{std::move(operatorNode)}});
    result.setAttribute(u"accentunder", u"true");

    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerUnderline(Registry &registry) {
    registry.defineFunction(FunctionSpec{.type = NodeKind::Underline,
                                         .numArgs = 1,
                                         .allowedInText = true,
                                         .handler = Handler{underlineHandler}},
                            FunctionBuilders{MathmlBuilder{underlineMathmlBuilder}},
                            {Text(u"\\underline")});
}

}  // namespace quicktex

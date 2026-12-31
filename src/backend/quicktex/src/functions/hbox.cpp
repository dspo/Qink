#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/hbox.ts（MIT，见 LICENSE）：\hbox（LaTeX \vcenter 的
// 兼容件，本体只防软换行）。htmlBuilder 不移植（HTML 路径不在范围）。

#include <expected>
#include <memory>
#include <utility>

#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

std::expected<NodePtr, ParseError> hboxHandler(FunctionContext &context, NodeList &args,
                                               std::vector<NodePtr> &) {
    auto node = std::make_unique<HboxNode>();
    node->kind = HboxNode::kKind;
    node->mode = context.parser->mode;
    node->body = ordargument(std::move(args[0]));
    return node;
}

std::expected<mml::MathmlChild, ParseError> hboxMathmlBuilder(const Node &node,
                                                              const TexOptions &options) {
    const HboxNode &group = *nodeAs<HboxNode>(&node);
    auto children = mml::buildExpression(group.body, options.withFont(Text(u"")));
    if (!children.has_value()) return std::unexpected(children.error());
    return mml::MathmlChild{mml::MathNode(mml::MathNodeType::Mrow, std::move(children->children))};
}

}  // namespace

void registerHbox(Registry &registry) {
    // 上游 type: "hbox"、names: ["\hbox"]、numArgs: 1、argTypes: ["text"]、
    // allowedInText: true、primitive: true。
    FunctionSpec spec;
    spec.type = NodeKind::Hbox;
    spec.numArgs = 1;
    spec.argTypes = std::vector<ArgType>{ArgType::Textual};
    spec.allowedInText = true;
    spec.primitive = true;
    spec.handler = hboxHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{hboxMathmlBuilder},
                            {Text(u"\\hbox")});
}

}  // namespace quicktex

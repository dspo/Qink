#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/pmb.ts（MIT，见 LICENSE）：\pmb（粗体模拟，MathML 侧
// 经 <mstyle style="text-shadow: …">）。htmlBuilder 不移植（HTML 路径不在
// 范围）。binrelClass 见 Mclass.h。

#include <expected>
#include <memory>
#include <utility>
#include <vector>

#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/functions/Mclass.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// numArgs 1、allowedInText、handler 与 mathmlBuilder。
std::expected<NodePtr, ParseError> pmbHandler(FunctionContext &context, NodeList &args,
                                              std::vector<NodePtr> &) {
    const MathClass mclass = binrelClass(*args[0]);
    auto node = std::make_unique<PmbNode>();
    node->kind = PmbNode::kKind;
    node->mode = context.parser->mode;
    node->mclass = mclass;
    node->body = ordargument(std::move(args[0]));
    return node;
}

std::expected<mml::MathmlChild, ParseError> pmbMathmlBuilder(const Node &node,
                                                             const TexOptions &options) {
    const PmbNode &group = *nodeAs<PmbNode>(&node);
    auto inner = mml::buildExpression(group.body, options);
    if (!inner.has_value()) return std::unexpected(inner.error());
    // Wrap with an <mstyle> element.
    mml::MathNode result(mml::MathNodeType::Mstyle, std::move(inner->children));
    result.setAttribute(u"style", u"text-shadow: 0.02em 0.01em 0.04px");
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerPmb(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Pmb;
    spec.numArgs = 1;
    spec.allowedInText = true;
    spec.handler = pmbHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{pmbMathmlBuilder}, {Text(u"\\pmb")});
}

}  // namespace quicktex

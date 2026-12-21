#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/htmlmathml.ts（MIT，见 LICENSE）：\html@mathml —— HTML
// 与 MathML 双通道内容选择。htmlBuilder 不移植（HTML 路径不在范围）。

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

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

std::expected<NodePtr, ParseError> htmlmathmlHandler(FunctionContext &context, NodeList &args,
                                                     std::vector<NodePtr> &) {
    auto node = std::make_unique<HtmlmathmlNode>();
    node->kind = HtmlmathmlNode::kKind;
    node->mode = context.parser->mode;
    node->html = ordargument(std::move(args[0]));
    node->mathml = ordargument(std::move(args[1]));
    return node;
}

std::expected<mml::MathmlChild, ParseError> htmlmathmlMathmlBuilder(const Node &node,
                                                                    const TexOptions &options) {
    const HtmlmathmlNode &group = *nodeAs<HtmlmathmlNode>(&node);
    return mml::buildExpressionRow(group.mathml, options);
}

}  // namespace

void registerHtmlmathml(Registry &registry) {
    // 上游 type: "htmlmathml"、names: ["\html@mathml"]、numArgs: 2、
    // allowedInArgument: true、allowedInText: true（allowedInMath 缺省 true，
    // argTypes 缺省）。
    FunctionSpec spec;
    spec.type = NodeKind::Htmlmathml;
    spec.numArgs = 2;
    spec.allowedInArgument = true;
    spec.allowedInText = true;
    spec.handler = htmlmathmlHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{htmlmathmlMathmlBuilder},
                            {Text(u"\\html@mathml")});
}

}  // namespace quicktex

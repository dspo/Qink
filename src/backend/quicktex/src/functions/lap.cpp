#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/lap.ts（MIT，见 LICENSE）：水平重叠 \mathllap
// \mathrlap \mathclap。alignment 取 funcName.slice(5)（"llap"/"rlap"/"clap"）。
// htmlBuilder（strut / thinbox 布局）不移植。MathML 侧类型一律经 mml:: 别名
// 引用（quicktex::MathmlChild 等名字已被 QuickTex.h 占用）。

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

// \mathllap \mathrlap \mathclap（numArgs 1, allowedInText）。
std::expected<NodePtr, ParseError> lapHandler(FunctionContext &context, NodeList &args,
                                              std::vector<NodePtr> & /*optArgs*/) {
    auto group = std::make_unique<LapNode>();
    group->kind = LapNode::kKind;
    group->mode = context.parser->mode;
    group->alignment = context.funcName.substr(5);
    group->body = std::move(args[0]);
    return group;
}

// llap / clap 带 lspace 偏移（上游 "-1width" / "-0.5width"），rlap 只置零宽。
std::expected<mml::MathmlChild, ParseError> lapMathmlBuilder(const Node &node,
                                                             const TexOptions &options) {
    const LapNode &group = *nodeAs<LapNode>(&node);
    std::expected<mml::MathmlChild, ParseError> body = mml::buildGroup(*group.body, options);
    if (!body.has_value()) return std::unexpected(body.error());
    mml::MathNode result(mml::MathNodeType::Mpadded, {std::move(*body)});

    if (group.alignment != u"rlap") {
        const Text offset = group.alignment == u"llap" ? Text(u"-1") : Text(u"-0.5");
        result.setAttribute(u"lspace", offset + u"width");
    }
    result.setAttribute(u"width", u"0px");

    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerLap(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Lap;
    spec.numArgs = 1;
    spec.allowedInText = true;
    spec.handler = lapHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{lapMathmlBuilder},
                            {Text(u"\\mathllap"), Text(u"\\mathrlap"), Text(u"\\mathclap")});
}

}  // namespace quicktex

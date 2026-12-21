#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/accentunder.ts（MIT，见 LICENSE）：Horizontal
// overlap functions 的下置版本（\underleftarrow、\utilde …）。
// htmlBuilder（makeVList 排版）不移植，HTML 路径不在范围。
//
// MathML 侧类型一律经 mml:: 别名引用；可伸缩记号的 stretchyMathML 见
// src/Stretchy.h。

#include <expected>
#include <memory>
#include <optional>
#include <utility>
#include <vector>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Stretchy.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// ---- accentUnder handler / mathmlBuilder ----

std::expected<NodePtr, ParseError> accentUnderHandler(FunctionContext &context, NodeList &args,
                                                      std::vector<NodePtr> &optArgs) {
    static_cast<void>(optArgs);
    auto node = std::make_unique<AccentUnderNode>();
    node->kind = AccentUnderNode::kKind;
    node->mode = context.parser->mode;
    node->label = context.funcName;
    node->base = std::move(args[0]);
    return node;
}

std::expected<mml::MathmlChild, ParseError> accentUnderMathmlBuilder(const Node &node,
                                                                     const TexOptions &options) {
    const AccentUnderNode &group = *nodeAs<AccentUnderNode>(&node);
    mml::MathmlChild accentNode{mml::stretchyMathml(group.label)};

    mml::MathmlChild base;
    if (auto result = mml::buildGroup(group.base.get(), options)) {
        base = std::move(*result);
    } else {
        return std::unexpected(result.error());
    }

    mml::MathNode result(mml::MathNodeType::Munder, {std::move(base), std::move(accentNode)});
    result.setAttribute(u"accentunder", u"true");
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerAccentunder(Registry &registry) {
    registry.defineFunction(
        FunctionSpec{.type = NodeKind::AccentUnder, .numArgs = 1, .handler = accentUnderHandler},
        FunctionBuilders{accentUnderMathmlBuilder},
        {Text(u"\\underleftarrow"), Text(u"\\underrightarrow"), Text(u"\\underleftrightarrow"),
         Text(u"\\undergroup"), Text(u"\\underlinesegment"), Text(u"\\utilde")});
}

}  // namespace quicktex

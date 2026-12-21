#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/horizBrace.ts（MIT，见 LICENSE）：\overbrace /
// \underbrace / \overbracket / \underbracket 的 handler 与 mathmlBuilder。
// htmlBuilder 不移植（HTML 路径不在范围）；mathmlBuilder 用的
// stretchyMathML 见 src/Stretchy.h。MathML 侧类型一律经 mml:: 别名引用。

#include <expected>
#include <memory>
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

std::expected<NodePtr, ParseError> horizBraceHandler(FunctionContext &context, NodeList &args,
                                                     std::vector<NodePtr> &) {
    auto node = std::make_unique<HorizBraceNode>();
    node->kind = HorizBraceNode::kKind;
    node->mode = context.parser->mode;
    node->label = context.funcName;
    node->isOver = context.funcName.contains(u"\\over");
    node->base = std::move(args.front());
    return node;
}

std::expected<mml::MathmlChild, ParseError> horizBraceMathmlBuilder(const Node &node,
                                                                    const TexOptions &options) {
    const HorizBraceNode &group = *nodeAs<HorizBraceNode>(&node);
    mml::MathNode accentNode = mml::stretchyMathml(group.label);

    auto base = mml::buildGroup(group.base.get(), options);
    if (!base.has_value()) return std::unexpected(base.error());

    return mml::MathmlChild{
        mml::MathNode(group.isOver ? mml::MathNodeType::Mover : mml::MathNodeType::Munder,
                      {std::move(*base), mml::MathmlChild{std::move(accentNode)}})};
}

}  // namespace

void registerHorizBrace(Registry &registry) {
    registry.defineFunction(
        FunctionSpec{
            .type = NodeKind::HorizBrace, .numArgs = 1, .handler = Handler{horizBraceHandler}},
        FunctionBuilders{MathmlBuilder{horizBraceMathmlBuilder}},
        {Text(u"\\overbrace"), Text(u"\\underbrace"), Text(u"\\overbracket"),
         Text(u"\\underbracket")});
}

}  // namespace quicktex

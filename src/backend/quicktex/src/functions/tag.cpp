#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/tag.ts（MIT，见 LICENSE）：tag 节点的 MathML builder
//（tag 节点由 Parser 对 \df@tag 直接生成，上游文件本就只登记 builders；
// htmlBuilder 不移植，HTML 路径不在范围）。

#include <expected>
#include <utility>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 pad：宽 50% 的空 <mtd> 占位。
mml::MathmlChild pad() {
    mml::MathNode padNode(mml::MathNodeType::Mtd, {});
    padNode.setAttribute(u"width", u"50%");
    return mml::MathmlChild{std::move(padNode)};
}

std::expected<mml::MathmlChild, ParseError> tagMathmlBuilder(const Node &node,
                                                             const TexOptions &options) {
    const TagNode &group = *nodeAs<TagNode>(&node);
    auto bodyRow = mml::buildExpressionRow(group.body, options);
    if (!bodyRow.has_value()) return std::unexpected(bodyRow.error());
    auto tagRow = mml::buildExpressionRow(group.tag, options);
    if (!tagRow.has_value()) return std::unexpected(tagRow.error());

    mml::MathNode cellBody(mml::MathNodeType::Mtd, {std::move(*bodyRow)});
    mml::MathNode cellTag(mml::MathNodeType::Mtd, {std::move(*tagRow)});
    mml::MathNode row(mml::MathNodeType::Mtr, {pad(), mml::MathmlChild{std::move(cellBody)}, pad(),
                                               mml::MathmlChild{std::move(cellTag)}});
    mml::MathNode table(mml::MathNodeType::Mtable, {mml::MathmlChild{std::move(row)}});
    table.setAttribute(u"width", u"100%");
    return mml::MathmlChild{std::move(table)};
}

}  // namespace

void registerTag(Registry &registry) {
    registry.defineFunctionBuilders(NodeKind::Tag, MathmlBuilder{tagMathmlBuilder});
}

}  // namespace quicktex

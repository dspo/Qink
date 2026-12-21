#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/symbolsOp.ts（MIT，见 LICENSE）：atom 符号节点的
// builders。htmlBuilder 不移植（HTML 路径不在范围）。
//
// atom 解析节点由 Parser 从 src/symbols.js 的原子族 Group（bin / rel /
// open / close / punct / inner）生成；本文件只登记 builders（上游亦无
// handler）。MathML 侧类型一律经 mml:: 别名引用（quicktex::MathmlChild /
// TextNode 等名字已被 QuickTex.h / Nodes.h 占用）。

#include <expected>
#include <optional>
#include <utility>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

std::expected<mml::MathmlChild, ParseError> atomMathmlBuilder(const Node &node,
                                                              const TexOptions &options) {
    const AtomNode &group = *nodeAs<AtomNode>(&node);
    // 上游这里 makeText 不传 options。
    mml::MathNode result(mml::MathNodeType::Mo, {mml::makeText(group.text, group.mode, nullptr)});
    if (group.family == AtomFamily::Bin) {
        const std::optional<Text> variant = mml::getVariant(group, options);
        if (variant == Text(u"bold-italic")) {
            result.setAttribute(u"mathvariant", *variant);
        }
    } else if (group.family == AtomFamily::Punct) {
        result.setAttribute(u"separator", u"true");
    } else if (group.family == AtomFamily::Open || group.family == AtomFamily::Close) {
        // 这里造的分隔符不应纵向拉伸（纵向拉伸版见 delimsizing）。
        result.setAttribute(u"stretchy", u"false");
    }
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerSymbolsOp(Registry &registry) {
    registry.defineFunctionBuilders(NodeKind::Atom, MathmlBuilder{atomMathmlBuilder});
}

}  // namespace quicktex

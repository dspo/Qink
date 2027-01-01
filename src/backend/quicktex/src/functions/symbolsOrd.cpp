#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/symbolsOrd.ts（MIT，见 LICENSE）：mathord / textord
// 符号节点的 builders。htmlBuilder 不移植（HTML 路径不在范围）。
//
// "mathord" 与 "textord" 解析节点由 Parser 从 src/symbols.js 的符号 Group
// 生成；本文件只经 defineFunctionBuilders 登记 builders（上游亦无 handler）。
// 注意 quicktex::MathmlChild / TextNode 等名字已被 QuickTex.h / Nodes.h 占用，
// MathML 侧类型一律经 mml:: 别名引用。

#include <algorithm>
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

// 上游 defaultVariant：{"mi": "italic", "mn": "normal", "mtext": "normal"}；
// 其余类型取 undefined（这里以 nullopt 表达）。
std::optional<Text> defaultVariantOf(const mml::MathNodeType type) {
    switch (type) {
        case mml::MathNodeType::Mi:
            return Text(u"italic");
        case mml::MathNodeType::Mn:
        case mml::MathNodeType::Mtext:
            return Text(u"normal");
        default:
            return std::nullopt;
    }
}

// 上游 /[0-9]/.test(text)：任一码元为 ASCII 数字即真。
bool containsAsciiDigit(const TextView text) { return std::ranges::any_of(text, isAsciiDigit); }

std::expected<mml::MathmlChild, ParseError> mathordMathmlBuilder(const Node &node,
                                                                 const TexOptions &options) {
    const MathOrdNode &group = *nodeAs<MathOrdNode>(&node);
    mml::MathNode result(mml::MathNodeType::Mi, {mml::makeText(group.text, group.mode, &options)});
    const Text variant = mml::getVariant(group, options).value_or(Text(u"italic"));
    if (variant != defaultVariantOf(result.type)) {
        result.setAttribute(u"mathvariant", variant);
    }
    return mml::MathmlChild{std::move(result)};
}

std::expected<mml::MathmlChild, ParseError> textordMathmlBuilder(const Node &node,
                                                                 const TexOptions &options) {
    const TextOrdNode &group = *nodeAs<TextOrdNode>(&node);
    mml::MathmlChild text = mml::makeText(group.text, group.mode, &options);
    const Text variant = mml::getVariant(group, options).value_or(Text(u"normal"));

    mml::MathNodeType type = mml::MathNodeType::Mi;
    if (group.mode == Mode::Textual) {
        type = mml::MathNodeType::Mtext;
    } else if (containsAsciiDigit(group.text)) {
        type = mml::MathNodeType::Mn;
    } else if (group.text == u"\\prime") {
        type = mml::MathNodeType::Mo;
    }
    mml::MathNode result(type, {std::move(text)});
    if (variant != defaultVariantOf(result.type)) {
        result.setAttribute(u"mathvariant", variant);
    }
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerSymbolsOrd(Registry &registry) {
    registry.defineFunctionBuilders(NodeKind::Mathord, MathmlBuilder{mathordMathmlBuilder});
    registry.defineFunctionBuilders(NodeKind::Textord, MathmlBuilder{textordMathmlBuilder});
}

}  // namespace quicktex

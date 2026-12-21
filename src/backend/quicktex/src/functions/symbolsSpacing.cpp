#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/symbolsSpacing.ts（MIT，见 LICENSE）：spacing 符号
// 节点的 builders。htmlBuilder 不移植（HTML 路径不在范围）；cssSpace /
// regularSpace 的 className 只服务 HTML 侧，同样不移植。
//
// "spacing" 解析节点由 Parser 从 src/symbols.js 的 spacing Group 生成；本
// 文件只登记 builders（上游亦无 handler）。MathML 侧类型一律经 mml:: 别名
// 引用（quicktex::MathmlChild / TextNode 等名字已被 QuickTex.h / Nodes.h
// 占用）。

#include <algorithm>
#include <array>
#include <expected>
#include <span>
#include <utility>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 cssSpace：CSS 类表达、MathML 侧直接忽略的空白命令。
constexpr std::array<TextView, 2> kCssSpace{u"\\nobreak", u"\\allowbreak"};

// 上游 regularSpace：按常规空格字符处理的空白命令（上游值里的 className
// 仅 HTML 侧使用）。
constexpr std::array<TextView, 5> kRegularSpace{u" ", u"\\ ", u"~", u"\\space", u"\\nobreakspace"};

bool contains(const std::span<const TextView> table, const TextView text) {
    return std::ranges::any_of(table, [text](const TextView entry) { return entry == text; });
}

std::expected<mml::MathmlChild, ParseError> spacingMathmlBuilder(const Node &node,
                                                                 const TexOptions & /*options*/) {
    const SpacingNode &group = *nodeAs<SpacingNode>(&node);
    if (contains(kRegularSpace, group.text)) {
        return mml::MathmlChild{mml::MathNode(mml::MathNodeType::Mtext,
                                              {mml::MathmlChild{mml::TextNode{Text(u"\u00a0")}}})};
    }
    if (contains(kCssSpace, group.text)) {
        // CSS 侧空白（\nobreak、\allowbreak）在 MathML 里输出空 <mspace/>。
        return mml::MathmlChild{mml::MathNode(mml::MathNodeType::Mspace)};
    }
    // 上游 throw new ParseError(`Unknown type of space "${group.text}"`)。
    Text message = u"Unknown type of space \"";
    message += group.text;
    message += u"\"";
    return std::unexpected(makeError(message));
}

}  // namespace

void registerSymbolsSpacing(Registry &registry) {
    registry.defineFunctionBuilders(NodeKind::Spacing, MathmlBuilder{spacingMathmlBuilder});
}

}  // namespace quicktex

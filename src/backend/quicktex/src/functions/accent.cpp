#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/accent.ts（MIT，见 LICENSE）：accent 函数与
// accent 节点的 MathML builder。htmlBuilder（TeXbook pg.443 rule 12 的
// 排版与 SVG accent）不移植，HTML 路径不在范围。
//
// 本文件同时服务两条 accent 来源：
// 1. 这里注册的 accent 函数（\hat、\widehat、\overrightarrow …）经 handler
//    生成 AccentNode；
// 2. Parser::parseSymbol 把组合记号输入（如 "é" 的组合变音符）直接变换为
//    AccentNode（label 为对应文本口音命令，isStretchy=false、isShifty=true），
//    经本文件为 NodeKind::Accent 登记的 mathmlBuilder 构建。
//
// MathML 侧类型一律经 mml:: 别名引用（quicktex::TextNode 等名字已被
// Nodes.h 占用）。可伸缩记号的 stretchyMathML 见 src/Stretchy.h。

#include <algorithm>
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

// ---- accent handler / mathmlBuilder ----

// 上游 NON_STRETCHY_ACCENT_REGEX：\\acute|\\grave|\\ddot|\\tilde|\\bar|
// \\breve|\\check|\\hat|\\vec|\\dot|\\mathring（无锚定）——对 funcName 的
// 子串检测，逐名字等价改写为显式子串扫描。
constexpr std::u16string_view kNonStretchyAccentNames[] = {
    u"\\acute", u"\\grave", u"\\ddot", u"\\tilde", u"\\bar",      u"\\breve",
    u"\\check", u"\\hat",   u"\\vec",  u"\\dot",   u"\\mathring",
};

bool isNonStretchyAccentName(const TextView funcName) {
    return std::ranges::any_of(kNonStretchyAccentNames, [funcName](const TextView needle) {
        return funcName.contains(needle);
    });
}

std::expected<NodePtr, ParseError> accentHandler(FunctionContext &context, NodeList &args,
                                                 std::vector<NodePtr> &optArgs) {
    static_cast<void>(optArgs);
    NodePtr base = normalizeArgument(std::move(args[0]));

    const bool isStretchy = !isNonStretchyAccentName(context.funcName);
    const bool isShifty = !isStretchy || context.funcName == u"\\widehat" ||
                          context.funcName == u"\\widetilde" || context.funcName == u"\\widecheck";

    auto node = std::make_unique<AccentNode>();
    node->kind = AccentNode::kKind;
    node->mode = context.parser->mode;
    node->label = context.funcName;
    node->isStretchy = isStretchy;
    node->isShifty = isShifty;
    node->base = std::move(base);
    return node;
}

// 文本口音命令（\' \" \= …）：math 模式下 handleStrict 报
// "mathVsTextAccents" 告警——strict 固定 "ignore" 时无副作用，告警分支
// 不移植（README「错误与位置」），只剩 mode 切换。
std::expected<NodePtr, ParseError> textAccentHandler(FunctionContext &context, NodeList &args,
                                                     std::vector<NodePtr> &optArgs) {
    static_cast<void>(optArgs);
    Mode mode = context.parser->mode;

    if (mode == Mode::Math) {
        mode = Mode::Textual;
    }

    auto node = std::make_unique<AccentNode>();
    node->kind = AccentNode::kKind;
    node->mode = mode;
    node->label = context.funcName;
    node->isStretchy = false;
    node->isShifty = true;
    node->base = std::move(args[0]);
    return node;
}

std::expected<mml::MathmlChild, ParseError> accentMathmlBuilder(const Node &node,
                                                                const TexOptions &options) {
    const AccentNode &group = *nodeAs<AccentNode>(&node);
    // isStretchy 上游恒有值；optional 缺省按 JS falsy 处理。
    mml::MathmlChild accentNode =
        group.isStretchy.value_or(false)
            ? mml::MathmlChild{mml::stretchyMathml(group.label)}
            : mml::MathmlChild{mml::MathNode(mml::MathNodeType::Mo,
                                             {mml::makeText(group.label, group.mode, nullptr)})};

    mml::MathmlChild base;
    if (auto result = mml::buildGroup(group.base.get(), options)) {
        base = std::move(*result);
    } else {
        return std::unexpected(result.error());
    }

    mml::MathNode result(mml::MathNodeType::Mover, {std::move(base), std::move(accentNode)});
    result.setAttribute(u"accent", u"true");
    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerAccent(Registry &registry) {
    // Accents
    registry.defineFunction(
        FunctionSpec{.type = NodeKind::Accent, .numArgs = 1, .handler = accentHandler},
        FunctionBuilders{accentMathmlBuilder},
        {Text(u"\\acute"),
         Text(u"\\grave"),
         Text(u"\\ddot"),
         Text(u"\\tilde"),
         Text(u"\\bar"),
         Text(u"\\breve"),
         Text(u"\\check"),
         Text(u"\\hat"),
         Text(u"\\vec"),
         Text(u"\\dot"),
         Text(u"\\mathring"),
         Text(u"\\widecheck"),
         Text(u"\\widehat"),
         Text(u"\\widetilde"),
         Text(u"\\overrightarrow"),
         Text(u"\\overleftarrow"),
         Text(u"\\Overrightarrow"),
         Text(u"\\overleftrightarrow"),
         Text(u"\\overgroup"),
         Text(u"\\overlinesegment"),
         Text(u"\\overleftharpoon"),
         Text(u"\\overrightharpoon")});

    // Text-mode accents。上游此处未给 mathmlBuilder，但 "accent" 的 builder
    // 已由上一处 defineFunction 登记；C++ Registry::defineFunction 会按 type
    // 覆写 builder，这里传同一 builder 以保持上游注册完成后的最终状态。
    registry.defineFunction(FunctionSpec{.type = NodeKind::Accent,
                                         .numArgs = 1,
                                         .argTypes = std::vector<ArgType>{ArgType::Primitive},
                                         .allowedInText = true,
                                         .allowedInMath = true,
                                         .handler = textAccentHandler},
                            FunctionBuilders{accentMathmlBuilder},
                            {Text(u"\\'"), Text(u"\\`"), Text(u"\\^"), Text(u"\\~"), Text(u"\\="),
                             Text(u"\\u"), Text(u"\\."), Text(u"\\\""), Text(u"\\c"), Text(u"\\r"),
                             Text(u"\\H"), Text(u"\\v"), Text(u"\\textcircled")});
}

}  // namespace quicktex

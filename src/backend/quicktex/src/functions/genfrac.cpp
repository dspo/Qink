#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/genfrac.ts（MIT，见 LICENSE）：分式与二项式系数、
// 中缀广义分式（\over 家族）与 \genfrac / \above。htmlBuilder（TeXbook
// Rule 15 的 HTML 布局）不移植；mathmlBuilder 与 handler 全量照搬。
// 上游文件里的 defineMacro（\dfrac 等）不在本文件范围（已入宏表）。
//
// MathML 侧类型一律经 mml:: 别名引用（quicktex::MathmlChild 等名字已被
// QuickTex.h 占用）。

#include <array>
#include <cmath>
#include <expected>
#include <memory>
#include <optional>
#include <utility>
#include <vector>

#include "quicktex/src/Nodes.h"
#include "quicktex/src/Options.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"
#include "quicktex/src/Units.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

namespace mml = quicktex::mathml;

// 上游 stylArray[Number(text)]：越界 / NaN / 非整数下标取 undefined（无样式包装）。
// Number(text) 走 Text.* 共享的 ECMAScript `Number(string)` 语义。
constexpr std::array<TextView, 4> kStylArray{u"display", u"text", u"script", u"scriptscript"};

std::optional<StyleStr> styleFromOrdinalText(const TextView text) {
    const double value = jsStringToNumber(text);
    if (std::isnan(value) || value != std::floor(value) || value < 0 ||
        value >= static_cast<double>(kStylArray.size())) {
        return std::nullopt;
    }
    const int index = static_cast<int>(value);
    const TextView styl = kStylArray[static_cast<std::size_t>(index)];
    if (styl == u"display") return StyleStr::Display;
    if (styl == u"text") return StyleStr::Textual;
    if (styl == u"script") return StyleStr::Script;
    return StyleStr::ScriptScript;
}

// 上游 wrapWithStyle：有样式串时把 genfrac 节点包进 styling 节点。
NodePtr wrapWithStyle(NodePtr frac, const std::optional<StyleStr> style) {
    if (!style.has_value()) {
        return frac;
    }
    auto wrapper = std::make_unique<StylingNode>();
    wrapper->kind = StylingNode::kKind;
    wrapper->mode = frac->mode;
    wrapper->style = *style;
    wrapper->body.push_back(std::move(frac));
    return wrapper;
}

// 上游 delimFromValue："." 与空串 → null（无定界符）。
std::optional<Text> delimFromValue(const TextView delimString) {
    if (delimString.empty() || delimString == u".") {
        return std::nullopt;
    }
    return Text(delimString);
}

// 上游 group.leftDelim.replace("\\", "")：只去掉第一处反斜杠（"\{" → "{"）。
Text stripBackslash(const Text &delim) {
    Text out = delim;
    const std::size_t position = out.find(u'\\');
    if (position != Text::npos) {
        out.erase(position, 1);
    }
    return out;
}

// ---- handlers ----

// \cfrac \dfrac \frac \tfrac \dbinom \binom \tbinom \\atopfrac \\bracefrac
// \\brackfrac（numArgs 2, allowedInArgument）。
std::expected<NodePtr, ParseError> genfracFracHandler(FunctionContext &context, NodeList &args,
                                                      std::vector<NodePtr> & /*optArgs*/) {
    const Text &funcName = context.funcName;
    bool hasBarLine = false;
    std::optional<Text> leftDelim;
    std::optional<Text> rightDelim;

    if (funcName == u"\\cfrac" || funcName == u"\\dfrac" || funcName == u"\\frac" ||
        funcName == u"\\tfrac") {
        hasBarLine = true;
    } else if (funcName == u"\\\\atopfrac") {
        hasBarLine = false;
    } else if (funcName == u"\\dbinom" || funcName == u"\\binom" || funcName == u"\\tbinom") {
        hasBarLine = false;
        leftDelim = Text(u"(");
        rightDelim = Text(u")");
    } else if (funcName == u"\\\\bracefrac") {
        hasBarLine = false;
        leftDelim = Text(u"\\{");
        rightDelim = Text(u"\\}");
    } else if (funcName == u"\\\\brackfrac") {
        hasBarLine = false;
        leftDelim = Text(u"[");
        rightDelim = Text(u"]");
    } else {
        // 上游 throw new Error("Unrecognized genfrac command")：names 之外不可达。
        return std::unexpected(makeError(u"Unrecognized genfrac command"));
    }

    const bool continued = funcName == u"\\cfrac";
    std::optional<StyleStr> style;
    if (continued || funcName.starts_with(u"\\d")) {
        style = StyleStr::Display;
    } else if (funcName.starts_with(u"\\t")) {
        style = StyleStr::Textual;
    }

    auto group = std::make_unique<GenfracNode>();
    group->kind = GenfracNode::kKind;
    group->mode = context.parser->mode;
    group->continued = continued;
    group->numer = std::move(args[0]);
    group->denom = std::move(args[1]);
    group->hasBarLine = hasBarLine;
    group->leftDelim = std::move(leftDelim);
    group->rightDelim = std::move(rightDelim);
    return wrapWithStyle(std::move(group), style);
}

// 中缀广义分式 \over \choose \atop \brace \brack（numArgs 0, infix）。
std::expected<NodePtr, ParseError> genfracInfixHandler(FunctionContext &context,
                                                       NodeList & /*args*/,
                                                       std::vector<NodePtr> & /*optArgs*/) {
    const Text &funcName = context.funcName;
    Text replaceWith;
    if (funcName == u"\\over") {
        replaceWith = u"\\frac";
    } else if (funcName == u"\\choose") {
        replaceWith = u"\\binom";
    } else if (funcName == u"\\atop") {
        replaceWith = u"\\\\atopfrac";
    } else if (funcName == u"\\brace") {
        replaceWith = u"\\\\bracefrac";
    } else if (funcName == u"\\brack") {
        replaceWith = u"\\\\brackfrac";
    } else {
        // 上游 throw new Error("Unrecognized infix genfrac command")：不可达。
        return std::unexpected(makeError(u"Unrecognized infix genfrac command"));
    }
    auto node = std::make_unique<InfixNode>();
    node->kind = InfixNode::kKind;
    node->mode = context.parser->mode;
    node->replaceWith = std::move(replaceWith);
    node->token = context.token;
    return node;
}

// \genfrac（numArgs 6, allowedInArgument, argTypes [math math size text math math]）。
std::expected<NodePtr, ParseError> genfracGenfracHandler(FunctionContext &context, NodeList &args,
                                                         std::vector<NodePtr> & /*optArgs*/) {
    NodePtr numer = std::move(args[4]);
    NodePtr denom = std::move(args[5]);

    // 从参数节点里取出想要的定界符。
    NodePtr leftNode = normalizeArgument(std::move(args[0]));
    std::optional<Text> leftDelim;
    if (const AtomNode *leftAtom = nodeAs<AtomNode>(leftNode.get());
        leftAtom != nullptr && leftAtom->family == AtomFamily::Open) {
        leftDelim = delimFromValue(leftAtom->text);
    }
    NodePtr rightNode = normalizeArgument(std::move(args[1]));
    std::optional<Text> rightDelim;
    if (const AtomNode *rightAtom = nodeAs<AtomNode>(rightNode.get());
        rightAtom != nullptr && rightAtom->family == AtomFamily::Close) {
        rightDelim = delimFromValue(rightAtom->text);
    }

    const SizeNode *barNode = nodeAs<SizeNode>(args[2].get());
    if (barNode == nullptr) {
        return std::unexpected(expectedTypeError(args[2].get(), u"size"));
    }
    bool hasBarLine = false;
    std::optional<Measurement> barSize;
    if (barNode->isBlank) {
        // \genfrac 与 \above 不同：空 size 组表示用标准杆粗。
        hasBarLine = true;
    } else {
        barSize = barNode->value;
        hasBarLine = barSize->number > 0;
    }

    // 判定 displaystyle / textstyle 等。
    std::optional<StyleStr> size;
    Node *styl = args[3].get();
    if (const OrdgroupNode *stylGroup = nodeAs<OrdgroupNode>(styl)) {
        if (!stylGroup->body.empty()) {
            const TextOrdNode *textOrd = nodeAs<TextOrdNode>(stylGroup->body.front().get());
            if (textOrd == nullptr) {
                return std::unexpected(
                    expectedTypeError(stylGroup->body.front().get(), u"textord"));
            }
            size = styleFromOrdinalText(textOrd->text);
        }
    } else {
        const TextOrdNode *stylOrd = nodeAs<TextOrdNode>(styl);
        if (stylOrd == nullptr) {
            return std::unexpected(expectedTypeError(styl, u"textord"));
        }
        size = styleFromOrdinalText(stylOrd->text);
    }

    auto group = std::make_unique<GenfracNode>();
    group->kind = GenfracNode::kKind;
    group->mode = context.parser->mode;
    group->continued = false;
    group->numer = std::move(numer);
    group->denom = std::move(denom);
    group->hasBarLine = hasBarLine;
    group->barSize = std::move(barSize);
    group->leftDelim = std::move(leftDelim);
    group->rightDelim = std::move(rightDelim);
    return wrapWithStyle(std::move(group), size);
}

// 中缀 \above（numArgs 1, argTypes [size], infix）：带杆粗的中缀分式。
std::expected<NodePtr, ParseError> genfracAboveHandler(FunctionContext &context, NodeList &args,
                                                       std::vector<NodePtr> & /*optArgs*/) {
    const SizeNode *sizeNode = nodeAs<SizeNode>(args[0].get());
    if (sizeNode == nullptr) {
        return std::unexpected(expectedTypeError(args[0].get(), u"size"));
    }
    auto node = std::make_unique<InfixNode>();
    node->kind = InfixNode::kKind;
    node->mode = context.parser->mode;
    node->replaceWith = u"\\\\abovefrac";
    node->size = sizeNode->value;
    node->token = context.token;
    return node;
}

// \\abovefrac（numArgs 3, argTypes [math size math]）：handleInfixNodes 以
// [numer, infix 节点, denom] 调用。
std::expected<NodePtr, ParseError> genfracAbovefracHandler(FunctionContext &context, NodeList &args,
                                                           std::vector<NodePtr> & /*optArgs*/) {
    NodePtr numer = std::move(args[0]);
    const InfixNode *infix = nodeAs<InfixNode>(args[1].get());
    if (infix == nullptr) {
        return std::unexpected(expectedTypeError(args[1].get(), u"infix"));
    }
    const std::optional<Measurement> &barSize = infix->size;

    if (!barSize.has_value()) {
        // 上游 throw new Error(`\\abovefrac expected size, but got ${String(barSize)}`)；
        // \above 恒带 size，不可达；文案按 String(undefined) = "undefined" 保留。
        return std::unexpected(makeError(u"\\\\abovefrac expected size, but got undefined"));
    }

    NodePtr denom = std::move(args[2]);

    const bool hasBarLine = barSize->number > 0;
    auto group = std::make_unique<GenfracNode>();
    group->kind = GenfracNode::kKind;
    group->mode = context.parser->mode;
    group->continued = false;
    group->numer = std::move(numer);
    group->denom = std::move(denom);
    group->hasBarLine = hasBarLine;
    group->barSize = barSize;
    group->leftDelim = std::nullopt;
    group->rightDelim = std::nullopt;
    return group;
}

// ---- mathmlBuilder ----

std::expected<mml::MathmlChild, ParseError> genfracMathmlBuilder(const Node &node,
                                                                 const TexOptions &options) {
    const GenfracNode &group = *nodeAs<GenfracNode>(&node);
    std::expected<mml::MathmlChild, ParseError> numer = mml::buildGroup(*group.numer, options);
    if (!numer.has_value()) return std::unexpected(numer.error());
    std::expected<mml::MathmlChild, ParseError> denom = mml::buildGroup(*group.denom, options);
    if (!denom.has_value()) return std::unexpected(denom.error());

    mml::MathNode frac(mml::MathNodeType::Mfrac, {std::move(*numer), std::move(*denom)});

    if (!group.hasBarLine) {
        frac.setAttribute(u"linethickness", u"0px");
    } else if (group.barSize.has_value()) {
        std::expected<double, ParseError> ruleWidth = calculateSize(*group.barSize, options);
        if (!ruleWidth.has_value()) return std::unexpected(ruleWidth.error());
        frac.setAttribute(u"linethickness", makeEm(*ruleWidth));
    }

    if (group.leftDelim.has_value() || group.rightDelim.has_value()) {
        std::vector<mml::MathmlChild> withDelims;

        if (group.leftDelim.has_value()) {
            mml::MathNode leftOp(
                mml::MathNodeType::Mo,
                {mml::MathmlChild{mml::TextNode{stripBackslash(*group.leftDelim)}}});
            leftOp.setAttribute(u"fence", u"true");
            withDelims.push_back(mml::MathmlChild{std::move(leftOp)});
        }

        withDelims.push_back(mml::MathmlChild{std::move(frac)});

        if (group.rightDelim.has_value()) {
            mml::MathNode rightOp(
                mml::MathNodeType::Mo,
                {mml::MathmlChild{mml::TextNode{stripBackslash(*group.rightDelim)}}});
            rightOp.setAttribute(u"fence", u"true");
            withDelims.push_back(mml::MathmlChild{std::move(rightOp)});
        }

        return mml::makeRow(std::move(withDelims));
    }

    return mml::MathmlChild{std::move(frac)};
}

}  // namespace

void registerGenfrac(Registry &registry) {
    FunctionSpec fracSpec;
    fracSpec.type = NodeKind::Genfrac;
    fracSpec.numArgs = 2;
    fracSpec.allowedInArgument = true;
    fracSpec.handler = genfracFracHandler;
    registry.defineFunction(
        std::move(fracSpec), FunctionBuilders{genfracMathmlBuilder},
        {Text(u"\\cfrac"), Text(u"\\dfrac"), Text(u"\\frac"), Text(u"\\tfrac"), Text(u"\\dbinom"),
         Text(u"\\binom"), Text(u"\\tbinom"), Text(u"\\\\atopfrac"), Text(u"\\\\bracefrac"),
         Text(u"\\\\brackfrac")});

    FunctionSpec infixSpec;
    infixSpec.type = NodeKind::Infix;
    infixSpec.numArgs = 0;
    infixSpec.infix = true;
    infixSpec.handler = genfracInfixHandler;
    registry.defineFunction(
        std::move(infixSpec), FunctionBuilders{},
        {Text(u"\\over"), Text(u"\\choose"), Text(u"\\atop"), Text(u"\\brace"), Text(u"\\brack")});

    FunctionSpec genfracSpec;
    genfracSpec.type = NodeKind::Genfrac;
    genfracSpec.numArgs = 6;
    genfracSpec.allowedInArgument = true;
    genfracSpec.argTypes = std::vector<ArgType>{ArgType::Math,    ArgType::Math, ArgType::Size,
                                                ArgType::Textual, ArgType::Math, ArgType::Math};
    genfracSpec.handler = genfracGenfracHandler;
    registry.defineFunction(std::move(genfracSpec), FunctionBuilders{genfracMathmlBuilder},
                            {Text(u"\\genfrac")});

    FunctionSpec aboveSpec;
    aboveSpec.type = NodeKind::Infix;
    aboveSpec.numArgs = 1;
    aboveSpec.argTypes = std::vector<ArgType>{ArgType::Size};
    aboveSpec.infix = true;
    aboveSpec.handler = genfracAboveHandler;
    registry.defineFunction(std::move(aboveSpec), FunctionBuilders{}, {Text(u"\\above")});

    FunctionSpec abovefracSpec;
    abovefracSpec.type = NodeKind::Genfrac;
    abovefracSpec.numArgs = 3;
    abovefracSpec.argTypes = std::vector<ArgType>{ArgType::Math, ArgType::Size, ArgType::Math};
    abovefracSpec.handler = genfracAbovefracHandler;
    registry.defineFunction(std::move(abovefracSpec), FunctionBuilders{genfracMathmlBuilder},
                            {Text(u"\\\\abovefrac")});
}

}  // namespace quicktex

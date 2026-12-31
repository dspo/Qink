#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/text.ts（MIT，见 LICENSE）：\text 与文本字体切换
// （\textrm \textsf \texttt \textnormal \textbf \textmd \textit \textup
// \emph）。htmlBuilder 不移植（HTML 路径不在范围）。

#include <expected>
#include <memory>
#include <optional>
#include <utility>
#include <vector>

#include "quicktex/src/Function.h"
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

// 上游 textFontFamilies：font 命令 → TextFont（\text 无字体，即 undefined）。
std::optional<Text> textFontFamily(const TextView font) {
    if (font == u"\\textrm" || font == u"\\textnormal") return Text(u"textrm");
    if (font == u"\\textsf") return Text(u"textsf");
    if (font == u"\\texttt") return Text(u"texttt");
    return std::nullopt;
}

// 上游 textFontWeights。
std::optional<Text> textFontWeight(const TextView font) {
    if (font == u"\\textbf") return Text(u"textbf");
    if (font == u"\\textmd") return Text(u"textmd");
    return std::nullopt;
}

// 上游 textFontShapes。
std::optional<Text> textFontShape(const TextView font) {
    if (font == u"\\textit") return Text(u"textit");
    if (font == u"\\textup") return Text(u"textup");
    return std::nullopt;
}

// 上游 optionsWithFont：判断参数是字体族、字重还是字形；\emph 切换斜体。
TexOptions optionsWithFont(const TextNode &group, const TexOptions &options) {
    if (!group.font.has_value()) return options;
    const TextView font = *group.font;
    if (const std::optional<Text> family = textFontFamily(font); family.has_value()) {
        return options.withTextFontFamily(*family);
    }
    if (const std::optional<Text> weight = textFontWeight(font); weight.has_value()) {
        return options.withTextFontWeight(*weight);
    }
    if (font == u"\\emph") {
        return options.fontShape == u"textit" ? options.withTextFontShape(Text(u"textup"))
                                              : options.withTextFontShape(Text(u"textit"));
    }
    // \textit / \textup 有字形；\text（及其它未登记名）上游取 undefined——
    // 内核里以空 Text 表达「无」。
    return options.withTextFontShape(textFontShape(font).value_or(Text()));
}

// numArgs 1、argTypes ["text"]、allowedInArgument、allowedInText、handler 与
// mathmlBuilder。
std::expected<NodePtr, ParseError> textHandler(FunctionContext &context, NodeList &args,
                                               std::vector<NodePtr> &) {
    auto node = std::make_unique<TextNode>();
    node->kind = TextNode::kKind;
    node->mode = context.parser->mode;
    node->body = ordargument(std::move(args[0]));
    node->font = context.funcName;
    return node;
}

std::expected<mml::MathmlChild, ParseError> textMathmlBuilder(const Node &node,
                                                              const TexOptions &options) {
    const TextNode &group = *nodeAs<TextNode>(&node);
    return mml::buildExpressionRow(group.body, optionsWithFont(group, options));
}

}  // namespace

void registerText(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Textual;
    spec.numArgs = 1;
    spec.argTypes = std::vector<ArgType>{ArgType::Textual};
    spec.allowedInArgument = true;
    spec.allowedInText = true;
    spec.handler = textHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{textMathmlBuilder},
                            {Text(u"\\text"), Text(u"\\textrm"), Text(u"\\textsf"),
                             Text(u"\\texttt"), Text(u"\\textnormal"),
                             // Font weights
                             Text(u"\\textbf"), Text(u"\\textmd"),
                             // Font shapes
                             Text(u"\\textit"), Text(u"\\textup"), Text(u"\\emph")});
}

}  // namespace quicktex

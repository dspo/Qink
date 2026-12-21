#include "quicktex/QuickTex.h"

// 移植自上游 katex.ts 的 renderToString 与 buildTree.ts 的 output === "mathml"
// 分支（README 的对应关系表）：parseTree → buildMathML(isMathMLOnly=true) →
// makeSpan(["katex"], [math]).toMarkup()（buildMathML.ts 对 isMathMLOnly 的
// 包装，与真实输出逐字节核对过）。

#include <memory>
#include <utility>

#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/mathml/BuildMathML.h"
#include "quicktex/src/mathml/MathMLTree.h"

namespace quicktex {

namespace {

// parseTree → <math> 元素（上游 buildTree 的 mathml 分支共通前段）。
std::expected<mathml::MathNode, ParseError> buildMathMarkup(const std::string_view texUtf8,
                                                            const Options &options) {
    // API 边界 UTF-8 → 内核 UTF-16。
    std::expected<Text, ParseError> text = utf8ToText(texUtf8);
    if (!text.has_value()) return std::unexpected(text.error());

    Settings settings;
    settings.displayMode = options.displayMode;
    std::expected<NodeList, ParseError> tree = parseTree(*text, settings);
    if (!tree.has_value()) return std::unexpected(tree.error());

    // 上游 buildTree 的 optionsFromSettings。
    const TexOptions texOptions =
        TexOptions::fromSettings(options.displayMode, settings.maxSize, settings.minRuleThickness);
    return mathml::buildMathML(*tree, *text, texOptions, options.displayMode,
                               /*isMathMLOnly=*/true);
}

}  // namespace

std::expected<MathmlElement, ParseError> renderToTree(const std::string_view texUtf8,
                                                      const Options &options) {
    std::expected<mathml::MathNode, ParseError> math = buildMathMarkup(texUtf8, options);
    if (!math.has_value()) return std::unexpected(math.error());
    return mathml::toMathmlElement(*math);
}

std::expected<std::string, ParseError> renderToMarkup(const std::string_view texUtf8,
                                                      const Options &options) {
    std::expected<mathml::MathNode, ParseError> math = buildMathMarkup(texUtf8, options);
    if (!math.has_value()) return std::unexpected(math.error());

    // 上游 buildMathML 尾部的 makeSpan(["katex"], [math]).toMarkup()
    //（Span 无 style/attributes，输出恰为 <span class="katex">…</span>）。
    Text markup = u"<span class=\"katex\">";
    markup += math->toMarkup();
    markup += u"</span>";
    return textToUtf8(markup);
}

}  // namespace quicktex

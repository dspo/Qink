#include "quicktex/src/mathml/BuildMathML.h"

// 移植自上游 buildMathML.ts（MIT，见 LICENSE）：解析树 → MathML 树。
// 本路径上游还从 buildCommon.ts 取 fontMap（getVariant 用）、从
// fontMetrics.ts 取 getCharacterMetrics、从 symbols.ts 取符号表与
// ligatures——分别对应本仓 FontMetrics.h / Symbols.h 的既有移植；
// makeSpan 只用于上游外层 <span> 包装，由 QuickTex.cpp 胶水承担，不移植。

#include <cstdint>
#include <optional>
#include <utility>
#include <variant>
#include <vector>

#include "quicktex/src/FontMetrics.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Symbols.h"
#include "quicktex/src/functions/Registers.h"

namespace quicktex::mathml {

namespace {

// 上游 buildCommon.ts 的 fontMap：TeX 字体命令 → mathvariant 与字体名。
struct FontMapEntry {
    TextView font;
    TextView variant;
    TextView fontName;
};

constexpr FontMapEntry kFontMap[] = {
    // styles
    {u"mathbf", u"bold", u"Main-Bold"},
    {u"mathrm", u"normal", u"Main-Regular"},
    {u"textit", u"italic", u"Main-Italic"},
    {u"mathit", u"italic", u"Main-Italic"},
    {u"mathnormal", u"italic", u"Math-Italic"},
    {u"mathsfit", u"sans-serif-italic", u"SansSerif-Italic"},
    // families
    {u"mathbb", u"double-struck", u"AMS-Regular"},
    {u"mathcal", u"script", u"Caligraphic-Regular"},
    {u"mathfrak", u"fraktur", u"Fraktur-Regular"},
    {u"mathscr", u"script", u"Script-Regular"},
    {u"mathsf", u"sans-serif", u"SansSerif-Regular"},
    {u"mathtt", u"monospace", u"Typewriter-Regular"},
};

const FontMapEntry *findFontMapEntry(const TextView font) {
    for (const FontMapEntry &entry : kFontMap) {
        if (entry.font == font) return &entry;
    }
    return nullptr;
}

// 上游 mathFontVariants 的常量部分；函数型的只有 boldsymbol（按节点类型
// 区分，见 getVariant）。
struct MathFontVariantEntry {
    TextView font;
    TextView variant;
};

constexpr MathFontVariantEntry kMathFontVariants[] = {
    {u"mathit", u"italic"},        {u"mathbf", u"bold"},
    {u"mathbb", u"double-struck"}, {u"mathsfit", u"sans-serif-italic"},
    {u"mathfrak", u"fraktur"},     {u"mathscr", u"script"},
    {u"mathcal", u"script"},       {u"mathsf", u"sans-serif"},
    {u"mathtt", u"monospace"},
};

// 上游 noVariantSymbols。
bool isNoVariantSymbol(const TextView text) { return text == u"\\imath" || text == u"\\jmath"; }

// 上游 rowLikeTypes = {"mrow", "mtable"}。
bool isRowLikeType(const MathNodeType type) {
    return type == MathNodeType::Mrow || type == MathNodeType::Mtable;
}

// 上游 getAttribute(name) === value：属性缺失（undefined）不等于任何串。
bool attributeIs(const MathNode &node, const TextView name, const TextView value) {
    const std::optional<TextView> attribute = node.getAttribute(name);
    return attribute.has_value() && *attribute == value;
}

// 上游 isNumberPunctuation：<mi>.</mi> 或
// <mo separator="true" lspace="0em" rspace="0em">,</mo>。非 MathNode（上游
// DocumentFragment 等）返回 false。
bool isNumberPunctuation(const MathmlChild &child) {
    const MathNode *group = std::get_if<MathNode>(&child.value);
    if (group == nullptr || group->children.size() != 1) return false;
    const TextNode *text = std::get_if<TextNode>(&group->children.front().value);
    if (text == nullptr) return false;
    if (group->type == MathNodeType::Mi) return text->text == u".";
    if (group->type == MathNodeType::Mo) {
        return text->text == u"," && attributeIs(*group, u"separator", u"true") &&
               attributeIs(*group, u"lspace", u"0em") && attributeIs(*group, u"rspace", u"0em");
    }
    return false;
}

// 上游 group.type ∈ {"mo","mi","mn"}（\not 叠加分支用）。
bool isMoMiMn(const MathNodeType type) {
    return type == MathNodeType::Mo || type == MathNodeType::Mi || type == MathNodeType::Mn;
}

// 上游 children[0] instanceof TextNode 的可变视图；越界或非文本返回 nullptr。
TextNode *textChildAt(MathNode &node, std::size_t index) {
    if (index >= node.children.size()) return nullptr;
    return std::get_if<TextNode>(&node.children[index].value);
}

// children 头部拼接：into 的 children = 前缀 + 原有（上游
// node.children = [...other.children, ...node.children]）。前缀按值传入以
// 便移动（上游场景里旧 lastGroup 随 groups.pop() 一并丢弃）。
void prependChildren(std::vector<MathmlChild> prefix, MathmlChild *into) {
    MathNode *node = std::get_if<MathNode>(&into->value);
    if (node == nullptr) return;
    std::vector<MathmlChild> merged;
    merged.reserve(prefix.size() + node->children.size());
    for (MathmlChild &child : prefix) {
        merged.push_back(std::move(child));
    }
    for (MathmlChild &child : node->children) {
        merged.push_back(std::move(child));
    }
    node->children = std::move(merged);
}

// children 尾部拼接：into 的 children += suffix（上游
// lastGroup.children.push(...group.children)）。
void appendChildren(MathmlChild *into, std::vector<MathmlChild> suffix) {
    MathNode *node = std::get_if<MathNode>(&into->value);
    if (node == nullptr) return;
    for (MathmlChild &child : suffix) {
        node->children.push_back(std::move(child));
    }
}

}  // namespace

MathmlChild makeText(const Text text, const Mode mode, const TexOptions *options) {
    Text result = text;
    const tables::SymbolDef *def = findSymbol(mode, result);
    // 上游 options?.fontFamily?.slice(4, 6) === "tt"：恰为第 5–6 码元。
    const bool isMonospace =
        options != nullptr &&
        ((options->fontFamily.size() >= 6 && options->fontFamily.substr(4, 2) == u"tt") ||
         (options->font.size() >= 6 && options->font.substr(4, 2) == u"tt"));
    // 上游 text.charCodeAt(0) !== 0xD835：空串的 charCodeAt 是 NaN，判真。
    const bool isAstralMathAlphanumeric =
        !result.empty() && static_cast<std::uint16_t>(result.front()) == 0xD835;
    if (def != nullptr && !def->replace.empty() && !isAstralMathAlphanumeric &&
        !(isLigature(result) && isMonospace)) {
        result = def->replace;
    }
    return MathmlChild{TextNode{std::move(result)}};
}

MathmlChild makeRow(std::vector<MathmlChild> body) {
    if (body.size() == 1) {
        return std::move(body.front());
    }
    MathmlChild row;
    row.value = MathNode(MathNodeType::Mrow, std::move(body));
    return row;
}

std::optional<Text> getVariant(const SymbolNode &group, const TexOptions &options) {
    // 上游：\text… 字体说明符尽量映射到 MathML 的 mathvariant。
    if (group.mode == Mode::Textual) {
        if (options.fontFamily == u"texttt") return Text(u"monospace");
        if (options.fontFamily == u"textsf") {
            if (options.fontShape == u"textit" && options.fontWeight == u"textbf") {
                return Text(u"sans-serif-bold-italic");
            }
            if (options.fontShape == u"textit") return Text(u"sans-serif-italic");
            if (options.fontWeight == u"textbf") return Text(u"bold-sans-serif");
            return Text(u"sans-serif");
        }
        if (options.fontShape == u"textit" && options.fontWeight == u"textbf") {
            return Text(u"bold-italic");
        }
        if (options.fontShape == u"textit") return Text(u"italic");
        if (options.fontWeight == u"textbf") return Text(u"bold");
    }

    const Text &font = options.font;
    if (font.empty() || font == u"mathnormal") return std::nullopt;

    if (font == u"boldsymbol") {
        // 上游函数型变体：textord 取 bold，其余取 bold-italic。
        return group.kind == NodeKind::Textord ? Text(u"bold") : Text(u"bold-italic");
    }
    for (const MathFontVariantEntry &entry : kMathFontVariants) {
        if (entry.font == font) return Text(entry.variant);
    }

    Text text = group.text;
    if (isNoVariantSymbol(text)) return std::nullopt;

    if (const tables::SymbolDef *def = findSymbol(group.mode, text);
        def != nullptr && !def->replace.empty()) {
        text = def->replace;
    }

    if (const FontMapEntry *entry = findFontMapEntry(font);
        entry != nullptr && getCharacterMetrics(text, entry->fontName, group.mode) != nullptr) {
        return Text(entry->variant);
    }
    return std::nullopt;
}

std::expected<DocumentFragment, ParseError> buildExpression(const Registry &registry,
                                                            const NodeList &expression,
                                                            const TexOptions &options,
                                                            const bool isOrdgroup) {
    if (expression.size() == 1) {
        std::expected<MathmlChild, ParseError> group =
            buildGroup(registry, expression.front().get(), options);
        if (!group.has_value()) return std::unexpected(group.error());
        if (isOrdgroup) {
            // TeX 作者想把算子间距清零时，常把算子单独放进花括号。
            MathNode *node = std::get_if<MathNode>(&group->value);
            if (node != nullptr && node->type == MathNodeType::Mo) {
                node->setAttribute(u"lspace", u"0em");
                node->setAttribute(u"rspace", u"0em");
            }
        }
        DocumentFragment fragment;
        fragment.children.push_back(std::move(*group));
        return fragment;
    }

    // 上游 lastGroup 恒指向 groups 末元素（每轮 push 后同步），值语义下直接
    // 用 groups.back() 承担同一角色。
    std::vector<MathmlChild> groups;
    for (const NodePtr &node : expression) {
        std::expected<MathmlChild, ParseError> group = buildGroup(registry, node.get(), options);
        if (!group.has_value()) return std::unexpected(group.error());

        MathNode *last = groups.empty() ? nullptr : std::get_if<MathNode>(&groups.back().value);
        MathNode *current = std::get_if<MathNode>(&group->value);
        if (current != nullptr && last != nullptr) {
            // 相邻 <mtext> 合并（mathvariant 相同，缺省视为相同）
            if (current->type == MathNodeType::Mtext && last->type == MathNodeType::Mtext &&
                current->getAttribute(u"mathvariant") == last->getAttribute(u"mathvariant")) {
                appendChildren(&groups.back(), std::move(current->children));
                continue;
            }
            // 相邻 <mn> 合并
            if (current->type == MathNodeType::Mn && last->type == MathNodeType::Mn) {
                appendChildren(&groups.back(), std::move(current->children));
                continue;
            }
            // <mn>…</mn> 后接 <mi>.</mi> 合并
            if (isNumberPunctuation(*group) && last->type == MathNodeType::Mn) {
                appendChildren(&groups.back(), std::move(current->children));
                continue;
            }
            // <mi>.</mi> 后接 <mn>…</mn> 合并
            if (current->type == MathNodeType::Mn && isNumberPunctuation(groups.back())) {
                prependChildren(std::move(last->children), &*group);
                groups.pop_back();
            } else if ((current->type == MathNodeType::Msup ||
                        current->type == MathNodeType::Msub) &&
                       !current->children.empty() &&
                       (last->type == MathNodeType::Mn || isNumberPunctuation(groups.back()))) {
                // <mn>…base…</mn> 并入 <msup>/<msub> 的底
                MathNode *base = std::get_if<MathNode>(&current->children.front().value);
                if (base != nullptr && base->type == MathNodeType::Mn) {
                    prependChildren(std::move(last->children), &current->children.front());
                    groups.pop_back();
                }
            } else if (last->type == MathNodeType::Mi && last->children.size() == 1) {
                // \not：\u0338 叠加到后续 mo/mi/mn 的首字符
                const TextNode *lastChild = textChildAt(*last, 0);
                if (lastChild != nullptr && lastChild->text == u"\u0338" &&
                    isMoMiMn(current->type)) {
                    TextNode *child = textChildAt(*current, 0);
                    if (child != nullptr && !child->text.empty()) {
                        child->text =
                            child->text.substr(0, 1) + Text(u"\u0338") + child->text.substr(1);
                        groups.pop_back();
                    }
                }
            }
        }
        groups.push_back(std::move(*group));
    }

    DocumentFragment fragment;
    fragment.children = std::move(groups);
    return fragment;
}

std::expected<DocumentFragment, ParseError> buildExpression(const NodeList &expression,
                                                            const TexOptions &options,
                                                            const bool isOrdgroup) {
    return buildExpression(builtinRegistry(), expression, options, isOrdgroup);
}

std::expected<MathmlChild, ParseError> buildExpressionRow(const Registry &registry,
                                                          const NodeList &expression,
                                                          const TexOptions &options,
                                                          const bool isOrdgroup) {
    std::expected<DocumentFragment, ParseError> fragment =
        buildExpression(registry, expression, options, isOrdgroup);
    if (!fragment.has_value()) return std::unexpected(fragment.error());
    return makeRow(std::move(fragment->children));
}

std::expected<MathmlChild, ParseError> buildExpressionRow(const NodeList &expression,
                                                          const TexOptions &options,
                                                          const bool isOrdgroup) {
    return buildExpressionRow(builtinRegistry(), expression, options, isOrdgroup);
}

std::expected<MathmlChild, ParseError> buildGroup(const Registry &registry, const Node *group,
                                                  const TexOptions &options) {
    if (group == nullptr) {
        MathmlChild row;
        row.value = MathNode(MathNodeType::Mrow);
        return row;
    }

    if (const MathmlBuilder *builder = registry.mathmlBuilder(group->kind); builder != nullptr) {
        return (*builder)(*group, options);
    }

    // 上游 throw new ParseError("Got group of unknown type: '" + group.type + "'")。
    Text message = u"Got group of unknown type: '";
    for (const char unit : nodeKindName(group->kind)) {
        message.push_back(static_cast<char16_t>(unit));
    }
    message += u"'";
    return std::unexpected(makeError(message));
}

std::expected<MathmlChild, ParseError> buildGroup(const Registry &registry, const Node &group,
                                                  const TexOptions &options) {
    return buildGroup(registry, &group, options);
}

std::expected<MathmlChild, ParseError> buildGroup(const Node *group, const TexOptions &options) {
    return buildGroup(builtinRegistry(), group, options);
}

std::expected<MathmlChild, ParseError> buildGroup(const Node &group, const TexOptions &options) {
    return buildGroup(builtinRegistry(), &group, options);
}

std::expected<MathNode, ParseError> buildMathML(const Registry &registry, const NodeList &tree,
                                                const TextView expression,
                                                const TexOptions &options, const bool displayMode,
                                                const bool isMathMLOnly) {
    std::expected<DocumentFragment, ParseError> built = buildExpression(registry, tree, options);
    if (!built.has_value()) return std::unexpected(built.error());
    (void)isMathMLOnly;  // 只影响上游外层 span 的 class；见头文件注记

    std::vector<MathmlChild> children = std::move(built->children);

    // 单一 <mrow>/<mtable> 直接作 wrapper，否则包一层 <mrow>。
    const MathNode *single =
        children.size() == 1 ? std::get_if<MathNode>(&children.front().value) : nullptr;
    MathmlChild wrapperChild;
    if (single != nullptr && isRowLikeType(single->type)) {
        wrapperChild = std::move(children.front());
    } else {
        wrapperChild.value = MathNode(MathNodeType::Mrow, std::move(children));
    }

    MathNode annotation(MathNodeType::Annotation, {MathmlChild{TextNode{Text(expression)}}});
    annotation.setAttribute(u"encoding", u"application/x-tex");

    MathNode semantics(MathNodeType::Semantics,
                       {std::move(wrapperChild), MathmlChild{std::move(annotation)}});

    MathNode math(MathNodeType::Math, {MathmlChild{std::move(semantics)}});
    math.setAttribute(u"xmlns", u"http://www.w3.org/1998/Math/MathML");
    if (displayMode) {
        math.setAttribute(u"display", u"block");
    }
    return math;
}

std::expected<MathNode, ParseError> buildMathML(const NodeList &tree, const TextView expression,
                                                const TexOptions &options, const bool displayMode,
                                                const bool isMathMLOnly) {
    return buildMathML(builtinRegistry(), tree, expression, options, displayMode, isMathMLOnly);
}

}  // namespace quicktex::mathml

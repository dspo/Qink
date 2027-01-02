#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/href.ts（MIT，见 LICENSE）：\href 与 \url 的 handler
// 与 mathmlBuilder。htmlBuilder（makeAnchor 超链接 DOM）不移植。
//
// Settings.trust 固定 false（README「移植约定」）：上游 Settings.isTrusted
// 恒返回 false，\href / \url 一律走 formatUnsupportedCmd 的 errorColor 文本
// 分支；其余分支仍逐行移植，保持与上游同构。
//
// MathML 侧类型一律经 mml:: 别名引用（quicktex::MathmlChild 等名字已被
// QuickTex.h 占用）。

#include <expected>
#include <memory>
#include <utility>
#include <variant>
#include <vector>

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

// 上游 Settings.isTrusted(context)（Settings.ts）共享移植在 src/Types.h 的
// settingsIsTrusted：trust 固定 false 时 url 协议校验与 Boolean(this.trust)
// 两条路都汇于 false。

// ---- handlers ----

// \href（numArgs 2, argTypes [url, original], allowedInText）。
std::expected<NodePtr, ParseError> hrefHandler(FunctionContext &context, NodeList &args,
                                               std::vector<NodePtr> & /*optArgs*/) {
    NodePtr body = std::move(args[1]);
    const UrlNode *urlNode = nodeAs<UrlNode>(args[0].get());
    const Text href = urlNode->url;

    if (!settingsIsTrusted()) {
        return context.parser->formatUnsupportedCmd(u"\\href");
    }

    auto group = std::make_unique<HrefNode>();
    group->kind = HrefNode::kKind;
    group->mode = context.parser->mode;
    group->href = href;
    group->body = ordargument(std::move(body));
    return group;
}

// \url（numArgs 1, argTypes [url], allowedInText）：URL 逐码元转 \texttt 文本。
std::expected<NodePtr, ParseError> urlHandler(FunctionContext &context, NodeList &args,
                                              std::vector<NodePtr> & /*optArgs*/) {
    const UrlNode *urlNode = nodeAs<UrlNode>(args[0].get());
    const Text href = urlNode->url;

    if (!settingsIsTrusted()) {
        return context.parser->formatUnsupportedCmd(u"\\url");
    }

    // 上游按 UTF-16 码元迭代（astral 字符拆成两个 textord，与 JS 下标语义
    // 一致）；"~" 换义为 \textasciitilde。
    NodeList chars;
    chars.reserve(href.size());
    for (const char16_t unit : href) {
        Text c(1, unit);
        if (c == u"~") {
            c = u"\\textasciitilde";
        }
        auto textOrd = std::make_unique<TextOrdNode>();
        textOrd->kind = TextOrdNode::kKind;
        textOrd->mode = Mode::Textual;
        textOrd->text = std::move(c);
        chars.push_back(std::move(textOrd));
    }

    auto textBody = std::make_unique<TextNode>();
    textBody->kind = TextNode::kKind;
    textBody->mode = context.parser->mode;
    textBody->font = Text(u"\\texttt");
    textBody->body = std::move(chars);

    auto group = std::make_unique<HrefNode>();
    group->kind = HrefNode::kKind;
    group->mode = context.parser->mode;
    group->href = href;
    group->body = ordargument(std::move(textBody));
    return group;
}

// ---- mathmlBuilder ----

std::expected<mml::MathmlChild, ParseError> hrefMathmlBuilder(const Node &node,
                                                              const TexOptions &options) {
    const HrefNode &group = *nodeAs<HrefNode>(&node);
    std::expected<mml::MathmlChild, ParseError> math = mml::buildExpressionRow(group.body, options);
    if (!math.has_value()) return std::unexpected(math.error());

    // 上游 `!(math instanceof MathNode)`：单行文本等非元素结果包一层 <mrow>。
    if (!std::holds_alternative<mml::MathNode>(math->value)) {
        mml::MathNode row(mml::MathNodeType::Mrow, {std::move(*math)});
        row.setAttribute(u"href", group.href);
        return mml::MathmlChild{std::move(row)};
    }
    std::get<mml::MathNode>(math->value).setAttribute(u"href", group.href);
    return std::move(*math);
}

}  // namespace

void registerHref(Registry &registry) {
    FunctionSpec hrefSpec;
    hrefSpec.type = NodeKind::Href;
    hrefSpec.numArgs = 2;
    hrefSpec.argTypes = std::vector<ArgType>{ArgType::Url, ArgType::Original};
    hrefSpec.allowedInText = true;
    hrefSpec.handler = hrefHandler;
    registry.defineFunction(std::move(hrefSpec), FunctionBuilders{hrefMathmlBuilder},
                            {Text(u"\\href")});

    FunctionSpec urlSpec;
    urlSpec.type = NodeKind::Href;
    urlSpec.numArgs = 1;
    urlSpec.argTypes = std::vector<ArgType>{ArgType::Url};
    urlSpec.allowedInText = true;
    urlSpec.handler = urlHandler;
    registry.defineFunction(std::move(urlSpec), FunctionBuilders{hrefMathmlBuilder},
                            {Text(u"\\url")});
}

}  // namespace quicktex

#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/styling.ts（MIT，见 LICENSE）：\displaystyle /
// \textstyle / \scriptstyle / \scriptscriptstyle。htmlBuilder 不移植（HTML
// 路径不在范围；上游 sizingGroup 只服务 HTML 侧）。
//
// styleMap / isStyleStr 已在 Types.h 落地（styleFromStyleStr /
// styleStrFromString）。

#include <expected>
#include <memory>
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

// numArgs 0、allowedInText、primitive、handler 与 mathmlBuilder。
std::expected<NodePtr, ParseError> stylingHandler(FunctionContext &context, NodeList &args,
                                                  std::vector<NodePtr> &) {
    static_cast<void>(args);
    Parser *parser = context.parser;
    // parse out the implicit body
    auto body = parser->parseExpression(true, context.breakOnTokenText);
    if (!body.has_value()) return std::unexpected(body.error());

    // 上游 style = funcName.slice(1, funcName.length - 5)（\displaystyle →
    // "display"）；注册名保证 isStyleStr 命中。
    const std::optional<StyleStr> style =
        styleStrFromString(context.funcName.substr(1, context.funcName.size() - 6));
    if (!style.has_value()) {
        // 上游 throw new Error(`Unknown style: ${style}`)：不可达分支。
        Text message = u"Unknown style: ";
        message += Text(context.funcName.substr(1, context.funcName.size() - 6));
        return std::unexpected(makeError(message));
    }

    auto node = std::make_unique<StylingNode>();
    node->kind = StylingNode::kKind;
    node->mode = parser->mode;
    node->style = *style;
    node->body = std::move(*body);
    return node;
}

std::expected<mml::MathmlChild, ParseError> stylingMathmlBuilder(const Node &node,
                                                                 const TexOptions &options) {
    const StylingNode &group = *nodeAs<StylingNode>(&node);
    // Figure out what style we're changing to.
    TexOptions newOptions = options.havingStyle(styleFromStyleStr(group.style));
    if (group.resetFont.value_or(false)) {
        newOptions = newOptions.withFont(Text(u""));
    }

    auto inner = mml::buildExpression(group.body, newOptions);
    if (!inner.has_value()) return std::unexpected(inner.error());

    mml::MathNode result(mml::MathNodeType::Mstyle, std::move(inner->children));

    // 上游 styleAttributes：style → [scriptlevel, displaystyle]。
    switch (group.style) {
        case StyleStr::Display:
            result.setAttribute(u"scriptlevel", u"0");
            result.setAttribute(u"displaystyle", u"true");
            break;
        case StyleStr::Textual:
            result.setAttribute(u"scriptlevel", u"0");
            result.setAttribute(u"displaystyle", u"false");
            break;
        case StyleStr::Script:
            result.setAttribute(u"scriptlevel", u"1");
            result.setAttribute(u"displaystyle", u"false");
            break;
        case StyleStr::ScriptScript:
            result.setAttribute(u"scriptlevel", u"2");
            result.setAttribute(u"displaystyle", u"false");
            break;
    }

    return mml::MathmlChild{std::move(result)};
}

}  // namespace

void registerStyling(Registry &registry) {
    FunctionSpec spec;
    spec.type = NodeKind::Styling;
    spec.numArgs = 0;
    spec.allowedInText = true;
    spec.primitive = true;
    spec.handler = stylingHandler;
    registry.defineFunction(std::move(spec), FunctionBuilders{stylingMathmlBuilder},
                            {Text(u"\\displaystyle"), Text(u"\\textstyle"), Text(u"\\scriptstyle"),
                             Text(u"\\scriptscriptstyle")});
}

}  // namespace quicktex

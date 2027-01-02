#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/math.ts（MIT，见 LICENSE）：text ↔ math 模式切换定界符
// （\( 、$）与多余闭合定界符（\) 、\]）的报错。htmlBuilder 不移植（HTML 路径
// 不在范围）。
//
// 两个 defineFunction 均无 builders（上游同）：styling / text 的 mathmlBuilder
// 分别由其后的 styling.ts / text.ts 登记；本文件的登记按 builtinRegistry 的
// 装配顺序先清一次对应槽位，最终状态与上游一致。

#include <expected>
#include <memory>
#include <utility>
#include <vector>

#include "quicktex/src/Function.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Types.h"

namespace quicktex {

namespace {

template <typename T>
std::unexpected<ParseError> propagate(const std::expected<T, ParseError> &result) {
    return std::unexpected(result.error());
}

// defineFunction({type:"styling", names:["\\(", "$"], numArgs:0,
//                 allowedInText:true, allowedInMath:false, handler})
std::expected<NodePtr, ParseError> openMathHandler(FunctionContext &context, NodeList &args,
                                                   std::vector<NodePtr> &) {
    static_cast<void>(args);
    Parser *parser = context.parser;
    const Mode outerMode = parser->mode;
    parser->switchMode(Mode::Math);
    // 上游 const close = (funcName === "\\(" ? "\\)" : "$")。
    const Text close = context.funcName == u"\\(" ? Text(u"\\)") : Text(u"$");
    auto body = parser->parseExpression(false, close);
    if (!body.has_value()) return propagate(body);
    if (auto expected = parser->expect(close); !expected.has_value()) {
        return propagate(expected);
    }
    parser->switchMode(outerMode);
    auto node = std::make_unique<StylingNode>();
    node->kind = StylingNode::kKind;
    node->mode = parser->mode;
    node->style = StyleStr::Textual;
    node->resetFont = true;
    node->body = std::move(*body);
    return node;
}

// defineFunction({type:"text"（仅占位）, names:["\\)", "\\]"], numArgs:0,
//                 allowedInText:true, allowedInMath:false, handler})
std::expected<NodePtr, ParseError> closeMathHandler(FunctionContext &context, NodeList &args,
                                                    std::vector<NodePtr> &) {
    static_cast<void>(args);
    // 上游 throw new ParseError(`Mismatched ${context.funcName}`)。
    Text message = u"Mismatched ";
    message += context.funcName;
    return std::unexpected(makeError(message));
}

}  // namespace

void registerMath(Registry &registry) {
    FunctionSpec openSpec;
    openSpec.type = NodeKind::Styling;
    openSpec.numArgs = 0;
    openSpec.allowedInText = true;
    openSpec.allowedInMath = false;
    openSpec.handler = openMathHandler;
    registry.defineFunction(std::move(openSpec), FunctionBuilders{}, {Text(u"\\("), Text(u"$")});

    FunctionSpec closeSpec;
    closeSpec.type = NodeKind::Textual;
    closeSpec.numArgs = 0;
    closeSpec.allowedInText = true;
    closeSpec.allowedInMath = false;
    closeSpec.handler = closeMathHandler;
    registry.defineFunction(std::move(closeSpec), FunctionBuilders{}, {Text(u"\\)"), Text(u"\\]")});
}

}  // namespace quicktex

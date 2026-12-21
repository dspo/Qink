#include "quicktex/src/functions/Registers.h"

// 移植自上游 functions/def.ts（MIT，见 LICENSE）：\global/\long 前缀、
// \def/\gdef/\edef/\xdef 定义、\let/\futurelet 赋值。上游文件顶部的
// defineMacro（\def 等字符串宏体）不在移植范围：它们已进生成宏表与
// CodeMacros.cpp。上游文件无 builders（internal 类型无 MathML 表现）。
//
// <assignment> -> <non-macro assignment>|<macro assignment>
// <non-macro assignment> -> <simple assignment>|\global<non-macro assignment>
// <macro assignment> -> <definition>|<prefix><macro assignment>
// <prefix> -> \global|\long|\outer

#include <algorithm>
#include <expected>
#include <memory>
#include <optional>
#include <utility>
#include <vector>

#include "quicktex/src/Function.h"
#include "quicktex/src/Macro.h"
#include "quicktex/src/Nodes.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Parser.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Token.h"

namespace quicktex {

namespace {

// 上游 globalMap（def.ts 顶部）：前缀/定义命令 → 全局化命令；查不到返回
// nullopt。注意 \\globallong / \\globallet / \\globalfuture 是双反斜杠开头
// 的内部名（不能直接输入）。
std::optional<Text> globalMap(const TextView name) {
    if (name == u"\\global") return Text(u"\\global");
    if (name == u"\\long") return Text(u"\\\\globallong");
    if (name == u"\\\\globallong") return Text(u"\\\\globallong");
    if (name == u"\\def") return Text(u"\\gdef");
    if (name == u"\\gdef") return Text(u"\\gdef");
    if (name == u"\\edef") return Text(u"\\xdef");
    if (name == u"\\xdef") return Text(u"\\xdef");
    if (name == u"\\let") return Text(u"\\\\globallet");
    if (name == u"\\futurelet") return Text(u"\\\\globalfuture");
    return std::nullopt;
}

// 上游 /^(?:[\\{}$&#^_]|EOF)$/.test(name)：整词命中其一。
bool isForbiddenControlSequence(const TextView name) {
    return name == u"\\" || name == u"{" || name == u"}" || name == u"$" || name == u"&" ||
           name == u"#" || name == u"^" || name == u"_" || name == u"EOF";
}

// 上游 checkControlSequence：返回 token 文本，坏名报错。
std::expected<Text, ParseError> checkControlSequence(const Token &tok) {
    if (isForbiddenControlSequence(tok.text)) {
        return std::unexpected(makeError(u"Expected a control sequence", tok));
    }
    return tok.text;
}

// 上游 getRHS：取 = 与其后一个可选空格。
std::expected<Token, ParseError> getRHS(MacroExpander &gullet) {
    auto tokRes = gullet.popToken();
    if (!tokRes.has_value()) return std::unexpected(tokRes.error());
    Token tok = *tokRes;
    if (tok.text == u"=") {  // consume optional equals
        auto eqRes = gullet.popToken();
        if (!eqRes.has_value()) return std::unexpected(eqRes.error());
        tok = *eqRes;
        if (tok.text == u" ") {  // consume one optional space
            auto spRes = gullet.popToken();
            if (!spRes.has_value()) return std::unexpected(spRes.error());
            tok = *spRes;
        }
    }
    return tok;
}

// 上游 letCommand：RHS 已是宏则直接别名，否则以 noexpand 单 token 展开体
// 固化（即便同名宏日后定义也不展开，如 \let\foo=\frac \def\frac{\relax} \frac12）。
std::expected<void, ParseError> letCommand(Parser &parser, const TextView name, const Token &tok,
                                           const bool global) {
    std::optional<MacroDefinition> macro = parser.gullet.macros.get(tok.text);
    if (!macro.has_value()) {
        // don't expand it later even if a macro with the same name is defined
        Token fixed = tok;
        fixed.noexpand = true;
        MacroExpansion expansion;
        expansion.tokens = {std::move(fixed)};
        expansion.numArgs = 0;
        // reproduce the same behavior in expansion
        expansion.unexpandable = !parser.gullet.isExpandable(tok.text);
        macro = MacroDefinition{std::move(expansion)};
    }
    parser.gullet.macros.set(name, std::move(macro), global);
    return {};
}

// 上游 internal 节点的公共构造（{type:"internal", mode: parser.mode}）。
NodePtr makeInternalNode(const Mode mode) {
    auto node = std::make_unique<InternalNode>();
    node->kind = InternalNode::kKind;
    node->mode = mode;
    return node;
}

// \global / \long / \\globallong
std::expected<NodePtr, ParseError> globalPrefixHandler(FunctionContext &context, NodeList &,
                                                       std::vector<NodePtr> &) {
    Parser &parser = *context.parser;
    auto spacesRes = parser.consumeSpaces();
    if (!spacesRes.has_value()) return std::unexpected(spacesRes.error());
    auto tokenRes = parser.fetch();
    if (!tokenRes.has_value()) return std::unexpected(tokenRes.error());
    auto mapped = globalMap(tokenRes->text);
    if (mapped.has_value()) {
        // KaTeX doesn't have \par, so ignore \long
        if (context.funcName == u"\\global" || context.funcName == u"\\\\globallong") {
            // 上游经对象引用改写 lookahead token 文本；fetch 返回拷贝，这里
            // 原位改写 parser.nextToken（同一语义；fetch 后必有 lookahead）。
            if (parser.nextToken.has_value()) parser.nextToken->text = *mapped;
        }
        // 上游 assertNodeType(…, "internal")：globalMap 的键都是 internal
        // 函数，类型语义上保证。
        return parser.parseFunction();
    }
    return std::unexpected(makeError(u"Invalid token after macro prefix", *tokenRes));
}

// Basic support for macro definitions: \def, \gdef, \edef, \xdef
// <definition> -> <def><control sequence><definition text>
// <def> -> \def|\gdef|\edef|\xdef
// <definition text> -> <parameter text><left brace><balanced text><right brace>
std::expected<NodePtr, ParseError> defHandler(FunctionContext &context, NodeList &,
                                              std::vector<NodePtr> &) {
    MacroExpander &gullet = context.parser->gullet;
    auto tokRes = gullet.popToken();
    if (!tokRes.has_value()) return std::unexpected(tokRes.error());
    Token tok = *tokRes;
    const Text name = tok.text;
    if (isForbiddenControlSequence(name)) {
        return std::unexpected(makeError(u"Expected a control sequence", tok));
    }

    int numArgs = 0;
    std::optional<Token> insert;
    std::vector<std::vector<Text>> delimiters{std::vector<Text>{}};
    // <parameter text> contains no braces
    while (true) {
        auto futureRes = gullet.future();
        if (!futureRes.has_value()) return std::unexpected(futureRes.error());
        if (futureRes->text == u"{") break;
        auto popRes = gullet.popToken();
        if (!popRes.has_value()) return std::unexpected(popRes.error());
        tok = *popRes;
        if (tok.text == u"#") {
            // If the very last character of the <parameter text> is #, so that
            // this # is immediately followed by {, TeX will behave as if the {
            // had been inserted at the right end of both the parameter text
            // and the replacement text.
            auto braceRes = gullet.future();
            if (!braceRes.has_value()) return std::unexpected(braceRes.error());
            if (braceRes->text == u"{") {
                insert = *braceRes;
                delimiters[static_cast<std::size_t>(numArgs)].emplace_back(u"{");
                break;
            }

            // A parameter, the first appearance of # must be followed by 1,
            // the next by 2, and so on; up to nine #'s are allowed
            auto digitRes = gullet.popToken();
            if (!digitRes.has_value()) return std::unexpected(digitRes.error());
            tok = *digitRes;
            // 上游 /^[1-9]$/.test(tok.text)：单码元数字 1..9。
            if (tok.text.size() != 1 || tok.text[0] < u'1' || tok.text[0] > u'9') {
                Text message = u"Invalid argument number \"";
                message += tok.text;
                message += u"\"";
                return std::unexpected(makeError(message));
            }
            const int digit = tok.text[0] - u'0';
            if (digit != numArgs + 1) {
                Text message = u"Argument number \"";
                message += tok.text;
                message += u"\" out of order";
                return std::unexpected(makeError(message));
            }
            numArgs++;
            delimiters.emplace_back();
        } else if (tok.text == u"EOF") {
            return std::unexpected(makeError(u"Expected a macro definition"));
        } else {
            delimiters[static_cast<std::size_t>(numArgs)].emplace_back(tok.text);
        }
    }
    // replacement text, enclosed in '{' and '}' and properly nested
    auto argRes = gullet.consumeArg();
    if (!argRes.has_value()) return std::unexpected(argRes.error());
    std::vector<Token> tokens = std::move(argRes->tokens);
    if (insert.has_value()) {
        tokens.insert(tokens.begin(), *insert);
    }

    if (context.funcName == u"\\edef" || context.funcName == u"\\xdef") {
        auto expandedRes = gullet.expandTokens(std::move(tokens));
        if (!expandedRes.has_value()) return std::unexpected(expandedRes.error());
        tokens = std::move(*expandedRes);
        std::reverse(tokens.begin(), tokens.end());  // to fit in with stack order
    }
    // Final arg is the expansion of the macro
    MacroExpansion expansion;
    expansion.tokens = std::move(tokens);
    expansion.numArgs = numArgs;
    expansion.delimiters = std::move(delimiters);
    const bool global = context.funcName == u"\\gdef" || context.funcName == u"\\xdef";
    gullet.macros.set(name, MacroDefinition{std::move(expansion)}, global);

    return makeInternalNode(context.parser->mode);
}

// <simple assignment> -> <let assignment>
// <let assignment> -> \futurelet<control sequence><token><token>
//     | \let<control sequence><equals><one optional space><token>
// <equals> -> <optional spaces>|<optional spaces>=
std::expected<NodePtr, ParseError> letHandler(FunctionContext &context, NodeList &,
                                              std::vector<NodePtr> &) {
    Parser &parser = *context.parser;
    auto nameTokRes = parser.gullet.popToken();
    if (!nameTokRes.has_value()) return std::unexpected(nameTokRes.error());
    auto nameRes = checkControlSequence(*nameTokRes);
    if (!nameRes.has_value()) return std::unexpected(nameRes.error());
    auto spacesRes = parser.gullet.consumeSpaces();
    if (!spacesRes.has_value()) return std::unexpected(spacesRes.error());
    auto rhsRes = getRHS(parser.gullet);
    if (!rhsRes.has_value()) return std::unexpected(rhsRes.error());
    auto letRes = letCommand(parser, *nameRes, *rhsRes, context.funcName == u"\\\\globallet");
    if (!letRes.has_value()) return std::unexpected(letRes.error());
    return makeInternalNode(parser.mode);
}

// ref: https://www.tug.org/TUGboat/tb09-3/tb22bechtolsheim.pdf
std::expected<NodePtr, ParseError> futureletHandler(FunctionContext &context, NodeList &,
                                                    std::vector<NodePtr> &) {
    Parser &parser = *context.parser;
    auto nameTokRes = parser.gullet.popToken();
    if (!nameTokRes.has_value()) return std::unexpected(nameTokRes.error());
    auto nameRes = checkControlSequence(*nameTokRes);
    if (!nameRes.has_value()) return std::unexpected(nameRes.error());
    auto middleRes = parser.gullet.popToken();
    if (!middleRes.has_value()) return std::unexpected(middleRes.error());
    auto tokRes = parser.gullet.popToken();
    if (!tokRes.has_value()) return std::unexpected(tokRes.error());
    auto letRes = letCommand(parser, *nameRes, *tokRes, context.funcName == u"\\\\globalfuture");
    if (!letRes.has_value()) return std::unexpected(letRes.error());
    parser.gullet.pushToken(*tokRes);
    parser.gullet.pushToken(*middleRes);
    return makeInternalNode(parser.mode);
}

FunctionSpec makeInternalSpec(Handler handler) {
    FunctionSpec spec;
    spec.type = NodeKind::Internal;
    spec.numArgs = 0;
    spec.allowedInText = true;
    spec.handler = std::move(handler);
    return spec;
}

}  // namespace

void registerDef(Registry &registry) {
    // 上游 type: "internal"、numArgs: 0、allowedInText: true（无 builders）。
    registry.defineFunction(makeInternalSpec(globalPrefixHandler), FunctionBuilders{},
                            {Text(u"\\global"), Text(u"\\long"), Text(u"\\\\globallong")});

    // Basic support for macro definitions: \def, \gdef, \edef, \xdef
    registry.defineFunction(makeInternalSpec(defHandler), FunctionBuilders{},
                            {Text(u"\\def"), Text(u"\\gdef"), Text(u"\\edef"), Text(u"\\xdef")});

    // <simple assignment> -> <let assignment>
    registry.defineFunction(makeInternalSpec(letHandler), FunctionBuilders{},
                            {Text(u"\\let"), Text(u"\\\\globallet")});

    // ref: https://www.tug.org/TUGboat/tb09-3/tb22bechtolsheim.pdf
    registry.defineFunction(makeInternalSpec(futureletHandler), FunctionBuilders{},
                            {Text(u"\\futurelet"), Text(u"\\\\globalfuture")});
}

}  // namespace quicktex

#include "quicktex/src/MacroExpander.h"

// 移植自上游 MacroExpander.ts（逐方法对应；上游 throw new ParseError(…)
// 一律改为 return std::unexpected(makeError(…))）。

#include <algorithm>
#include <iterator>
#include <utility>

#include "quicktex/src/ParseError.h"
#include "quicktex/src/Symbols.h"
#include "quicktex/src/functions/Registers.h"

namespace quicktex {

namespace {

// 上游 implicitCommands（"^" "_" "\\limits" "\\nolimits"）。
constexpr std::u16string_view kImplicitCommands[] = {u"^", u"_", u"\\limits", u"\\nolimits"};

// "#" + n 的十进制文本（上游 "#" + (numArgs + 1)）。
Text decimalParam(int value) {
    Text digits;
    int rest = value;
    do {
        digits.insert(digits.begin(), static_cast<char16_t>(u'0' + rest % 10));
        rest /= 10;
    } while (rest != 0);
    return u"#" + digits;
}

}  // namespace

bool isImplicitCommand(TextView name) {
    return std::find(std::begin(kImplicitCommands), std::end(kImplicitCommands), name) !=
           std::end(kImplicitCommands);
}

MacroExpander::MacroExpander(Text input, Settings initialSettings, Mode initialMode)
    : settings(std::move(initialSettings)),
      lexer(std::move(input)),
      macros(builtinMacros()),
      mode(initialMode) {}

void MacroExpander::feed(Text input) { lexer = Lexer(std::move(input)); }

void MacroExpander::switchMode(Mode newMode) { mode = newMode; }

void MacroExpander::beginGroup() { macros.beginGroup(); }

std::expected<void, ParseError> MacroExpander::endGroup() { return macros.endGroup(); }

void MacroExpander::endGroups() { macros.endGroups(); }

std::expected<Token, ParseError> MacroExpander::future() {
    if (stack.empty()) {
        auto token = lexer.lex();
        if (!token) return std::unexpected(token.error());
        stack.push_back(std::move(*token));
    }
    return stack.back();
}

std::expected<Token, ParseError> MacroExpander::popToken() {
    auto top = future();
    if (!top) return top;
    Token token = std::move(*top);
    stack.pop_back();
    return token;
}

void MacroExpander::pushToken(Token token) { stack.push_back(std::move(token)); }

void MacroExpander::pushTokens(std::vector<Token> tokens) {
    stack.insert(stack.end(), std::make_move_iterator(tokens.begin()),
                 std::make_move_iterator(tokens.end()));
}

std::expected<std::optional<Token>, ParseError> MacroExpander::scanArgument(bool isOptional) {
    std::optional<Token> start;
    std::optional<Token> end;
    std::vector<Token> tokens;
    if (isOptional) {
        if (auto spaces = consumeSpaces(); !spaces) return std::unexpected(spaces.error());
        auto next = future();
        if (!next) return std::unexpected(next.error());
        if (next->text != u"[") return std::optional<Token>{};  // 无可选参数
        auto open = popToken();                                 // "[" 不进参数
        if (!open) return std::unexpected(open.error());
        start = std::move(*open);
        const std::vector<Text> delims{u"]"};
        auto arg = consumeArg(&delims);
        if (!arg) return std::unexpected(arg.error());
        tokens = std::move(arg->tokens);
        end = std::move(arg->end);
    } else {
        auto arg = consumeArg();
        if (!arg) return std::unexpected(arg.error());
        start = std::move(arg->start);
        tokens = std::move(arg->tokens);
        end = std::move(arg->end);
    }

    // 参数结束标记
    pushToken(Token{u"EOF", end->loc});
    pushTokens(std::move(tokens));
    return std::optional<Token>{Token{Text{}, SourceLocation::range(start->loc, end->loc)}};
}

std::expected<void, ParseError> MacroExpander::consumeSpaces() {
    for (;;) {
        auto token = future();
        if (!token) return std::unexpected(token.error());
        if (token->text != u" ") return {};
        stack.pop_back();
    }
}

std::expected<MacroArg, ParseError> MacroExpander::consumeArg(const std::vector<Text> *delims) {
    // 定界参数是嵌套 {} 正确、后随定界串的最短 token 序列；非定界参数是
    // 下一个非空 token，或整个后随 {...} 组（TeXbook 规则）。
    std::vector<Token> tokens;
    const bool isDelimited = delims != nullptr && !delims->empty();
    if (!isDelimited) {
        // 参数间空格忽略（"After you have said '\def\row#1#2{...}'…"）。
        if (auto spaces = consumeSpaces(); !spaces) return std::unexpected(spaces.error());
    }
    auto first = future();
    if (!first) return std::unexpected(first.error());
    Token start = *first;
    Token tok;
    int depth = 0;
    int match = 0;
    do {
        auto popped = popToken();
        if (!popped) return std::unexpected(popped.error());
        tok = *popped;
        tokens.push_back(tok);
        if (tok.text == u"{") {
            ++depth;
        } else if (tok.text == u"}") {
            --depth;
            if (depth == -1) return std::unexpected(makeError(u"Extra }", tok));
        } else if (tok.text == u"EOF") {
            const Text expected =
                isDelimited ? (*delims)[static_cast<std::size_t>(match)] : Text{u"}"};
            return std::unexpected(makeError(
                u"Unexpected end of input in a macro argument, expected '" + expected + u"'", tok));
        }
        if (isDelimited) {
            const Text &delim = (*delims)[static_cast<std::size_t>(match)];
            if ((depth == 0 || (depth == 1 && delim == u"{")) && tok.text == delim) {
                ++match;
                if (std::cmp_equal(match, delims->size())) {
                    // 定界符不进参数
                    tokens.erase(tokens.end() - match, tokens.end());
                    break;
                }
            } else {
                match = 0;
            }
        }
    } while (depth != 0 || isDelimited);
    // '{<nested tokens>}' 形态的外层花括号剥除
    if (start.text == u"{" && tokens.back().text == u"}") {
        tokens.pop_back();
        tokens.erase(tokens.begin());
    }
    std::reverse(tokens.begin(), tokens.end());  // 与栈序一致
    return MacroArg{std::move(tokens), std::move(start), std::move(tok)};
}

std::expected<std::vector<std::vector<Token>>, ParseError> MacroExpander::consumeArgs(
    int numArgs, const std::vector<std::vector<Text>> *delimiters) {
    if (delimiters != nullptr) {
        if (static_cast<int>(delimiters->size()) != numArgs + 1) {
            return std::unexpected(
                makeError(u"The length of delimiters doesn't match the number of args!"));
        }
        const std::vector<Text> &delims = (*delimiters)[0];
        for (const Text &delim : delims) {
            auto tok = popToken();
            if (!tok) return std::unexpected(tok.error());
            if (delim != tok->text) {
                return std::unexpected(
                    makeError(u"Use of the macro doesn't match its definition", *tok));
            }
        }
    }

    std::vector<std::vector<Token>> args;
    args.reserve(static_cast<std::size_t>(numArgs));
    for (int i = 0; i < numArgs; ++i) {
        const std::vector<Text> *delims =
            delimiters != nullptr ? &(*delimiters)[static_cast<std::size_t>(i) + 1] : nullptr;
        auto arg = consumeArg(delims);
        if (!arg) return std::unexpected(arg.error());
        args.push_back(std::move(arg->tokens));
    }
    return args;
}

std::expected<void, ParseError> MacroExpander::countExpansion(int amount) {
    expansionCount += amount;
    if (static_cast<double>(expansionCount) > settings.maxExpand) {
        return std::unexpected(
            makeError(u"Too many expansions: infinite loop or need to increase maxExpand setting"));
    }
    return {};
}

std::expected<std::optional<int>, ParseError> MacroExpander::expandOnce(bool expandableOnly) {
    auto popped = popToken();
    if (!popped) return std::unexpected(popped.error());
    Token topToken = std::move(*popped);
    const Text name = topToken.text;
    std::optional<MacroExpansion> expansion;
    if (!topToken.noexpand) {
        auto found = getExpansion(name);
        if (!found) return std::unexpected(found.error());
        expansion = std::move(*found);
    }
    if (!expansion.has_value() || (expandableOnly && expansion->unexpandable)) {
        if (expandableOnly && !expansion.has_value() && !name.empty() && name.front() == u'\\' &&
            !isDefined(name)) {
            return std::unexpected(makeError(u"Undefined control sequence: " + name));
        }
        pushToken(std::move(topToken));
        return std::optional<int>{};  // 上游 false
    }
    if (auto counted = countExpansion(1); !counted) return std::unexpected(counted.error());
    std::vector<Token> tokens = std::move(expansion->tokens);
    const int numArgs = expansion->numArgs;
    auto args =
        consumeArgs(numArgs, expansion->delimiters.has_value() ? &*expansion->delimiters : nullptr);
    if (!args) return std::unexpected(args.error());
    if (numArgs != 0) {
        // 在占位符处填入参数（token 逆序，从尾向头扫；替换产生的新 token 不重扫）
        for (int i = static_cast<int>(tokens.size()) - 1; i >= 0; --i) {
            if (tokens[static_cast<std::size_t>(i)].text != u"#") continue;
            if (i == 0) {
                return std::unexpected(
                    makeError(u"Incomplete placeholder at end of macro body", tokens.front()));
            }
            --i;
            const Text next = tokens[static_cast<std::size_t>(i)].text;
            if (next == u"#") {  // ## → #
                tokens.erase(tokens.begin() + i + 1);
            } else if (next.size() == 1 && next.front() >= u'1' && next.front() <= u'9') {
                const int argIndex = static_cast<int>(next.front() - u'1');
                if (std::cmp_greater_equal(argIndex, args->size())) {
                    // 上游此处 args[k] 为 undefined，扩展 throw 非语法错误；
                    // 归一到最近的占位符错误信息（见 README）。
                    return std::unexpected(makeError(u"Not a valid argument number",
                                                     tokens[static_cast<std::size_t>(i)]));
                }
                // 用第 argIndex 个参数替换占位符
                std::vector<Token> replacement = (*args)[static_cast<std::size_t>(argIndex)];
                tokens.erase(tokens.begin() + i, tokens.begin() + i + 2);
                tokens.insert(tokens.begin() + i, std::make_move_iterator(replacement.begin()),
                              std::make_move_iterator(replacement.end()));
            } else {
                return std::unexpected(
                    makeError(u"Not a valid argument number", tokens[static_cast<std::size_t>(i)]));
            }
        }
    }
    // 展开体接到栈顶
    const int pushed = static_cast<int>(tokens.size());
    pushTokens(std::move(tokens));
    return std::optional<int>{pushed};
}

std::expected<Token, ParseError> MacroExpander::expandAfterFuture() {
    if (auto once = expandOnce(); !once) return std::unexpected(once.error());
    return future();
}

std::expected<Token, ParseError> MacroExpander::expandNextToken() {
    for (;;) {
        auto once = expandOnce();
        if (!once) return std::unexpected(once.error());
        if (!once->has_value()) {  // 上游 false：完全展开
            Token token = std::move(stack.back());
            stack.pop_back();
            // \noexpand 之后的 token 按 \relax 解释
            if (token.treatAsRelax) token.text = u"\\relax";
            return token;
        }
    }
}

std::expected<std::optional<std::vector<Token>>, ParseError> MacroExpander::expandMacro(
    TextView name) {
    if (!macros.has(name)) return std::optional<std::vector<Token>>{};
    auto tokens = expandTokens(std::vector<Token>{Token{Text{name}, std::nullopt}});
    if (!tokens) return std::unexpected(tokens.error());
    return std::optional<std::vector<Token>>{std::move(*tokens)};
}

std::expected<std::vector<Token>, ParseError> MacroExpander::expandTokens(
    std::vector<Token> tokens) {
    std::vector<Token> output;
    const std::size_t oldStackLength = stack.size();
    pushTokens(std::move(tokens));
    while (stack.size() > oldStackLength) {
        // 只展开可展开 token
        auto once = expandOnce(true);
        if (!once) return std::unexpected(once.error());
        if (!once->has_value()) {  // 上游 false：完全展开
            Token token = std::move(stack.back());
            stack.pop_back();
            if (token.treatAsRelax) {
                // \noexpand 的展开是 token 本身
                token.noexpand = false;
                token.treatAsRelax = false;
            }
            output.push_back(std::move(token));
        }
    }
    // 全部计入展开数，避免线性个 \edef 的指数爆炸
    if (auto counted = countExpansion(static_cast<int>(output.size())); !counted) {
        return std::unexpected(counted.error());
    }
    return output;
}

std::expected<std::optional<Text>, ParseError> MacroExpander::expandMacroAsText(TextView name) {
    auto tokens = expandMacro(name);
    if (!tokens) return std::unexpected(tokens.error());
    if (!tokens->has_value()) return std::optional<Text>{};
    Text joined;
    for (const Token &token : **tokens) joined += token.text;
    return std::optional<Text>{std::move(joined)};
}

bool MacroExpander::isDefined(TextView name) const {
    return macros.has(name) || builtinRegistry().function(name) != nullptr ||
           findSymbol(Mode::Math, name) != nullptr || findSymbol(Mode::Textual, name) != nullptr ||
           isImplicitCommand(name);
}

bool MacroExpander::isExpandable(TextView name) const {
    const auto macro = macros.get(name);
    if (macro.has_value()) {
        if (const auto *expanded = std::get_if<MacroExpansion>(&*macro)) {
            return !expanded->unexpandable;
        }
        return true;  // 字符串体或函数体
    }
    const auto *spec = builtinRegistry().function(name);
    return spec != nullptr && !spec->primitive;
}

std::expected<std::optional<MacroExpansion>, ParseError> MacroExpander::getExpansion(
    TextView name) {
    const auto definition = macros.get(name);
    if (!definition.has_value()) return std::optional<MacroExpansion>{};
    // 单码元名字带非活动字符（≠13）catcode 时不展开。
    if (name.size() == 1) {
        const auto catcode = lexer.catcode(name);
        if (catcode.has_value() && *catcode != 13) return std::optional<MacroExpansion>{};
    }

    // 函数体宏先调用（上游 typeof definition === "function" ? definition(this)…）
    MacroFunctionResult result;
    if (const auto *function = std::get_if<MacroFunction>(&*definition)) {
        auto called = (*function)(*this);
        if (!called) return std::unexpected(called.error());
        result = std::move(*called);
    } else if (const auto *text = std::get_if<Text>(&*definition)) {
        result = Text{*text};
    } else {
        return std::optional<MacroExpansion>{std::get<MacroExpansion>(*definition)};
    }

    if (const auto *text = std::get_if<Text>(&result)) {
        const Text &body = *text;
        // numArgs 按 "#1…#n" 推导（"##" 先剥除；推导自宏体本身）
        int numArgs = 0;
        Text stripped;
        if (body.contains(u'#')) {
            stripped.reserve(body.size());
            for (std::size_t i = 0; i < body.size(); ++i) {
                if (body[i] == u'#' && i + 1 < body.size() && body[i + 1] == u'#') {
                    ++i;  // 跳过第二个 #
                } else {
                    stripped.push_back(body[i]);
                }
            }
            while (stripped.contains(decimalParam(numArgs + 1))) {
                ++numArgs;
            }
        }
        // 宏体词法器是局部对象；token 的 loc 经 shared_ptr 保活宏体文本
        // （上游临时 bodyLexer 靠 GC 存活，见 README「错误与位置」）。
        Lexer bodyLexer(body);
        std::vector<Token> tokens;
        for (;;) {
            auto tok = bodyLexer.lex();
            if (!tok) return std::unexpected(tok.error());
            if (tok->text == u"EOF") break;
            tokens.push_back(std::move(*tok));
        }
        std::reverse(tokens.begin(), tokens.end());  // 与栈序一致
        return std::optional<MacroExpansion>{
            MacroExpansion{.tokens = std::move(tokens), .numArgs = numArgs}};
    }
    return std::optional<MacroExpansion>{std::get<MacroExpansion>(std::move(result))};
}

}  // namespace quicktex

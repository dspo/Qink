#include "quicktex/src/CodeMacros.h"

// 上游 macros.ts 的函数体宏逐项移植（tables::codeMacroNames() 的 20 个）；
// 错误经 std::expected<…, ParseError> 返回。
//
// 与上游的有意偏离（README「宏系统」节）：
//   - \message / \show 上游走 console.log，\errmessage 走 console.error——
//     C++ 内核无日志器，三者不产生输出（\errmessage 在 0.19.1 并不抛错）；
//   - expandOnce 占位符越界（#k 超过 numArgs）上游会因 args[k] === undefined
//     抛 TypeError，这里归一为 ParseError("Not a valid argument number")。

#include <algorithm>
#include <iterator>
#include <limits>
#include <optional>
#include <utility>
#include <variant>
#include <vector>

#include "quicktex/src/MacroExpander.h"
#include "quicktex/src/ParseError.h"
#include "quicktex/src/Symbols.h"

namespace quicktex {

namespace {

using MacroOutcome = std::expected<MacroFunctionResult, ParseError>;

// ---- 上游 digitToNumber（\char 用；8..16 进制数字查表）----

constexpr int digitToNumber(char16_t digit) {
    if (digit >= u'0' && digit <= u'9') return digit - u'0';
    if (digit >= u'a' && digit <= u'f') return digit - u'a' + 10;
    if (digit >= u'A' && digit <= u'F') return digit - u'A' + 10;
    return -1;
}

// 整 token 文本的 digitToNumber[token.text]：多字符键查不到。
int digitValue(TextView text) { return text.size() == 1 ? digitToNumber(text.front()) : -1; }

// JS String.prototype.charCodeAt：越界为 NaN。
double charCodeAt(TextView text, std::size_t index) {
    return index < text.size() ? static_cast<double>(text[index])
                               : std::numeric_limits<double>::quiet_NaN();
}

// ---- \noexpand ----

// 展开为 token 本身；若本会被 TeX 展开规则展开，则按 \relax 解释。
MacroOutcome noexpandMacro(MacroExpander &context) {
    auto popped = context.popToken();
    if (!popped) return std::unexpected(popped.error());
    if (context.isExpandable(popped->text)) {
        popped->noexpand = true;
        popped->treatAsRelax = true;
    }
    std::vector<Token> tokens;
    tokens.push_back(std::move(*popped));
    return MacroFunctionResult{MacroExpansion{.tokens = std::move(tokens), .numArgs = 0}};
}

// ---- \expandafter ----

// TeX 先读 t（不展开），展开 t 之后的 token，再把 t 放回其前。
MacroOutcome expandafterMacro(MacroExpander &context) {
    auto t = context.popToken();
    if (!t) return std::unexpected(t.error());
    if (auto once = context.expandOnce(true); !once) return std::unexpected(once.error());
    std::vector<Token> tokens;
    tokens.push_back(std::move(*t));
    return MacroFunctionResult{MacroExpansion{.tokens = std::move(tokens), .numArgs = 0}};
}

// ---- \@firstoftwo / \@secondoftwo（TeX: \long\def\@firstoftwo#1#2{#1}）----

MacroOutcome firstOfTwoMacro(MacroExpander &context) {
    auto args = context.consumeArgs(2);
    if (!args) return std::unexpected(args.error());
    return MacroFunctionResult{MacroExpansion{.tokens = std::move((*args)[0]), .numArgs = 0}};
}

MacroOutcome secondOfTwoMacro(MacroExpander &context) {
    auto args = context.consumeArgs(2);
    if (!args) return std::unexpected(args.error());
    return MacroFunctionResult{MacroExpansion{.tokens = std::move((*args)[1]), .numArgs = 0}};
}

// ---- \@ifnextchar（向前看第一个非空格 token，不消费）----

MacroOutcome ifnextcharMacro(MacroExpander &context) {
    auto args = context.consumeArgs(3);  // symbol, if, else
    if (!args) return std::unexpected(args.error());
    if (auto spaces = context.consumeSpaces(); !spaces) return std::unexpected(spaces.error());
    auto next = context.future();
    if (!next) return std::unexpected(next.error());
    const std::vector<Token> &symbol = (*args)[0];
    if (symbol.size() == 1 && symbol[0].text == next->text) {
        return MacroFunctionResult{MacroExpansion{.tokens = std::move((*args)[1]), .numArgs = 0}};
    }
    return MacroFunctionResult{MacroExpansion{.tokens = std::move((*args)[2]), .numArgs = 0}};
}

// ---- \TextOrMath（文本模式取 #1，数学模式取 #2）----

MacroOutcome textOrMathMacro(MacroExpander &context) {
    auto args = context.consumeArgs(2);
    if (!args) return std::unexpected(args.error());
    const std::size_t chosen = context.mode == Mode::Textual ? 0 : 1;
    return MacroFunctionResult{MacroExpansion{.tokens = std::move((*args)[chosen]), .numArgs = 0}};
}

// ---- \char（TeXbook p.43：十进制/'八进制/"十六进制/`字符）----

MacroOutcome charMacro(MacroExpander &context) {
    auto popped = context.popToken();
    if (!popped) return std::unexpected(popped.error());
    Text tokenText = std::move(*popped).text;
    double base = 0;
    double number = 0;
    if (tokenText == u"'" || tokenText == u"\"") {
        base = tokenText == u"'" ? 8 : 16;
        auto next = context.popToken();
        if (!next) return std::unexpected(next.error());
        tokenText = std::move(*next).text;
    } else if (tokenText == u"`") {
        auto next = context.popToken();
        if (!next) return std::unexpected(next.error());
        tokenText = std::move(*next).text;
        if (!tokenText.empty() && tokenText.front() == u'\\') {
            number = charCodeAt(tokenText, 1);
        } else if (tokenText == u"EOF") {
            return std::unexpected(makeError(u"\\char` missing argument"));
        } else {
            number = charCodeAt(tokenText, 0);
        }
    } else {
        base = 10;
    }
    if (base != 0) {
        // 从首个 token 起按 base 解析数字
        number = static_cast<double>(digitValue(tokenText));
        if (number < 0 || number >= base) {
            return std::unexpected(
                makeError(u"Invalid base-" + jsNumberToText(base) + u" digit " + tokenText));
        }
        for (;;) {
            auto next = context.future();
            if (!next) return std::unexpected(next.error());
            const double digit = static_cast<double>(digitValue(next->text));
            if (digit < 0 || digit >= base) break;
            number = number * base + digit;
            if (auto more = context.popToken(); !more) return std::unexpected(more.error());
        }
    }
    return MacroFunctionResult{Text{u"\\@char{" + jsNumberToText(number) + u"}"}};
}

// ---- \newcommand / \renewcommand / \providecommand ----

// /^\s*[0-9]+\s*$/ 通过时返回 parseInt 语义的值（饱和截断）；\s 即 Text.h
// 共享的 isJsWhitespace 空白集。
std::optional<long long> parseArgSpec(TextView text) {
    std::size_t i = 0;
    while (i < text.size() && isJsWhitespace(text[i])) ++i;
    const std::size_t digitsStart = i;
    unsigned long long value = 0;
    bool saturated = false;
    while (i < text.size() && text[i] >= u'0' && text[i] <= u'9') {
        if (!saturated) {
            const unsigned long long digit = static_cast<unsigned long long>(text[i] - u'0');
            if (value >
                (static_cast<unsigned long long>(std::numeric_limits<long long>::max()) - digit) /
                    10ULL) {
                saturated = true;
            } else {
                value = value * 10ULL + digit;
            }
        }
        ++i;
    }
    if (i == digitsStart) return std::nullopt;
    while (i < text.size() && isJsWhitespace(text[i])) ++i;
    if (i != text.size()) return std::nullopt;
    return std::optional<long long>{saturated ? std::numeric_limits<long long>::max()
                                              : static_cast<long long>(value)};
}

// 上游 newcommand(context, existsOK, nonexistsOK, skipIfExists)。
MacroOutcome newcommandImpl(MacroExpander &context, bool existsOK, bool nonexistsOK,
                            bool skipIfExists) {
    auto first = context.consumeArg();
    if (!first) return std::unexpected(first.error());
    std::vector<Token> arg = std::move(first->tokens);
    if (arg.size() != 1) {
        return std::unexpected(makeError(u"\\newcommand's first argument must be a macro name"));
    }
    const Text name = arg[0].text;

    const bool exists = context.isDefined(name);
    if (exists && !existsOK) {
        return std::unexpected(makeError(u"\\newcommand{" + name + u"} attempting to redefine " +
                                         name + u"; use \\renewcommand"));
    }
    if (!exists && !nonexistsOK) {
        return std::unexpected(makeError(u"\\renewcommand{" + name + u"} when command " + name +
                                         u" does not yet exist; use \\newcommand"));
    }

    int numArgs = 0;
    auto second = context.consumeArg();
    if (!second) return std::unexpected(second.error());
    arg = std::move(second->tokens);
    if (arg.size() == 1 && arg[0].text == u"[") {
        Text argText;
        for (;;) {
            auto token = context.expandNextToken();
            if (!token) return std::unexpected(token.error());
            if (token->text == u"]" || token->text == u"EOF") break;
            argText += token->text;
        }
        const auto parsed = parseArgSpec(argText);
        if (!parsed.has_value()) {
            return std::unexpected(makeError(u"Invalid number of arguments: " + argText));
        }
        numArgs = static_cast<int>(
            std::min(*parsed, static_cast<long long>(std::numeric_limits<int>::max())));
        auto third = context.consumeArg();
        if (!third) return std::unexpected(third.error());
        arg = std::move(third->tokens);
    }

    if (!(exists && skipIfExists)) {
        // 末参即宏展开体
        MacroExpansion definition;
        definition.tokens = std::move(arg);
        definition.numArgs = numArgs;
        context.macros.set(name, MacroDefinition{std::move(definition)});
    }
    return MacroFunctionResult{Text{}};
}

MacroOutcome newcommandMacro(MacroExpander &context) {
    return newcommandImpl(context, false, true, false);
}

MacroOutcome renewcommandMacro(MacroExpander &context) {
    return newcommandImpl(context, true, false, false);
}

MacroOutcome providecommandMacro(MacroExpander &context) {
    return newcommandImpl(context, true, true, true);
}

// ---- 终端工具：\message / \errmessage / \show ----

// 上游经 console.log / console.error 输出；C++ 内核无日志器（Qt 无关），
// 不产生输出、只消费参数并展开为空（README「宏系统」节）。
MacroOutcome messageMacro(MacroExpander &context) {
    auto args = context.consumeArgs(1);
    if (!args) return std::unexpected(args.error());
    return MacroFunctionResult{Text{}};
}

MacroOutcome errmessageMacro(MacroExpander &context) {
    auto args = context.consumeArgs(1);
    if (!args) return std::unexpected(args.error());
    return MacroFunctionResult{Text{}};
}

MacroOutcome showMacro(MacroExpander &context) {
    auto popped = context.popToken();
    if (!popped) return std::unexpected(popped.error());
    return MacroFunctionResult{Text{}};
}

// ---- AMSMath 自动 \dots ----

// 上游 dotsByToken（跟随 token → 展开体）。
struct DotsByTokenEntry {
    TextView name;
    TextView body;
};

constexpr DotsByTokenEntry kDotsByToken[] = {
    {u",", u"\\dotsc"},
    {u"\\not", u"\\dotsb"},
    // \keybin@ checks for the following:
    {u"+", u"\\dotsb"},
    {u"=", u"\\dotsb"},
    {u"<", u"\\dotsb"},
    {u">", u"\\dotsb"},
    {u"-", u"\\dotsb"},
    {u"*", u"\\dotsb"},
    {u":", u"\\dotsb"},
    // Symbols whose definition starts with \DOTSB:
    {u"\\DOTSB", u"\\dotsb"},
    {u"\\coprod", u"\\dotsb"},
    {u"\\bigvee", u"\\dotsb"},
    {u"\\bigwedge", u"\\dotsb"},
    {u"\\biguplus", u"\\dotsb"},
    {u"\\bigcap", u"\\dotsb"},
    {u"\\bigcup", u"\\dotsb"},
    {u"\\prod", u"\\dotsb"},
    {u"\\sum", u"\\dotsb"},
    {u"\\bigotimes", u"\\dotsb"},
    {u"\\bigoplus", u"\\dotsb"},
    {u"\\bigodot", u"\\dotsb"},
    {u"\\bigsqcup", u"\\dotsb"},
    {u"\\And", u"\\dotsb"},
    {u"\\longrightarrow", u"\\dotsb"},
    {u"\\Longrightarrow", u"\\dotsb"},
    {u"\\longleftarrow", u"\\dotsb"},
    {u"\\Longleftarrow", u"\\dotsb"},
    {u"\\longleftrightarrow", u"\\dotsb"},
    {u"\\Longleftrightarrow", u"\\dotsb"},
    {u"\\mapsto", u"\\dotsb"},
    {u"\\longmapsto", u"\\dotsb"},
    {u"\\hookrightarrow", u"\\dotsb"},
    {u"\\doteq", u"\\dotsb"},
    // Symbols whose definition starts with \mathbin:
    {u"\\mathbin", u"\\dotsb"},
    // Symbols whose definition starts with \mathrel:
    {u"\\mathrel", u"\\dotsb"},
    {u"\\relbar", u"\\dotsb"},
    {u"\\Relbar", u"\\dotsb"},
    {u"\\xrightarrow", u"\\dotsb"},
    {u"\\xleftarrow", u"\\dotsb"},
    // Symbols whose definition starts with \DOTSI:
    {u"\\DOTSI", u"\\dotsi"},
    {u"\\int", u"\\dotsi"},
    {u"\\oint", u"\\dotsi"},
    {u"\\iint", u"\\dotsi"},
    {u"\\iiint", u"\\dotsi"},
    {u"\\iiiint", u"\\dotsi"},
    {u"\\idotsint", u"\\dotsi"},
    // Symbols whose definition starts with \DOTSX:
    {u"\\DOTSX", u"\\dotsx"},
};

TextView findDotsByToken(TextView name) {
    for (const auto &entry : kDotsByToken) {
        if (entry.name == name) return entry.body;
    }
    return TextView{};
}

// 上游 spaceAfterDots（\rightdelim@ / \extra@ / \extrap@ 的检查集合）。
constexpr std::u16string_view kSpaceAfterDots[] = {
    u")",        u"]",       u"\\rbrack", u"\\}",      u"\\rbrace",
    u"\\rangle", u"\\rceil", u"\\rfloor", u"\\rgroup", u"\\rmoustache",
    u"\\right",  u"\\bigr",  u"\\biggr",  u"\\Bigr",   u"\\Biggr",
    u"$",        u";",       u".",        u",",
};

bool inSpaceAfterDots(TextView name) {
    return std::find(std::begin(kSpaceAfterDots), std::end(kSpaceAfterDots), name) !=
           std::end(kSpaceAfterDots);
}

MacroOutcome dotsMacro(MacroExpander &context) {
    // AMSMath 自动 \dots：按后续 token 选 \dotso/\dotsc/\dotsb/\dotsi/\dotsx。
    Text thedots = u"\\dotso";
    auto nextToken = context.expandAfterFuture();
    if (!nextToken) return std::unexpected(nextToken.error());
    const TextView next = nextToken->text;
    if (const TextView mapped = findDotsByToken(next); !mapped.empty()) {
        thedots = Text{mapped};
    } else if (next.starts_with(u"\\not")) {
        thedots = u"\\dotsb";
    } else if (const auto *symbol = findSymbol(Mode::Math, next)) {
        // dotsbGroups = bin / rel
        if (symbol->group == u"bin" || symbol->group == u"rel") thedots = u"\\dotsb";
    }
    return MacroFunctionResult{Text{thedots}};
}

MacroOutcome dotsoMacro(MacroExpander &context) {
    auto next = context.future();
    if (!next) return std::unexpected(next.error());
    return MacroFunctionResult{Text{inSpaceAfterDots(next->text) ? u"\\ldots\\," : u"\\ldots"}};
}

MacroOutcome dotscMacro(MacroExpander &context) {
    // \dotsc 用 \extra@，另查 ';' 和 '.'，不查 ','。
    auto next = context.future();
    if (!next) return std::unexpected(next.error());
    return MacroFunctionResult{
        Text{(inSpaceAfterDots(next->text) && next->text != u",") ? u"\\ldots\\," : u"\\ldots"}};
}

MacroOutcome cdotsMacro(MacroExpander &context) {
    auto next = context.future();
    if (!next) return std::unexpected(next.error());
    return MacroFunctionResult{Text{inSpaceAfterDots(next->text) ? u"\\@cdots\\," : u"\\@cdots"}};
}

// ---- \tag@literal ----

MacroOutcome tagLiteralMacro(MacroExpander &context) {
    // 上游 if (context.macros.get("\\df@tag")) 取 JS 真值：空串体不算已定义。
    const auto existing = context.macros.get(u"\\df@tag");
    bool truthy = false;
    if (existing.has_value()) {
        if (const auto *text = std::get_if<Text>(&*existing)) {
            truthy = !text->empty();
        } else {
            truthy = true;
        }
    }
    if (truthy) return std::unexpected(makeError(u"Multiple \\tag"));
    return MacroFunctionResult{Text{u"\\gdef\\df@tag{\\text{#1}}"}};
}

// ---- braket.sty：\bra@ket / \bra@set ----

// 上游 braketHelper 的 midMacro：消费参数后在分组内临时定义的 | 与 \| 宏。
// one=true（\bra@set）在首个 |/\| 处恢复旧定义（nullopt 即删除）。
MacroFunction makeMidMacro(bool one, std::vector<Token> middle, std::vector<Token> middleDouble,
                           std::optional<MacroDefinition> oldMiddle,
                           std::optional<MacroDefinition> oldMiddleDouble, bool doubleInit) {
    return [one, middle = std::move(middle), middleDouble = std::move(middleDouble),
            oldMiddle = std::move(oldMiddle), oldMiddleDouble = std::move(oldMiddleDouble),
            doubleInit](MacroExpander &context) -> MacroOutcome {
        if (one) {
            // 只修改首个 | 或 \| 实例
            context.macros.set(u"|", oldMiddle);
            if (!middleDouble.empty()) {
                context.macros.set(u"\\|", oldMiddleDouble);
            }
        }
        bool doubled = doubleInit;
        if (!doubleInit && !middleDouble.empty()) {
            // 模拟 \@ifnextchar
            auto next = context.future();
            if (!next) return std::unexpected(next.error());
            if (next->text == u"|") {
                if (auto popped = context.popToken(); !popped) {
                    return std::unexpected(popped.error());
                }
                doubled = true;
            }
        }
        MacroExpansion expansion;
        expansion.numArgs = 0;
        if (doubled) {
            expansion.tokens = middleDouble;
        } else {
            expansion.tokens = middle;
        }
        return MacroFunctionResult{std::move(expansion)};
    };
}

// 上游 braketHelper(one)：消费四参（左、中、双中、右），在分组内定义
// |/\|，展开 [right, arg, left]（逆序）后收组返回。
MacroOutcome braketImpl(MacroExpander &context, bool one) {
    auto left = context.consumeArg();
    if (!left) return std::unexpected(left.error());
    auto middle = context.consumeArg();
    if (!middle) return std::unexpected(middle.error());
    auto middleDouble = context.consumeArg();
    if (!middleDouble) return std::unexpected(middleDouble.error());
    auto right = context.consumeArg();
    if (!right) return std::unexpected(right.error());
    const bool hasMiddleDouble = !middleDouble->tokens.empty();
    const auto oldMiddle = context.macros.get(u"|");
    const auto oldMiddleDouble = context.macros.get(u"\\|");
    context.macros.beginGroup();
    context.macros.set(u"|", MacroDefinition{makeMidMacro(one, middle->tokens, middleDouble->tokens,
                                                          oldMiddle, oldMiddleDouble, false)});
    if (hasMiddleDouble) {
        context.macros.set(u"\\|",
                           MacroDefinition{makeMidMacro(one, middle->tokens, middleDouble->tokens,
                                                        oldMiddle, oldMiddleDouble, true)});
    }
    auto body = context.consumeArg();
    if (!body) return std::unexpected(body.error());
    // [right, body, left]（逆序拼接）
    std::vector<Token> combined;
    combined.reserve(right->tokens.size() + body->tokens.size() + left->tokens.size());
    combined.insert(combined.end(), right->tokens.begin(), right->tokens.end());
    combined.insert(combined.end(), body->tokens.begin(), body->tokens.end());
    combined.insert(combined.end(), left->tokens.begin(), left->tokens.end());
    auto expanded = context.expandTokens(std::move(combined));
    if (!expanded) return std::unexpected(expanded.error());
    if (auto ended = context.macros.endGroup(); !ended) return std::unexpected(ended.error());
    std::reverse(expanded->begin(), expanded->end());  // 与栈序一致
    return MacroFunctionResult{MacroExpansion{.tokens = std::move(*expanded), .numArgs = 0}};
}

MacroOutcome braketKetMacro(MacroExpander &context) { return braketImpl(context, false); }

MacroOutcome braketSetMacro(MacroExpander &context) { return braketImpl(context, true); }

// ---- 查找表（与 tables::codeMacroNames() 一致，按名字升序）----

struct CodeMacroEntry {
    TextView name;
    CodeMacro macro;
};

}  // namespace

const CodeMacro *findCodeMacro(TextView name) {
    // 函数局部静态（magic static）：表里 std::function 的构造可能分配抛错，
    // 不放命名空间作用域静态初始化（bugprone-throwing-static-initialization）。
    static const CodeMacroEntry table[] = {
        {u"\\@firstoftwo", firstOfTwoMacro},
        {u"\\@ifnextchar", ifnextcharMacro},
        {u"\\@secondoftwo", secondOfTwoMacro},
        {u"\\TextOrMath", textOrMathMacro},
        {u"\\bra@ket", braketKetMacro},
        {u"\\bra@set", braketSetMacro},
        {u"\\cdots", cdotsMacro},
        {u"\\char", charMacro},
        {u"\\dots", dotsMacro},
        {u"\\dotsc", dotscMacro},
        {u"\\dotso", dotsoMacro},
        {u"\\errmessage", errmessageMacro},
        {u"\\expandafter", expandafterMacro},
        {u"\\message", messageMacro},
        {u"\\newcommand", newcommandMacro},
        {u"\\noexpand", noexpandMacro},
        {u"\\providecommand", providecommandMacro},
        {u"\\renewcommand", renewcommandMacro},
        {u"\\show", showMacro},
        {u"\\tag@literal", tagLiteralMacro},
    };
    for (const auto &entry : table) {
        if (entry.name == name) return &entry.macro;
    }
    return nullptr;
}

}  // namespace quicktex

#include "Lexer.h"

// 移植自上游 Lexer.ts。手写扫描器逐分支等价于上游 tokenRegex 在当前位置的
// 有序匹配，各分支注释标出对应正则片段：
//   1  "([ \r\n\t]+)"                          空白（token 文本为单个空格）
//   2  "\\\\(\n|[ \r\t]+\n?)[ \r\t]*"          控制空格（token 文本 "\\ "）
//   3  "([!-\[\\]-\u2027\u202A-\uD7FF\uF900-\uFFFF]…|代理对…|\\verb…|
//       控制字+尾随空白|控制符号)"             其余
// 单码元类不含反斜杠，故 '\' 直落到 verb/控制字/控制符号分支。

#include <expected>
#include <optional>

#include "quicktex/src/ParseError.h"
#include "quicktex/src/Text.h"

namespace quicktex {

namespace {

// 分支 1 的字符类 [ \r\n\t]。
bool isSpaceChar(const char16_t unit) {
    return unit == u' ' || unit == u'\r' || unit == u'\n' || unit == u'\t';
}

// 控制字的字符类 [a-zA-Z@]（[a-zA-Z] 用 Text.h 共享的 isAsciiLetter）。
bool isControlWordChar(const char16_t unit) { return isAsciiLetter(unit) || unit == u'@'; }

// 分支 2 的内层组 (\n|[ \r\t]+\n?)；返回内层组结束位置。
bool matchesControlSpaceInner(const TextView input, const std::size_t backslash,
                              std::size_t *innerEnd) {
    const std::size_t start = backslash + 1;
    if (start >= input.size()) return false;
    if (input[start] == u'\n') {
        *innerEnd = start + 1;
        return true;
    }
    std::size_t j = start;
    while (j < input.size() && (input[j] == u' ' || input[j] == u'\r' || input[j] == u'\t')) ++j;
    if (j == start) return false;
    if (j < input.size() && input[j] == u'\n') ++j;
    *innerEnd = j;
    return true;
}

// "[\u0300-\u036f]*"：贪心吞掉连续组合记号，返回结束位置。
std::size_t consumeCombiningMarks(const TextView input, std::size_t j) {
    while (j < input.size() && isCombiningMark(input[j])) ++j;
    return j;
}

// 单码元分支 "[!-\[\\]-\u2027\u202A-\uD7FF\uF900-\uFFFF]"。
// 末段上界 \uFFFF 即 char16_t 的类型上限，不再显式比较（恒真比较触发 gcc
// -Wtype-limits）。
bool matchesSingleCodeUnit(const char16_t unit) {
    return (unit >= 0x21 && unit <= 0x5B) || (unit >= 0x5D && unit <= 0x2027) ||
           (unit >= 0x202A && unit <= 0xD7FF) || unit >= 0xF900;
}

// input[start..] 是否等于字面量 literal。
bool hasLiteral(const TextView input, const std::size_t start, const TextView literal) {
    if (start + literal.size() > input.size()) return false;
    return input.substr(start, literal.size()) == literal;
}

// "\\\\verb\\*([^]).*?\\4" 与 "\\\\verb([^*a-zA-Z]).*?\\5" 的公共体：
// 从 delimAt 取任意分隔码元（verb 分支另排除 * 与字母），惰性扫描至首个
// 未跨行终止符的分隔符重现处；返回整个匹配的结束位置，失败 nullopt。
std::optional<std::size_t> matchVerbBody(const TextView input, const std::size_t delimAt,
                                         const char16_t delim) {
    std::size_t j = delimAt + 1;
    while (true) {
        if (j >= input.size()) return std::nullopt;
        if (input[j] == delim) return j + 1;
        if (isLineTerminator(input[j])) return std::nullopt;  // `.` 不跨行终止符
        ++j;
    }
}

// 当前位置不匹配任何分支：上游 `throw new ParseError("Unexpected character:
// '<input[pos]>'", new Token(input[pos], loc))`。
std::unexpected<ParseError> unexpectedCharacter(const std::shared_ptr<const Text> &inputPtr,
                                                const int pos) {
    const Token errorToken(Text(inputPtr->substr(static_cast<std::size_t>(pos), 1)),
                           SourceLocation{.input = inputPtr, .start = pos, .end = pos + 1});
    Text message = u"Unexpected character: '";
    message.push_back((*inputPtr)[static_cast<std::size_t>(pos)]);
    message.push_back(u'\'');
    return std::unexpected(makeError(message, errorToken));
}

}  // namespace

Lexer::Lexer(Text inputText) : m_input(std::make_shared<const Text>(std::move(inputText))) {
    // 上游构造器：catcodes = { "%": 14, "~": 13 }。
    m_catcodes.emplace(Text(u"%"), kCatcodeComment);
    m_catcodes.emplace(Text(u"~"), kCatcodeActive);
}

std::optional<int> Lexer::catcode(const TextView character) const {
    const auto it = m_catcodes.find(character);
    if (it == m_catcodes.end()) return std::nullopt;
    return it->second;
}

void Lexer::setCatcode(Text character, const int code) {
    m_catcodes.insert_or_assign(std::move(character), code);
}

std::optional<int> Lexer::combiningDiacriticalMarkRunStart(const TextView text) {
    std::size_t end = text.size();
    while (end > 0 && isCombiningMark(text[end - 1])) --end;
    if (end == text.size()) return std::nullopt;
    return static_cast<int>(end);
}

std::expected<Token, ParseError> Lexer::lex() {
    const TextView inputStr = input();
    const int pos = m_pos;
    const int inputLength = static_cast<int>(inputStr.size());
    if (pos >= inputLength) {
        // 上游：pos === input.length → Token("EOF", loc(pos, pos))。
        return Token(u"EOF", SourceLocation{.input = m_input, .start = pos, .end = pos});
    }

    const std::size_t p = static_cast<std::size_t>(pos);
    Token token;
    // 分支 1：空白（贪心整段吞掉，token 文本恒为一个空格）。
    if (isSpaceChar(inputStr[p])) {
        std::size_t j = p + 1;
        while (j < inputStr.size() && isSpaceChar(inputStr[j])) ++j;
        token = Token(Text(u" "),
                      SourceLocation{.input = m_input, .start = pos, .end = static_cast<int>(j)});
    } else if (inputStr[p] == u'\\') {
        // 分支 2：控制空格；内层组之后贪心吞 [ \r\t]*。
        std::size_t innerEnd = 0;
        if (matchesControlSpaceInner(inputStr, p, &innerEnd)) {
            std::size_t j = innerEnd;
            while (j < inputStr.size() &&
                   (inputStr[j] == u' ' || inputStr[j] == u'\r' || inputStr[j] == u'\t')) {
                ++j;
            }
            token =
                Token(Text(u"\\ "),
                      SourceLocation{.input = m_input, .start = pos, .end = static_cast<int>(j)});
        } else if (hasLiteral(inputStr, p, u"\\verb*") && p + 7 <= inputStr.size()) {
            // 分支 3a：\verb*（分隔码元任意，含行终止符）。
            const std::optional<std::size_t> end = matchVerbBody(inputStr, p + 6, inputStr[p + 6]);
            if (end.has_value()) {
                token = Token(
                    Text(inputStr.substr(p, *end - p)),
                    SourceLocation{.input = m_input, .start = pos, .end = static_cast<int>(*end)});
            }
        } else if (hasLiteral(inputStr, p, u"\\verb") && p + 6 <= inputStr.size()) {
            // 分支 3b：\verb（分隔码元排除 * 与字母）。
            const char16_t delim = inputStr[p + 5];
            const bool delimAllowed = delim != u'*' && !isAsciiLetter(delim);
            const std::optional<std::size_t> end =
                delimAllowed ? matchVerbBody(inputStr, p + 5, delim) : std::nullopt;
            if (end.has_value()) {
                token = Token(
                    Text(inputStr.substr(p, *end - p)),
                    SourceLocation{.input = m_input, .start = pos, .end = static_cast<int>(*end)});
            }
        }
        if (token.text.empty()) {
            // 分支 3c：控制字 \[a-zA-Z@]+，尾随空白计入 loc 但不计入文本。
            std::size_t wordEnd = p + 1;
            while (wordEnd < inputStr.size() && isControlWordChar(inputStr[wordEnd])) ++wordEnd;
            if (wordEnd > p + 1) {
                std::size_t end = wordEnd;
                while (end < inputStr.size() && isSpaceChar(inputStr[end])) ++end;
                token = Token(
                    Text(inputStr.substr(p, wordEnd - p)),
                    SourceLocation{.input = m_input, .start = pos, .end = static_cast<int>(end)});
            } else if (p + 1 < inputStr.size() && !isHighSurrogate(inputStr[p + 1]) &&
                       !isLowSurrogate(inputStr[p + 1])) {
                // 分支 3d：控制符号 \\[^\uD800-\uDFFF]。
                token = Token(
                    Text(inputStr.substr(p, 2)),
                    SourceLocation{.input = m_input, .start = pos, .end = static_cast<int>(p + 2)});
            }
        }
    } else if (matchesSingleCodeUnit(inputStr[p])) {
        // 分支 3e：单码元 + 连续组合记号。
        const std::size_t end = consumeCombiningMarks(inputStr, p + 1);
        token = Token(Text(inputStr.substr(p, end - p)),
                      SourceLocation{.input = m_input, .start = pos, .end = static_cast<int>(end)});
    } else if (p + 1 < inputStr.size() && isHighSurrogate(inputStr[p]) &&
               isLowSurrogate(inputStr[p + 1])) {
        // 分支 3f：合法代理对 + 连续组合记号。
        const std::size_t end = consumeCombiningMarks(inputStr, p + 2);
        token = Token(Text(inputStr.substr(p, end - p)),
                      SourceLocation{.input = m_input, .start = pos, .end = static_cast<int>(end)});
    }

    if (token.text.empty()) {
        return unexpectedCharacter(m_input, pos);
    }

    m_pos = token.loc.has_value() ? token.loc->end : pos + 1;

    // 上游 catcode 14：注释字符——吞到行尾后重词；无终止换行则按 EOF 处理
    // （commentAtEnd 在 strict ignore 下无副作用）。
    if (catcode(token.text) == kCatcodeComment) {
        const std::size_t nl = inputStr.find(u'\n', static_cast<std::size_t>(m_pos));
        if (nl == std::u16string_view::npos) {
            m_pos = static_cast<int>(inputStr.size());
        } else {
            m_pos = static_cast<int>(nl + 1);
        }
        return lex();
    }
    return token;
}

}  // namespace quicktex

#include "ParseError.h"

// 移植自上游 ParseError.ts：消息 = "KaTeX parse error: " + rawMessage +
// [ " at position N: " / " at end of input: " + 左上下文 + 逐码元下划线 +
//   右上下文 ]。position / length 按 UTF-16 码元计。

#include <string>

#include "quicktex/src/Nodes.h"

namespace quicktex {

namespace {

constexpr int kContextUnits = 15;       // 两侧上下文码元数（上游 15）
constexpr char16_t kEllipsis = 0x2026;  // …

// input.slice(start, end) 逐码元追加 U+0332（上游 /[^]/g 全码元替换）。
void appendUnderlined(Text *out, const TextView input, const int start, const int end) {
    for (int i = start; i < end; ++i) {
        out->push_back(input[static_cast<std::size_t>(i)]);
        out->push_back(u'\u0332');
    }
}

// 整数 → Text（整数的 ECMAScript ToString 就是十进制串）。
Text intToText(int value) {
    Text digits;
    if (value == 0) digits.push_back(u'0');
    while (value > 0) {
        digits.insert(digits.begin(), static_cast<char16_t>(u'0' + value % 10));
        value /= 10;
    }
    return digits;
}

ParseError buildError(const TextView rawMessage, const std::optional<SourceLocation> &loc) {
    Text message = u"KaTeX parse error: ";
    message += rawMessage;

    ParseError error;
    error.rawMessage = textToUtf8(rawMessage);
    int start = -1;
    int end = -1;
    if (loc.has_value() && loc->start <= loc->end && loc->input != nullptr) {
        const TextView input = *loc->input;
        const int inputLength = static_cast<int>(input.size());
        start = loc->start;
        end = loc->end;
        if (start == inputLength) {
            message += u" at end of input: ";
        } else {
            message += u" at position ";
            message += intToText(start + 1);
            message += u": ";
        }
        if (start > kContextUnits) {
            message.push_back(kEllipsis);
            message += input.substr(static_cast<std::size_t>(start - kContextUnits),
                                    static_cast<std::size_t>(kContextUnits));
        } else {
            message += input.substr(0, static_cast<std::size_t>(start));
        }
        appendUnderlined(&message, input, start, end);
        if (end + kContextUnits < inputLength) {
            message += input.substr(static_cast<std::size_t>(end),
                                    static_cast<std::size_t>(kContextUnits));
            message.push_back(kEllipsis);
        } else {
            message += input.substr(static_cast<std::size_t>(end));
        }
    }
    error.position = start;
    if (start >= 0 && end >= 0) {
        error.length = end - start;
    }
    error.message = textToUtf8(message);
    return error;
}

}  // namespace

ParseError makeError(const TextView rawMessage) { return buildError(rawMessage, std::nullopt); }

ParseError makeError(const TextView rawMessage, const Token &token) {
    return buildError(rawMessage, token.loc);
}

ParseError makeError(const TextView rawMessage, const SourceLocation &loc) {
    return buildError(rawMessage, std::optional<SourceLocation>(loc));
}

ParseError makeError(const TextView rawMessage, const Node &node) {
    return buildError(rawMessage, node.loc);
}

}  // namespace quicktex

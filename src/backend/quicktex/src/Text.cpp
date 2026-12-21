#include "Text.h"

// 内核文本原语。jsNumberToString 逐条对应 ECMAScript 规范
// Number::toString(x)（§6.1.6.1.20）：数字由最短往返数字 s 与十进制指数 n
// 唯一决定，再按 n/k 落进三种定式；s/n 由 std::to_chars 的最短往返输出解析。

#include <charconv>
#include <cmath>
#include <limits>
#include <string>
#include <system_error>

namespace quicktex {

namespace {

// 由 to_chars scientific 形式（"1.5e-07"）的最短尾数数字串解析出 ECMAScript 语义的 s（有效数字整数）与 n。
// 值 = s × 10^(n−k)，k 为 s 的十进制位数。
struct ShortestDigits {
    std::uint64_t digits = 0;  // s
    int count = 0;             // k
    int exponent = 0;          // n
};

ShortestDigits parseShortest(std::string_view formatted) {
    // 拆指数
    const std::size_t ePos = formatted.find('e');
    const std::string_view mantissa =
        ePos == std::string_view::npos ? formatted : formatted.substr(0, ePos);
    int exponent = 0;
    if (ePos != std::string_view::npos) {
        // to_chars 的指数恒带符号（"e+20"/"e-07"），from_chars 不认 '+'，先剥符号。
        std::string_view expText = formatted.substr(ePos + 1);
        bool negative = false;
        if (!expText.empty() && (expText.front() == '+' || expText.front() == '-')) {
            negative = expText.front() == '-';
            expText.remove_prefix(1);
        }
        std::from_chars(expText.data(), expText.data() + expText.size(), exponent);
        if (negative) exponent = -exponent;
    }

    // 全部数字（含小数点前后、含无效零）与小数点位置。
    char digitsText[32];
    int mantissaLength = 0;
    int pointPos = 0;
    bool seenPoint = false;
    for (const char ch : mantissa) {
        if (ch == '.') {
            seenPoint = true;
            continue;
        }
        if (ch >= '0' && ch <= '9') {
            digitsText[mantissaLength++] = ch;
            if (!seenPoint) ++pointPos;
        }
    }

    // 去掉尾部无效零：s 取最小位数（上游规范要求 k 尽量小）；有效数字
    // 至多 17 位，入 uint64 不会溢出。
    while (mantissaLength > 0 && digitsText[mantissaLength - 1] == '0') --mantissaLength;
    std::uint64_t digits = 0;
    for (int i = 0; i < mantissaLength; ++i) {
        digits = digits * 10 + static_cast<std::uint64_t>(digitsText[i] - '0');
    }
    // 前导零不占有效位（"005" 的 s 是 5，k=1）。
    int count = 0;
    for (std::uint64_t d = digits; d > 0; d /= 10) ++count;
    ShortestDigits out;
    out.digits = digits;
    out.count = count;
    // n − k = pointPos − mantissaLength + exponent
    out.exponent = count + pointPos - mantissaLength + exponent;
    return out;
}

}  // namespace

Text textFromCodePoint(const char32_t codePoint) {
    Text out;
    appendCodePoint(&out, codePoint);
    return out;
}

char32_t codePointAt(const TextView text, const std::size_t index) {
    if (index >= text.size()) return 0;
    const char16_t unit = text[index];
    if (isHighSurrogate(unit) && index + 1 < text.size() && isLowSurrogate(text[index + 1])) {
        return surrogatePairToCodePoint(unit, text[index + 1]);
    }
    return static_cast<char32_t>(unit);
}

int codeUnitWidth(const TextView text, const std::size_t index) {
    if (index >= text.size()) return 0;
    if (isHighSurrogate(text[index]) && index + 1 < text.size() &&
        isLowSurrogate(text[index + 1])) {
        return 2;
    }
    return 1;
}

void appendCodePoint(Text *const out, const char32_t codePoint) {
    if (codePoint < 0x10000) {
        out->push_back(static_cast<char16_t>(codePoint));
        return;
    }
    const char32_t offset = codePoint - 0x10000;
    out->push_back(static_cast<char16_t>(0xD800 + (offset >> 10)));
    out->push_back(static_cast<char16_t>(0xDC00 + (offset & 0x3FF)));
}

std::expected<Text, ParseError> utf8ToText(const std::string_view utf8) {
    Text out;
    out.reserve(utf8.size());
    std::size_t i = 0;
    const auto fail = []() {
        ParseError error;
        error.rawMessage = "Invalid UTF-8 input";
        error.message = "KaTeX parse error: " + error.rawMessage;
        return std::expected<Text, ParseError>(std::unexpected(error));
    };
    while (i < utf8.size()) {
        const auto byte0 = static_cast<unsigned char>(utf8[i]);
        // 序列长度与码点范围（拒绝过长编码）
        int length = 0;
        char32_t codePoint = 0;
        char32_t minValue = 0;
        if (byte0 < 0x80) {
            out.push_back(static_cast<char16_t>(byte0));
            ++i;
            continue;
        }
        if (byte0 >= 0xC2 && byte0 <= 0xDF) {
            length = 2;
            minValue = 0x80;
            codePoint = byte0 & 0x1F;
        } else if (byte0 >= 0xE0 && byte0 <= 0xEF) {
            length = 3;
            minValue = 0x800;
            codePoint = byte0 & 0x0F;
        } else if (byte0 >= 0xF0 && byte0 <= 0xF4) {
            length = 4;
            minValue = 0x10000;
            codePoint = byte0 & 0x07;
        } else {
            return fail();  // 0x80-0xC1 续字节冒充前导、0xF5-0xFF 非法
        }
        if (i + static_cast<std::size_t>(length) > utf8.size()) return fail();
        for (int j = 1; j < length; ++j) {
            const auto cont = static_cast<unsigned char>(utf8[i + static_cast<std::size_t>(j)]);
            if (cont < 0x80 || cont > 0xBF) return fail();
            codePoint = (codePoint << 6) | static_cast<char32_t>(cont & 0x3F);
        }
        if (codePoint < minValue || codePoint > 0x10FFFF) return fail();
        // 孤代理（WTF-8）照收成单个码元：JS 字符串允许任何码元序列。
        appendCodePoint(&out, codePoint);
        i += static_cast<std::size_t>(length);
    }
    return out;
}

std::string textToUtf8(const TextView text) {
    std::string out;
    out.reserve(text.size());
    for (std::size_t i = 0; i < text.size(); ++i) {
        const char32_t codePoint = codePointAt(text, i);
        i += static_cast<std::size_t>(codeUnitWidth(text, i)) - 1;
        if (codePoint < 0x80) {
            out.push_back(static_cast<char>(codePoint));
        } else if (codePoint < 0x800) {
            out.push_back(static_cast<char>(0xC0 | (codePoint >> 6)));
            out.push_back(static_cast<char>(0x80 | (codePoint & 0x3F)));
        } else if (codePoint < 0x10000) {
            out.push_back(static_cast<char>(0xE0 | (codePoint >> 12)));
            out.push_back(static_cast<char>(0x80 | ((codePoint >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (codePoint & 0x3F)));
        } else {
            out.push_back(static_cast<char>(0xF0 | (codePoint >> 18)));
            out.push_back(static_cast<char>(0x80 | ((codePoint >> 12) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | ((codePoint >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (codePoint & 0x3F)));
        }
    }
    return out;
}

std::string jsNumberToString(const double value) {
    if (std::isnan(value)) return "NaN";
    if (value == 0.0) return "0";  // ±0 → "0"
    if (value < 0) return "-" + jsNumberToString(-value);
    if (std::isinf(value)) return "Infinity";

    // 最短往返数字：与 ECMAScript 的 s/n 选择一致。
    char buffer[128];
    // scientific 形式给出最短尾数数字串（general 会在 f/e 等长时落回
    // 「精确值」的 f 形，与 ECMAScript 的 s/n 选择不一致，故不使用）。
    const std::to_chars_result result =
        std::to_chars(buffer, buffer + sizeof(buffer), value, std::chars_format::scientific);
    if (result.ec != std::errc()) return "NaN";  // 不可达：128 字节足够任何 double
    const ShortestDigits d =
        parseShortest(std::string_view(buffer, static_cast<std::size_t>(result.ptr - buffer)));

    std::string digits(std::to_string(d.digits));
    const int k = d.count;
    const int n = d.exponent;

    if (k <= n && n <= 21) {
        // 整数位补零（如 100、123456789123456790000）
        digits.append(static_cast<std::size_t>(n - k), '0');
        return digits;
    }
    if (n > 0 && n <= 21) {
        // 小数点插在第 n 位之后
        digits.insert(static_cast<std::size_t>(n), ".");
        return digits;
    }
    if (n > -6 && n <= 0) {
        return "0." + std::string(static_cast<std::size_t>(-n), '0') + digits;
    }
    // 指数形式：e 后恒带符号（"1e+21"、"1e-7"）
    const int exp = n - 1;
    std::string head = digits.substr(0, 1);
    if (k > 1) head += "." + digits.substr(1);
    return head + "e" + (exp >= 0 ? "+" : "-") + std::to_string(exp < 0 ? -exp : exp);
}

Text jsNumberToText(const double value) {
    return utf8ToText(jsNumberToString(value)).value_or(Text{});
}

// ---- 跨文件共享的 JS 字符串原语 ----

Text jsTrim(const TextView text) {
    std::size_t begin = 0;
    std::size_t end = text.size();
    while (begin < end && isJsWhitespace(text[begin])) ++begin;
    while (end > begin && isJsWhitespace(text[end - 1])) --end;
    return Text(text.substr(begin, end - begin));
}

namespace {

// jsStringToNumber 的 ECMAScript 文法辅助。

// HexDigit。
bool isHexDigit(const char16_t unit) {
    return (unit >= u'0' && unit <= u'9') || (unit >= u'A' && unit <= u'F') ||
           (unit >= u'a' && unit <= u'f');
}

int hexDigitValue(const char16_t unit) {
    if (unit >= u'0' && unit <= u'9') return unit - u'0';
    if (unit >= u'A' && unit <= u'F') return unit - u'A' + 10;
    return unit - u'a' + 10;
}

// DecimalDigits+：吃掉 [begin, end) 内的十进制数字，返回新的游标（无数字不前进）。
std::size_t consumeDecimalDigits(const TextView text, std::size_t begin, const std::size_t end) {
    while (begin < end && isAsciiDigit(text[begin])) ++begin;
    return begin;
}

// [begin, after) 的十进制数字按位累加（输入只有个位数量级，精度无损）。
double decimalValue(const TextView text, const std::size_t begin, const std::size_t after) {
    double value = 0;
    for (std::size_t i = begin; i < after; ++i) {
        value = value * 10.0 + static_cast<double>(text[i] - u'0');
    }
    return value;
}

}  // namespace

// ECMAScript `Number(string)`：两端去 JS 空白；空串 → 0；0x 十六进制、
// "Infinity"、十进制（含小数/指数）之外一律 NaN。
double jsStringToNumber(const TextView raw) {
    std::size_t trimBegin = 0;
    while (trimBegin < raw.size() && isJsWhitespace(raw[trimBegin])) ++trimBegin;
    std::size_t trimEnd = raw.size();
    while (trimEnd > trimBegin && isJsWhitespace(raw[trimEnd - 1])) --trimEnd;
    const TextView text = raw.substr(trimBegin, trimEnd - trimBegin);
    if (text.empty()) return 0.0;
    bool negative = false;
    std::size_t index = 0;
    if (text[0] == u'+' || text[0] == u'-') {
        negative = text[0] == u'-';
        index = 1;
    }
    const TextView rest = text.substr(index);
    if (rest == u"Infinity") {
        const double inf = std::numeric_limits<double>::infinity();
        return negative ? -inf : inf;
    }
    if (rest.size() >= 2 && rest[0] == u'0' && (rest[1] == u'x' || rest[1] == u'X')) {
        // HexIntegerLiteral：符号不参与十六进制字面量。
        const double nan = std::numeric_limits<double>::quiet_NaN();
        if (negative || rest.size() == 2) return nan;
        double value = 0;
        for (std::size_t i = 2; i < rest.size(); ++i) {
            if (!isHexDigit(rest[i])) return nan;
            value = value * 16.0 + static_cast<double>(hexDigitValue(rest[i]));
        }
        return value;
    }
    // DecimalLiteral：digits [. digits] [e[sign]digits] | . digits [e…] 。
    double value = 0;
    bool anyDigits = false;
    std::size_t cursor = 0;
    if (cursor < rest.size() && isAsciiDigit(rest[cursor])) {
        anyDigits = true;
        const std::size_t after = consumeDecimalDigits(rest, cursor, rest.size());
        value = decimalValue(rest, cursor, after);
        cursor = after;
    }
    if (cursor < rest.size() && rest[cursor] == u'.') {
        const std::size_t begin = cursor + 1;
        const std::size_t after = consumeDecimalDigits(rest, begin, rest.size());
        if (after > begin) {
            anyDigits = true;
            double scale = 0.1;
            for (std::size_t i = begin; i < after; ++i) {
                value += static_cast<double>(rest[i] - u'0') * scale;
                scale *= 0.1;
            }
        }
        cursor = after;
    }
    if (!anyDigits) return std::numeric_limits<double>::quiet_NaN();
    if (cursor < rest.size() && (rest[cursor] == u'e' || rest[cursor] == u'E')) {
        const std::size_t begin = cursor + 1;
        std::size_t expCursor = begin;
        bool exponentNegative = false;
        if (expCursor < rest.size() && (rest[expCursor] == u'+' || rest[expCursor] == u'-')) {
            exponentNegative = rest[expCursor] == u'-';
            ++expCursor;
        }
        const std::size_t after = consumeDecimalDigits(rest, expCursor, rest.size());
        if (after == expCursor) return std::numeric_limits<double>::quiet_NaN();
        const long long exponent =
            exponentNegative ? -static_cast<long long>(decimalValue(rest, expCursor, after))
                             : static_cast<long long>(decimalValue(rest, expCursor, after));
        value *= std::pow(10.0, static_cast<double>(exponent));
        cursor = after;
    }
    if (cursor != rest.size()) return std::numeric_limits<double>::quiet_NaN();
    return negative ? -value : value;
}

// JS parseFloat：跳过前导空白后取最长合法前缀；指数段残缺时回退游标
//（上游："1e" → 1，e 未被消费）；无数字得 NaN，这里以 nullopt 表达。
std::optional<double> jsParseFloat(const TextView text) {
    std::size_t i = 0;
    while (i < text.size() && isJsWhitespace(text[i])) ++i;
    bool negative = false;
    if (i < text.size() && (text[i] == u'+' || text[i] == u'-')) {
        negative = text[i] == u'-';
        ++i;
    }
    bool anyDigits = false;
    double value = 0.0;
    while (i < text.size() && isAsciiDigit(text[i])) {
        value = value * 10.0 + static_cast<double>(text[i] - u'0');
        ++i;
        anyDigits = true;
    }
    if (i < text.size() && text[i] == u'.') {
        ++i;
        double fraction = 0.1;
        while (i < text.size() && isAsciiDigit(text[i])) {
            value += static_cast<double>(text[i] - u'0') * fraction;
            fraction /= 10.0;
            ++i;
            anyDigits = true;
        }
    }
    if (!anyDigits) return std::nullopt;
    if (i < text.size() && (text[i] == u'e' || text[i] == u'E')) {
        const std::size_t save = i;
        ++i;
        bool exponentNegative = false;
        if (i < text.size() && (text[i] == u'+' || text[i] == u'-')) {
            exponentNegative = text[i] == u'-';
            ++i;
        }
        bool exponentDigits = false;
        double exponent = 0.0;
        while (i < text.size() && isAsciiDigit(text[i])) {
            exponent = exponent * 10.0 + static_cast<double>(text[i] - u'0');
            ++i;
            exponentDigits = true;
        }
        if (exponentDigits) {
            value *= std::pow(10.0, exponentNegative ? -exponent : exponent);
        } else {
            i = save;
        }
    }
    return negative ? -value : value;
}

// JS Number(十进制字面量)：from_chars 与 ECMAScript 同为正确舍入的
// 十进制→双精度转换（且不依赖 locale）。形态受文法约束
// （\d+(\.\d*)? 或 \.\d+），from_chars 不接受 '.' 打头，补 "0"。
double parseDecimal(const TextView digits) {
    std::string ascii;
    ascii.reserve(digits.size() + 1);
    if (!digits.empty() && digits.front() == u'.') ascii.push_back('0');
    for (const char16_t unit : digits) ascii.push_back(static_cast<char>(unit));
    double value = 0;
    const auto result = std::from_chars(ascii.data(), ascii.data() + ascii.size(), value);
    return result.ec == std::errc() ? value : 0.0;
}

Text escapeMarkup(const TextView text) {
    Text out;
    out.reserve(text.size());
    for (const char16_t unit : text) {
        switch (unit) {
            case u'&':
                out += u"&amp;";
                break;
            case u'>':
                out += u"&gt;";
                break;
            case u'<':
                out += u"&lt;";
                break;
            case u'"':
                out += u"&quot;";
                break;
            case u'\'':
                out += u"&#x27;";
                break;
            default:
                out.push_back(unit);
        }
    }
    return out;
}

}  // namespace quicktex

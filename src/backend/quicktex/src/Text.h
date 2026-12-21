#ifndef STEER_BACKEND_QUICKTEX_SRC_TEXT_H
#define STEER_BACKEND_QUICKTEX_SRC_TEXT_H

// 内核文本原语（无上游对应文件）。
//
// 内核一律 UTF-16 码元（与上游 JS 字符串语义一致：长度、切片、位置、代理对），
// API 边界为 UTF-8，孤代理项按 WTF-8 编解码（见下「编码边界」）。这里集中
// 提供：
//   - Text / TextView 别名与码元判定辅助（含上游正则字符类的显式改写）；
//   - UTF-8 ↔ UTF-16 转换；
//   - ECMAScript Number.prototype.toString 语义的 jsNumberToString（上游
//     MathML 属性里的尺寸数值全部经此序列化，禁用 std::to_string/format）；
//   - 各函数文件共用的 JS 字符串原语：TrimString 空白集与 trim、
//     Number(string) / parseFloat / Number(十进制字面量) 三种解析、
//     number → Text；
//   - utils.escape 对应的 escapeMarkup。

#include <cstddef>
#include <cstdint>
#include <expected>
#include <optional>
#include <string>
#include <string_view>

#include "quicktex/QuickTex.h"

namespace quicktex {

using Text = std::u16string;
using TextView = std::u16string_view;

// ---- 码元判定（JS 字符串按码元索引，这些是逐处等价的判定） ----

constexpr bool isHighSurrogate(char16_t unit) { return unit >= 0xD800 && unit <= 0xDBFF; }

constexpr bool isLowSurrogate(char16_t unit) { return unit >= 0xDC00 && unit <= 0xDFFF; }

// 上游 Lexer 的 combiningDiacriticalMarkString "[\u0300-\u036f]"。
constexpr bool isCombiningMark(char16_t unit) { return unit >= 0x0300 && unit <= 0x036F; }

// JS 正则 `.` 不匹配的行终止符（\n \r \u2028 \u2029）。
constexpr bool isLineTerminator(char16_t unit) {
    return unit == u'\n' || unit == u'\r' || unit == 0x2028 || unit == 0x2029;
}

// 上游正则字符类 [a-zA-Z]（Lexer 的控制字、Parser 的 \verb 边界等）。
constexpr bool isAsciiLetter(char16_t unit) {
    return (unit >= u'a' && unit <= u'z') || (unit >= u'A' && unit <= u'Z');
}

// 上游正则字符类 [a-z]（尺寸单位的两位小写字母）。
constexpr bool isAsciiLower(char16_t unit) { return unit >= u'a' && unit <= u'z'; }

// 上游正则字符类 \d（十进制数字）。
constexpr bool isAsciiDigit(char16_t unit) { return unit >= u'0' && unit <= u'9'; }

// 代理对合成码点；调用方保证 high/low 合法。
constexpr char32_t surrogatePairToCodePoint(char16_t high, char16_t low) {
    return 0x10000 + (static_cast<char32_t>(high) - 0xD800) * 0x400 +
           (static_cast<char32_t>(low) - 0xDC00);
}

// 码点 → UTF-16（BMP 一码元，astral 代理对两码元）。
[[nodiscard]] Text textFromCodePoint(char32_t codePoint);

// text[index] 处的码点：代理对合成一个码点，孤代理按原码元值返回。
// index 越界时返回 0（调用方在语义上保证不越界）。
[[nodiscard]] char32_t codePointAt(TextView text, std::size_t index);

// text[index] 处所占码元数：合法代理对为 2，其余 1。
[[nodiscard]] int codeUnitWidth(TextView text, std::size_t index);

// 把码点追加到 out（代理对拆分正确）。
void appendCodePoint(Text *out, char32_t codePoint);

// ---- 编码边界 ----
// JS 字符串是任意 UTF-16 码元序列，可含孤代理项；标准 UTF-8 表示不了它们。
// 边界约定采用 WTF-8：孤代理项编成 3 字节的代理区码点序列，出入无损，内核
// 看到的码元与上游逐一致。孤代理项确实会出现：错误上下文窗口按码元截断
// 输入，会把 astral 字符的代理对切成两半。

// UTF-8（含 WTF-8 孤代理）→ UTF-16。畸形输入（坏前导字节、坏续字节、过长
// 编码、越出 U+10FFFF、截断）返回错误；astral 码点拆成代理对。
[[nodiscard]] std::expected<Text, ParseError> utf8ToText(std::string_view utf8);

// UTF-16 → UTF-8（含 WTF-8 孤代理）。
[[nodiscard]] std::string textToUtf8(TextView text);

// ---- 上游 utils.ts ----

// ECMAScript Number.prototype.toString() 的逐字节等价实现：最短往返数字、
// 1e+21 / 1e-7 指数形式、-0 → "0"、"NaN" / "Infinity"。
[[nodiscard]] std::string jsNumberToString(double value);

// jsNumberToString 输出为 ASCII；并进 UTF-16 Text（utf8ToText 不会失败）。
// 对应上游模板字面量 `${number}` 一类的 number → string 拼接。
[[nodiscard]] Text jsNumberToText(double value);

// ---- 跨函数/环境文件共用的 JS 字符串原语（唯一落点；语义各不相同） ----

// ECMAScript WhiteSpace + LineTerminator 全集（String.prototype.trim 与
// 正则 \s 的剥离集合；0x2000–0x200A 即 Unicode Zs 类别的 USP 段）。
constexpr bool isJsWhitespace(char16_t unit) {
    return (unit >= 0x09 && unit <= 0x0D) || unit == 0x20 || unit == 0xA0 || unit == 0x1680 ||
           (unit >= 0x2000 && unit <= 0x200A) || unit == 0x2028 || unit == 0x2029 ||
           unit == 0x202F || unit == 0x205F || unit == 0x3000 || unit == 0xFEFF;
}

// JS String.prototype.trim：两端剥 isJsWhitespace 空白。
[[nodiscard]] Text jsTrim(TextView text);

// ECMAScript `Number(string)`（genfrac 的 styl 序号等）：两端去 JS 空白；
// 空串 → 0；0x 十六进制、"Infinity"、十进制（含小数/指数）之外一律 NaN。
[[nodiscard]] double jsStringToNumber(TextView raw);

// JS parseFloat（array 的 \cr 间距等）：跳过前导空白后取最长合法前缀
//（可选符号、十进制、小数、指数；指数段残缺时回退游标）；无数字得 NaN，
// 这里以 nullopt 表达。
[[nodiscard]] std::optional<double> jsParseFloat(TextView text);

// JS Number(十进制字面量)：from_chars 与 ECMAScript 同为正确舍入的十进制→
// 双精度转换（且不依赖 locale）。形态受文法约束（\d+(\.\d*)? 或 \.\d+），
// from_chars 不接受 '.' 打头，补 "0"。
[[nodiscard]] double parseDecimal(TextView digits);

// 上游 utils.escape：& < > " ' → &amp; &lt; &gt; &quot; &#x27;。
[[nodiscard]] Text escapeMarkup(TextView text);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_TEXT_H

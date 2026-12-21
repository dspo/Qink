#ifndef STEER_BACKEND_QUICKTEX_TABLES_TABLES_H
#define STEER_BACKEND_QUICKTEX_TABLES_TABLES_H

// 内置数据表契约（KaTeX 0.19.1）。同目录 *_table.cpp 由
// script/quicktex/gen-tables.ts 对上游源码求值后生成，禁止手改——
// 再生成步骤见 README.md。这里只声明只读视图；查找结构由使用方按需构建。
//
// 编码：Text 为 UTF-16 码元视图，与上游 JS 字符串一致。

#include <cstdint>
#include <span>
#include <string_view>

namespace quicktex::tables {

using Text = std::u16string_view;

// ---- symbols.ts ----
// name → {font, group, replace}。group 为解析节点类型（"mathord" / "textord" /
// "accent-token" / "op-token" / "spacing"）或原子族（"bin" / "rel" / "open" /
// "close" / "punct" / "inner"）。replace 为空即无替换。
struct SymbolDef {
    Text font;
    Text group;
    Text replace;
};

struct SymbolEntry {
    Text name;
    SymbolDef def;
};

// 按 name 升序（char16_t 字典序），键唯一；等于上游 symbols.math / symbols.text
// 的最终对象状态（含 defineSymbol 循环生成的宽字符项）。
[[nodiscard]] std::span<const SymbolEntry> mathSymbols();
[[nodiscard]] std::span<const SymbolEntry> textSymbols();

// 上游 extraLatin：仅作符号登记、不在字体里的 Latin-1 字母
inline constexpr Text extraLatin = u"\u00d0\u00de\u00fe";

// ---- macros.ts ----
// 字符串体宏（上游 _macros 中值为 string 的条目）。numArgs 由使用方按上游
// _getExpansion 语义从体文本推导（去掉 "##" 后统计 "#1"…"#n"）。
struct MacroEntry {
    Text name;
    Text body;
};

// 按 name 升序，键唯一
[[nodiscard]] std::span<const MacroEntry> stringMacros();

// 函数体宏的名字（上游 _macros 中值为 function 的条目）：必须由代码逐一
// 移植并登记；此表供自检核对无遗漏。按 name 升序。
[[nodiscard]] std::span<const Text> codeMacroNames();

// ---- fontMetricsData.js ----
struct CharacterMetrics {
    double depth;
    double height;
    double italic;
    double skew;
    double width;
};

// code 为键的 UTF-16 码元值（上游键是 charCode 的十进制串）
struct FontMetricEntry {
    std::uint32_t code;
    CharacterMetrics metrics;
};

struct FontMetrics {
    Text font;
    std::span<const FontMetricEntry> entries;  // 按 code 升序
};

// 字体顺序同上游对象键序
[[nodiscard]] std::span<const FontMetrics> fontMetrics();

// ---- unicodeSymbols.js ----
// NFC 预组合字符 → 分解的 TeX 序列（如 "Á" → "\\'A"）
struct UnicodeSymbolEntry {
    char32_t ch;
    Text tex;
};

// 按 ch 升序
[[nodiscard]] std::span<const UnicodeSymbolEntry> unicodeSymbols();

// ---- unicodeAccents.js ----
// 组合重音码元 → 文本/数学模式命令；math 为空表示仅文本模式可用
struct UnicodeAccent {
    char32_t mark;
    Text text;
    Text math;
};

// 顺序同上游对象键序
[[nodiscard]] std::span<const UnicodeAccent> unicodeAccents();

// ---- unicodeScripts.ts ----
// 受支持文种的码点区段（含两端）：scriptData 各文种区段拍平，按 from 升序
// 且互不重叠
struct ScriptBlock {
    char32_t from;
    char32_t to;
};

[[nodiscard]] std::span<const ScriptBlock> scriptBlocks();

// ---- unicodeSupOrSub.ts ----
// Unicode（下|上）标字符 → 替代文本；isSub 标记 unicodeSubRegEx 列出的
// 下标字符
struct SubSupEntry {
    char32_t ch;
    bool isSub;
    Text value;
};

// 按 ch 升序
[[nodiscard]] std::span<const SubSupEntry> subsAndSups();

// ---- stretchy.ts ----
// 可伸缩记号标签（不含首部反斜杠）→ MathML 码点；stretchyMathML 查表。
// 上游表里 \\cd* 三个键自带反斜杠，照录。
struct StretchyEntry {
    Text label;
    Text codePoint;
};

// 按 label 的 UTF-16 码元序升序
[[nodiscard]] std::span<const StretchyEntry> stretchyCodePoint();

}  // namespace quicktex::tables

#endif  // STEER_BACKEND_QUICKTEX_TABLES_TABLES_H

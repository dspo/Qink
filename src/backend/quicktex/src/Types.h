#ifndef STEER_BACKEND_QUICKTEX_SRC_TYPES_H
#define STEER_BACKEND_QUICKTEX_SRC_TYPES_H

// 基础类型（上游 types/index.ts、Style.ts、Settings.ts 与
// environments/array.ts 的类型定义；MathML 路径所需子集）。
//
// Style 的说明：上游 Style 是 8 个实例（4 size × cramped）的类，方法返回
// 另一个实例，cramped 变体参与 havingStyle 的恒等比较，无法压成 4 值枚举。
// 这里用 8 值枚举 + 常量函数逐一对应该 8 实例与 Style.ts 的全部方法。

#include <cmath>
#include <cstdint>
#include <optional>
#include <vector>

#include "quicktex/QuickTex.h"
#include "quicktex/src/Text.h"

namespace quicktex {

// ---- types/index.ts ----

// 各枚举里对应上游 "text" 的值（Mode / ArgType / StyleStr / Style / NodeKind）统一
// 命名为 Textual 而非 Text：scoped 枚举值虽不注入外层作用域，gcc 的 -Wshadow 仍
// 对「枚举值遮蔽同 namespace 的类型别名 quicktex::Text」告警（clang 不报），
// 严格警告门禁下整库编译失败。
enum class Mode : std::uint8_t { Math, Textual };

// LaTeX 参数类型。`Original` 即上游 "original"（undefined 的实义形式见 README）。
enum class ArgType : std::uint8_t {
    Color,
    Size,
    Url,
    Math,
    Textual,
    Hbox,
    Raw,
    Primitive,
    Original
};

// 上游 StyleStr："text" | "display" | "script" | "scriptscript"。
enum class StyleStr : std::uint8_t { Textual, Display, Script, ScriptScript };

// 上游 MathClass："mord" | "mop" | "mbin" | "mrel" | "mopen" | "mclose" | "mpunct" | "minner"。
enum class MathClass : std::uint8_t { Ord, Bin, Op, Rel, Open, Close, Punct, Inner };

// 上游 atoms.ts 的 Atom："bin" | "close" | "inner" | "open" | "punct" | "rel"。
enum class AtomFamily : std::uint8_t { Bin, Close, Inner, Open, Punct, Rel };

// 上游 DelimiterSize：1 | 2 | 3 | 4。
using DelimiterSize = int;

// 上游 Side："left" | "right"。
enum class Side : std::uint8_t { Left, Right };

struct Measurement {
    double number = 0;
    Text unit;
};

// ---- environments/array.ts ----

// 上游 AlignSpec：{type:"separator", separator} | {type:"align", align, pregap?, postgap?}。
struct AlignSpec {
    bool separator = false;         // true → type:"separator"
    Text separatorChar;             // separator 型："|" / "||"
    Text align;                     // align 型："l" / "c" / "r"
    std::optional<double> pregap;   // align 型，em
    std::optional<double> postgap;  // align 型，em
};

// 上游 ColSeparationType："align" | "alignat" | "gather" | "small" | "CD"。
enum class ColSeparationType : std::uint8_t { Align, Alignat, Gather, Small, Cd };

// ---- Style.ts ----

// 上游 8 个 Style 实例（id 见括号；size 为 0..3 的字号级，cramped 为挤排标志）。
enum class Style : std::uint8_t {
    Display,              // D  (id 0, size 0, uncramped)
    DisplayCramped,       // Dc (id 1, size 0, cramped)
    Textual,              // T  (id 2, size 1, uncramped)
    TextCramped,          // Tc (id 3, size 1, cramped)
    Script,               // S  (id 4, size 2, uncramped)
    ScriptCramped,        // Sc (id 5, size 2, cramped)
    ScriptScript,         // SS (id 6, size 3, uncramped)
    ScriptScriptCramped,  // SSc(id 7, size 3, cramped)
};

inline constexpr Style kDisplayStyle = Style::Display;            // 上游 Style.DISPLAY
inline constexpr Style kTextStyle = Style::Textual;               // 上游 Style.TEXT
inline constexpr Style kScriptStyle = Style::Script;              // 上游 Style.SCRIPT
inline constexpr Style kScriptScriptStyle = Style::ScriptScript;  // 上游 Style.SCRIPTSCRIPT

constexpr int styleId(const Style style) { return static_cast<int>(style); }
constexpr bool styleCramped(const Style style) {
    return style == Style::DisplayCramped || style == Style::TextCramped ||
           style == Style::ScriptCramped || style == Style::ScriptScriptCramped;
}
constexpr int styleSize(const Style style) {
    switch (style) {
        case Style::Display:
        case Style::DisplayCramped:
            return 0;
        case Style::Textual:
        case Style::TextCramped:
            return 1;
        case Style::Script:
        case Style::ScriptCramped:
            return 2;
        case Style::ScriptScript:
        case Style::ScriptScriptCramped:
            return 3;
    }
    return 0;
}

// 上游 sup/sub/fracNum/fracDen/cramp/text 换级表（Style.ts 底部的查找表）。
constexpr Style styleSup(const Style style) {
    constexpr Style kSup[8] = {Style::Script,       Style::ScriptCramped,
                               Style::Script,       Style::ScriptCramped,
                               Style::ScriptScript, Style::ScriptScriptCramped,
                               Style::ScriptScript, Style::ScriptScriptCramped};
    return kSup[styleId(style)];
}
constexpr Style styleSub(const Style style) {
    constexpr Style kSub[8] = {Style::ScriptCramped,       Style::ScriptCramped,
                               Style::ScriptCramped,       Style::ScriptCramped,
                               Style::ScriptScriptCramped, Style::ScriptScriptCramped,
                               Style::ScriptScriptCramped, Style::ScriptScriptCramped};
    return kSub[styleId(style)];
}
constexpr Style styleFracNum(const Style style) {
    constexpr Style kNum[8] = {Style::Textual,      Style::TextCramped,
                               Style::Script,       Style::ScriptCramped,
                               Style::ScriptScript, Style::ScriptScriptCramped,
                               Style::ScriptScript, Style::ScriptScriptCramped};
    return kNum[styleId(style)];
}
constexpr Style styleFracDen(const Style style) {
    constexpr Style kDen[8] = {Style::TextCramped,         Style::TextCramped,
                               Style::ScriptCramped,       Style::ScriptCramped,
                               Style::ScriptScriptCramped, Style::ScriptScriptCramped,
                               Style::ScriptScriptCramped, Style::ScriptScriptCramped};
    return kDen[styleId(style)];
}
constexpr Style styleCramp(const Style style) {
    constexpr Style kCramp[8] = {Style::DisplayCramped,      Style::DisplayCramped,
                                 Style::TextCramped,         Style::TextCramped,
                                 Style::ScriptCramped,       Style::ScriptCramped,
                                 Style::ScriptScriptCramped, Style::ScriptScriptCramped};
    return kCramp[styleId(style)];
}
constexpr Style styleText(const Style style) {
    constexpr Style kText[8] = {Style::Display,     Style::DisplayCramped, Style::Textual,
                                Style::TextCramped, Style::Textual,        Style::TextCramped,
                                Style::Textual,     Style::TextCramped};
    return kText[styleId(style)];
}

// 上游 isTight()：script/scriptscript 级。
constexpr bool styleIsTight(const Style style) { return styleSize(style) >= 2; }

// 上游 styling.ts 的 styleMap（StyleStr → Style 实例）。
constexpr Style styleFromStyleStr(const StyleStr styleStr) {
    switch (styleStr) {
        case StyleStr::Display:
            return kDisplayStyle;
        case StyleStr::Textual:
            return kTextStyle;
        case StyleStr::Script:
            return kScriptStyle;
        case StyleStr::ScriptScript:
            return kScriptScriptStyle;
    }
    return kTextStyle;
}

// 上游 isStyleStr：解析出的样式串是否合法（styling handler 用）。
[[nodiscard]] inline std::optional<StyleStr> styleStrFromString(const TextView name) {
    if (name == u"display") return StyleStr::Display;
    if (name == u"text") return StyleStr::Textual;
    if (name == u"script") return StyleStr::Script;
    if (name == u"scriptscript") return StyleStr::ScriptScript;
    return std::nullopt;
}

// ---- Settings.ts（子集；strict 固定 "ignore"，字段不存在） ----

struct Settings {
    bool displayMode = false;
    bool throwOnError = true;
    Text errorColor = u"#cc0000";
    double maxExpand = 1000;    // 可为 Infinity
    double maxSize = INFINITY;  // 可为 Infinity
    bool trust = false;
    bool globalGroup = false;
    bool colorIsTextColor = false;
    bool leqno = false;
    bool fleqn = false;
    // em。上游 renderToString 入口的缺省值是 0（SETTINGS_SCHEMA 无 default，
    // number 的隐式缺省）；0.05 只是上游 CLI 的默认，不属于本库的调用面。
    double minRuleThickness = 0;
};

// 上游 Settings.prototype.isTrusted(context)（Settings.ts）：url 上下文先做
// 协议校验（protocol == null 提前返回 false），随后 `Boolean(this.trust)`。
// trust 固定 false（README「移植约定」），任一 context 下两条路都汇于 false。
constexpr bool settingsIsTrusted() { return false; }

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_TYPES_H

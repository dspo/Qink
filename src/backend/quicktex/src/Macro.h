#ifndef STEER_BACKEND_QUICKTEX_SRC_MACRO_H
#define STEER_BACKEND_QUICKTEX_SRC_MACRO_H

// 移植自上游 defineMacro.ts：宏定义的数据类型与内置宏总表。
//
// 上游 MacroDefinition = string | MacroExpansion | function；这里的对应形态
// 是 Text / MacroExpansion / MacroFunction 的 variant。上游函数体宏返回
// string | MacroExpansion，对应 MacroFunctionResult；一切可失败路径经
// std::expected<…, ParseError>（无异常环境，见 README「移植约定」）。

#include <expected>
#include <functional>
#include <map>
#include <optional>
#include <variant>
#include <vector>

#include "quicktex/QuickTex.h"
#include "quicktex/src/Text.h"
#include "quicktex/src/Token.h"

namespace quicktex {

class MacroExpander;

// 上游 MacroExpansion：宏展开产物。tokens 与栈同序（逆序），pushTokens 直接
// 入栈；numArgs 为参数个数；delimiters 为 \def 定界参数的定界符（[0] 是
// 参数前的定界串，其后每个参数一串）；unexpandable 由 \let 设置。
struct MacroExpansion {
    std::vector<Token> tokens;
    int numArgs = 0;
    std::optional<std::vector<std::vector<Text>>> delimiters = std::nullopt;
    bool unexpandable = false;
};

// 上游 MacroArg：consumeArg 的结果（start/end 为参数首尾 token）。
struct MacroArg {
    std::vector<Token> tokens;  // 逆序（栈序）
    Token start;
    Token end;
};

// 上游宏函数的返回：字符串体（由 _getExpansion 再词出）或已展开体。
using MacroFunctionResult = std::variant<Text, MacroExpansion>;

// 上游 MacroContextInterface 的实参形态；函数体宏（CodeMacros 的内置宏与
// \bra@ket 动态定义的闭包）都以此签名调用。
using MacroFunction =
    std::function<std::expected<MacroFunctionResult, ParseError>(MacroExpander &)>;

// 上游 MacroDefinition = string | MacroExpansion | function。
using MacroDefinition = std::variant<Text, MacroExpansion, MacroFunction>;

// 上游 MacroMap：Namespace 各层的名字 → 定义映射（异构查找）。
using MacroMap = std::map<Text, MacroDefinition, std::less<>>;

// 上游 undefStack 的一层：键 → 旧值；absent 项对应 undefined（撤销即删除）。
using MacroUndefMap = std::map<Text, std::optional<MacroDefinition>, std::less<>>;

// 内置宏总表（上游 macros.ts 再导出的 _macros）：由 tables::stringMacros()
// 与 CodeMacros 的函数体宏合成，构建一次后共享只读；Namespace 的 builtins
// 层即此表（无进程级可变状态，见 README）。
[[nodiscard]] const MacroMap &builtinMacros();

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_MACRO_H

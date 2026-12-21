#ifndef STEER_BACKEND_QUICKTEX_SRC_CODEMACROS_H
#define STEER_BACKEND_QUICKTEX_SRC_CODEMACROS_H

// 上游 macros.ts（ macros.ts / functions/*.ts / environments/*.ts 里全部
// defineMacro 调用的最终 _macros 状态）中以函数定义的内置宏，即
// tables::codeMacroNames() 列出的 20 个：
//   \@firstoftwo \@ifnextchar \@secondoftwo \TextOrMath \bra@ket \bra@set
//   \cdots \char \dots \dotsc \dotso \errmessage \expandafter \message
//   \newcommand \noexpand \providecommand \renewcommand \show \tag@literal
// 其余 319 个字符串体宏经 tables::stringMacros() 进入 builtinMacros()。

#include "quicktex/src/Macro.h"
#include "quicktex/src/Text.h"

namespace quicktex {

// 内置函数体宏类型（同 MacroFunction）：context => string | MacroExpansion。
using CodeMacro = MacroFunction;

// 按名字查找内置函数体宏；未命中返回 nullptr。查找表构建一次后只读。
[[nodiscard]] const CodeMacro *findCodeMacro(TextView name);

}  // namespace quicktex

#endif  // STEER_BACKEND_QUICKTEX_SRC_CODEMACROS_H

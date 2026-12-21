#include "quicktex/src/Macro.h"

// 上游 macros.ts 再导出的 _macros 的静态合成：字符串体宏来自生成表
// tables::stringMacros()，函数体宏来自 CodeMacros 的移植（构建一次后只读，
// 无进程级可变状态，见 README）。

#include "quicktex/src/CodeMacros.h"
#include "quicktex/tables/Tables.h"

namespace quicktex {

const MacroMap &builtinMacros() {
    static const MacroMap macros = [] {
        MacroMap built;
        for (const auto &entry : tables::stringMacros()) {
            built.emplace(Text{entry.name}, MacroDefinition{Text{entry.body}});
        }
        for (const auto name : tables::codeMacroNames()) {
            if (const auto *code = findCodeMacro(name)) {
                built.emplace(Text{name}, MacroDefinition{*code});
            }
        }
        return built;
    }();
    return macros;
}

}  // namespace quicktex

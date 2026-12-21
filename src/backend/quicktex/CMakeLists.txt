# QuickTeX：KaTeX 0.19.1「TeX → MathML」路径的 C++ 实现（Qt 无关静态库）。
# 取代原生公式管线里的 vendored katex-qml.js（见 README.md）。
# 源文件按模块显式登记（不用 GLOB）；模块与上游文件的对应见 README.md。
add_library(steer-quicktex STATIC
    QuickTex.h
    # 生成表：script/quicktex/gen-tables.ts 的产物，禁止手改
    tables/Tables.h
    tables/symbols_table.cpp
    tables/macros_table.cpp
    tables/font_metrics_table.cpp
    tables/unicode_table.cpp
    tables/misc_table.cpp
    # 内核数据层：文本、类型、错误、分词、选项、单位、符号、节点、注册表
    src/QuickTex.cpp
    src/Text.h
    src/Text.cpp
    src/Types.h
    src/ParseError.h
    src/ParseError.cpp
    src/SourceLocation.h
    src/SourceLocation.cpp
    src/Token.h
    src/Token.cpp
    src/Lexer.h
    src/Lexer.cpp
    src/Options.h
    src/Options.cpp
    src/FontMetrics.h
    src/FontMetrics.cpp
    src/Units.h
    src/Units.cpp
    src/Unicode.h
    src/Unicode.cpp
    src/Symbols.h
    src/Symbols.cpp
    src/Stretchy.h
    src/Stretchy.cpp
    src/Nodes.h
    src/Nodes.cpp
    src/Utils.h
    src/Utils.cpp
    src/Function.h
    src/Function.cpp
    src/mathml/MathMLTree.h
    src/mathml/MathMLTree.cpp
    src/functions/Registers.h
    src/functions/Registry.cpp
    # 宏系统
    src/Macro.h
    src/Macro.cpp
    src/Namespace.h
    src/Namespace.cpp
    src/MacroExpander.h
    src/MacroExpander.cpp
    src/CodeMacros.h
    src/CodeMacros.cpp
    # 解析器
    src/Parser.h
    src/Parser.cpp
    # MathML 构建与符号节点 builder
    src/mathml/BuildMathML.h
    src/mathml/BuildMathML.cpp
    src/functions/symbolsOrd.cpp
    src/functions/symbolsOp.cpp
    src/functions/symbolsSpacing.cpp
    src/functions/ordgroup.cpp
    # 函数与环境（组间按上游 functions.ts 的 import 序，组内按依赖序）
    src/functions/Mclass.h
    src/functions/mclass.cpp
    src/functions/math.cpp
    src/functions/font.cpp
    src/functions/styling.cpp
    src/functions/sizing.cpp
    src/functions/pmb.cpp
    src/functions/char.cpp
    src/functions/verb.cpp
    src/functions/text.cpp
    src/functions/def.cpp
    src/functions/cr.cpp
    src/functions/environment.cpp
    src/functions/relax.cpp
    src/functions/hbox.cpp
    src/functions/htmlmathml.cpp
    src/functions/html.cpp
    src/functions/tag.cpp
    src/functions/Operatorname.h
    src/functions/op.cpp
    src/functions/operatorname.cpp
    src/functions/supsub.cpp
    src/functions/genfrac.cpp
    src/functions/phantom.cpp
    src/functions/smash.cpp
    src/functions/vcenter.cpp
    src/functions/kern.cpp
    src/functions/lap.cpp
    src/functions/raisebox.cpp
    src/functions/reflectbox.cpp
    src/functions/rule.cpp
    src/functions/mathchoice.cpp
    src/functions/delimsizing.cpp
    src/functions/sqrt.cpp
    src/functions/overline.cpp
    src/functions/underline.cpp
    src/functions/horizBrace.cpp
    src/functions/accent.cpp
    src/functions/accentunder.cpp
    src/functions/arrow.cpp
    src/functions/enclose.cpp
    src/functions/color.cpp
    src/functions/href.cpp
    src/functions/includegraphics.cpp
    src/environments/Cd.h
    src/environments/array.cpp
    src/environments/cd.cpp
)

target_include_directories(steer-quicktex PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/..")

# ---- 单元测试（Qt 无关；断言辅助见 tests/TestCheck.h）----
# 每个 quicktex_<name>_test 是独立可执行文件，登记为 ctest quicktex_<name>。
function(quicktex_unit_test name)
    add_executable(quicktex_${name}_test tests/${name}_test.cpp)
    target_link_libraries(quicktex_${name}_test PRIVATE steer-quicktex)
    set_target_properties(quicktex_${name}_test PROPERTIES
        RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    )
    add_test(NAME quicktex_${name} COMMAND quicktex_${name}_test)
endfunction()

quicktex_unit_test(macro)   # 宏系统：Namespace、MacroExpander、内置代码宏
quicktex_unit_test(parser)  # 解析器：Parser 本体与不触达函数 handler 的胶水输入
quicktex_unit_test(build)   # MathML 构建：手搭解析树对 golden 逐字节比对

# ---- quicktex_test：差分金测 + 单元测试（ctest: quicktex）----
# 金测语料 tests/fixtures/quicktex/golden.jsonl 由上游 KaTeX JS（pi-app 的
# katex@0.19.1）对同一语料求值生成：ok 用例 markup 逐字节一致，错误用例
# ok/error 一致。库本身 Qt 无关；仅测试用 Qt Core 读 JSONL。
qt_add_executable(quicktex_test
    tests/quicktex_test.cpp
)
target_link_libraries(quicktex_test PRIVATE
    steer-quicktex
    Qt6::Core
)
target_compile_definitions(quicktex_test PRIVATE
    STEER_QUICKTEX_GOLDEN_PATH="${CMAKE_CURRENT_SOURCE_DIR}/../../../tests/fixtures/quicktex/golden.jsonl"
)
set_target_properties(quicktex_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME quicktex COMMAND quicktex_test)

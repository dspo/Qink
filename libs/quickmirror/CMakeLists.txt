# QuickMirror — Qt Quick 编辑器底座（Steer.app 本仓自研，隔离 spike 完成后搬回；
# 许可与第三方出处见 README.md / LICENSE / NOTICE）。
# 分层：Core（不可变状态/事务/历史）→ Syntax（tree-sitter 语法层）
# → View（DisplayMap）→ Editor（EditorView QQuickItem + QML 模块 QuickMirror.Editor）。
# 根 CMakeLists 已备好 tree-sitter 核心与 ts_grammar_cpp。

# ---- Core：不可变文档模型与事务层（仅 QtCore）----
qt_add_library(quickmirror_core STATIC
    src/core/quickmirror/core/annotation.cpp
    src/core/quickmirror/core/annotation.h
    src/core/quickmirror/core/changeset.cpp
    src/core/quickmirror/core/changeset.h
    src/core/quickmirror/core/extension.cpp
    src/core/quickmirror/core/extension.h
    src/core/quickmirror/core/history.cpp
    src/core/quickmirror/core/history.h
    src/core/quickmirror/core/selection.cpp
    src/core/quickmirror/core/selection.h
    src/core/quickmirror/core/state.cpp
    src/core/quickmirror/core/state.h
    src/core/quickmirror/core/text.cpp
    src/core/quickmirror/core/text.h
    src/core/quickmirror/core/transaction.cpp
    src/core/quickmirror/core/transaction.h
    src/core/quickmirror/core/version.cpp
    src/core/quickmirror/core/version.h
)
add_library(QuickMirror::Core ALIAS quickmirror_core)
target_include_directories(quickmirror_core
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src/core>
)
target_link_libraries(quickmirror_core
    PUBLIC
        Qt6::Core
)
target_compile_definitions(quickmirror_core
    PRIVATE QUICKMIRROR_VERSION="${PROJECT_VERSION}"
)

# ---- View 层第一库：DisplayMap（仅 QtCore + 注入测量）----
qt_add_library(quickmirror_view STATIC
    src/view/display_map.cpp
    src/view/include/quickmirror/view/decorations.h
    src/view/include/quickmirror/view/display_map.h
)
add_library(QuickMirror::View ALIAS quickmirror_view)
target_include_directories(quickmirror_view
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src/view/include>
)
target_link_libraries(quickmirror_view
    PUBLIC
        Qt6::Core
        QuickMirror::Core
)

# ---- Syntax 层：tree-sitter 运行时复用 Steer 根 FetchContent 目标 ----
qt_add_library(quickmirror_syntax STATIC
    src/syntax/syntax_document.cpp
    src/syntax/syntax_language.cpp
    src/syntax/include/quickmirror/syntax/syntax.h
    src/syntax/include/quickmirror/syntax/syntax_document.h
    src/syntax/include/quickmirror/syntax/syntax_language.h
)
add_library(QuickMirror::Syntax ALIAS quickmirror_syntax)
target_include_directories(quickmirror_syntax
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src/syntax/include>
)
target_link_libraries(quickmirror_syntax
    PUBLIC
        Qt6::Core
        QuickMirror::Core
    PRIVATE
        tree-sitter
        ts_grammar_cpp
)

# 高亮查询：自研 queries/cpp/highlights.scm，编译期嵌入资源。
qt_add_resources(quickmirror_syntax "quickmirror_syntax_cpp_queries"
    PREFIX "/quickmirror/syntax"
    BASE ${CMAKE_CURRENT_SOURCE_DIR}/src/syntax
    FILES
        src/syntax/queries/cpp/highlights.scm
)
# 兜底查询：grammar 自带的 queries/highlights.scm（与 grammar 同许可来源）。
qt_add_resources(quickmirror_syntax "quickmirror_syntax_grammar_queries"
    PREFIX "/quickmirror/syntax/grammar"
    BASE ${ts_cpp_SOURCE_DIR}/queries
    FILES
        ${ts_cpp_SOURCE_DIR}/queries/highlights.scm
)

# ---- Editor：EditorView（QQuickItem）+ QML 模块 QuickMirror.Editor ----
qt_add_library(quickmirror_editor STATIC
    src/view/editor_view.cpp
    src/view/editor_view_accessible.cpp
    src/view/shared_editor_state.cpp
    src/view/syntax_theme.cpp
    src/view/include/quickmirror/view/editor_view.h
    src/view/include/quickmirror/view/shared_editor_state.h
    src/view/include/quickmirror/view/syntax_theme.h
    src/view/editor_view_accessible.h
)
add_library(QuickMirror::Editor ALIAS quickmirror_editor)

qt_add_qml_module(quickmirror_editor
    URI QuickMirror.Editor
    OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/QuickMirror/Editor
    SOURCES
        src/view/editor_view.cpp
        src/view/editor_view_accessible.cpp
        src/view/include/quickmirror/view/editor_view.h
        src/view/editor_view_accessible.h
)

target_include_directories(quickmirror_editor
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src/view/include>
    PRIVATE
        # QML 类型注册按 basename 包含头（<editor_view.h>），需该目录可达。
        ${CMAKE_CURRENT_SOURCE_DIR}/src/view/include/quickmirror/view
)

target_link_libraries(quickmirror_editor
    PUBLIC
        Qt6::Quick
        Qt6::Gui
        Qt6::QmlIntegration
        Qt6::Qml # 公开头 <QJSValue>（keyHandler 属性）
        QuickMirror::View
        QuickMirror::Syntax
        QuickMirror::Core
)

# QuickMirror 警告口径（-Wall -Wextra -Wpedantic -Werror -Wconversion -Wsign-conversion
# -Wformat=2）：暂不套 Steer 目录级额外告警（-Wshadow 等），与其现有代码风格基线
# 保持一致（见 script/lint-cpp.sh 对 libs/quickmirror 的说明）；第三方 tree-sitter /
# grammar 头经 SYSTEM include 隔离。
foreach(_qm_target quickmirror_core quickmirror_view quickmirror_syntax quickmirror_editor)
    if(MSVC)
        target_compile_options(${_qm_target} PRIVATE /W4 /permissive-)
    else()
        target_compile_options(${_qm_target} PRIVATE
            -Wall -Wextra -Wpedantic -Werror -Wconversion -Wsign-conversion -Wformat=2)
    endif()
endforeach()
unset(_qm_target)

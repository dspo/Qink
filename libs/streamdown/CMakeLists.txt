# StreamDown — C++/QML streaming Markdown rendering library
set(CMAKE_FIND_PACKAGE_TARGETS_GLOBAL ON)
find_package(cmark-gfm CONFIG REQUIRED)
find_package(cmark-gfm-extensions CONFIG REQUIRED)

qt_add_library(streamdown_core STATIC
    include/streamdown/types.h
    include/streamdown/renderer.h
    include/streamdown/parser.h
    src/render_internal.h
    src/renderer.cpp
    src/parser.cpp
)
add_library(StreamDown::Core ALIAS streamdown_core)
target_include_directories(streamdown_core
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
    PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/src
)
# cmark-gfm 静态库的链接顺序：extensions 的 table.c 引用 core 的 arena API
# （cmark_arena_push/pop），GNU ld 对静态库单遍解析，被依赖的 core 必须排在
# extensions 之后（Apple ld64 多遍扫描 archive，顺序不敏感——macOS 下此前的
# 反序也能链过，Linux 下报 undefined reference）。vcpkg 导出的 extensions
# imported target 未携带对 core 的 INTERFACE_LINK_LIBRARIES，顺序由这里保证。
if(TARGET libcmark-gfm_static AND TARGET libcmark-gfm-extensions_static)
    set(_streamdown_cmark_targets libcmark-gfm-extensions_static libcmark-gfm_static)
elseif(TARGET libcmark-gfm AND TARGET libcmark-gfm-extensions)
    set(_streamdown_cmark_targets libcmark-gfm-extensions libcmark-gfm)
else()
    message(FATAL_ERROR
        "cmark-gfm imported targets not found (expected libcmark-gfm[_static] and extensions)")
endif()
target_link_libraries(streamdown_core
    PUBLIC
        Qt6::Core
    PRIVATE
        ${_streamdown_cmark_targets}
)

qt_add_library(streamdown_quick STATIC
    include/streamdown/document.h
    include/streamdown/renderer_singleton.h
    src/document.cpp
    src/renderer_singleton.cpp
)
qt_add_qml_module(streamdown_quick
    URI StreamDown
    VERSION 1.0
    OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/StreamDown
    SOURCES
        include/streamdown/document.h
        src/document.cpp
        include/streamdown/renderer_singleton.h
        src/renderer_singleton.cpp
    QML_FILES
        qml/StreamBlockText.qml
        qml/StreamBlockCode.qml
        qml/StreamBlockMath.qml
        qml/StreamBlockView.qml
        qml/StreamMarkdown.qml
        qml/StreamRichText.qml
)
add_library(StreamDown::Quick ALIAS streamdown_quick)
target_include_directories(streamdown_quick
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
    PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/src
        ${CMAKE_CURRENT_SOURCE_DIR}/include/streamdown
)
target_link_libraries(streamdown_quick
    PUBLIC
        Qt6::Quick
        Qt6::Qml
        Qt6::QmlIntegration
        StreamDown::Core
)

if(NOT MSVC)
    foreach(_sd_target streamdown_core streamdown_quick)
        target_compile_options(${_sd_target} PRIVATE
            -Wall -Wextra -Wpedantic -Wshadow -Wnon-virtual-dtor -Wold-style-cast
            -Wcast-align -Woverloaded-virtual -Wconversion -Wsign-conversion -Werror)
    endforeach()
    unset(_sd_target)
else()
    foreach(_sd_target streamdown_core streamdown_quick)
        target_compile_options(${_sd_target} PRIVATE /W4 /permissive- /WX)
    endforeach()
    unset(_sd_target)
endif()

qt_add_executable(streamdown_core_test
    tests/core_test.cpp
)
target_link_libraries(streamdown_core_test PRIVATE
    StreamDown::Quick
    Qt6::Gui
)
add_test(NAME streamdown_core COMMAND streamdown_core_test)
set_tests_properties(streamdown_core PROPERTIES ENVIRONMENT "QT_QPA_PLATFORM=offscreen")

qt_add_executable(streamdown_bench
    tests/bench_streamdown.cpp
)
target_link_libraries(streamdown_bench PRIVATE
    StreamDown::Quick
    Qt6::Core
)
set_target_properties(streamdown_bench PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

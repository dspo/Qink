cmake_minimum_required(VERSION 3.24)

# ---- vcpkg 工具链解析（env 优先 → 主仓根平级 <主仓名>.vcpkg）----
# 安放约定见 docs/dependency-management.md：机器级 checkout 在主仓根平级
# （与 <主仓名>.worktrees/ 同款拓扑惯例），从 git-common-dir 锚定主仓根，
# 任意 worktree / tag 临时树解析到同一份，零环境配置。显式 -DCMAKE_TOOLCHAIN_FILE
# （script/bundle/pipeline.ts）与 VCPKG_ROOT 环境变量（CI / 自定义安装）不受
# 本块影响：二者在位时直接短路。必须发生在 project() 之前——工具链文件在
# project() 时才被读取，届时 vcpkg 会定义 VCPKG_TOOLCHAIN 并装清单包。
if(NOT DEFINED CMAKE_TOOLCHAIN_FILE)
    if(DEFINED ENV{VCPKG_ROOT} AND EXISTS "$ENV{VCPKG_ROOT}/scripts/buildsystems/vcpkg.cmake")
        set(CMAKE_TOOLCHAIN_FILE "$ENV{VCPKG_ROOT}/scripts/buildsystems/vcpkg.cmake")
    else()
        execute_process(
            COMMAND git rev-parse --path-format=absolute --git-common-dir
            WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
            OUTPUT_VARIABLE _steer_git_common_dir
            OUTPUT_STRIP_TRAILING_WHITESPACE
            ERROR_QUIET
            RESULT_VARIABLE _steer_git_result
        )
        if(_steer_git_result EQUAL 0 AND _steer_git_common_dir)
            # commondir = <主仓根>/.git：一次 PARENT_PATH 得主仓根，两次得其平级
            cmake_path(GET _steer_git_common_dir PARENT_PATH _steer_main_root)
            cmake_path(GET _steer_main_root PARENT_PATH _steer_main_parent)
            cmake_path(GET _steer_main_root FILENAME _steer_main_name)
            set(_steer_vcpkg_root "${_steer_main_parent}/${_steer_main_name}.vcpkg")
            if(EXISTS "${_steer_vcpkg_root}/scripts/buildsystems/vcpkg.cmake"
                    AND EXISTS "${_steer_vcpkg_root}/vcpkg")
                set(CMAKE_TOOLCHAIN_FILE "${_steer_vcpkg_root}/scripts/buildsystems/vcpkg.cmake")
            endif()
        endif()
        unset(_steer_git_common_dir)
        unset(_steer_git_result)
        unset(_steer_main_root)
        unset(_steer_main_parent)
        unset(_steer_main_name)
        unset(_steer_vcpkg_root)
    endif()
endif()

# C：tree-sitter 语法库 parser.c/scanner.c（P2，§3.2）随根工程编译
project(Steer VERSION 0.2.2 LANGUAGES C CXX)

# C++23：engine/harness 公开头用 std::expected，其 PUBLIC cxx_std_23 会传播给
# 消费者；三平台工具链（Apple Clang / GCC 13+ / MSVC 2022）完整支持。
# -X extensions OFF：统一 -std=c++23，不落到 GNU 扩展模式；
# -X export compile commands：clang-tidy / IDE 的编译数据库入口
#（AGENTS.instructions.md §1.1）。
set(CMAKE_CXX_STANDARD 23)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

# ---- 依赖工具链门禁（四层取料第 2 层，docs/dependency-management.md）----
# openssl/cmark-gfm 来自 vcpkg 清单模式（vcpkg.json）：工具链文件
# 负责清单 install 与搜索路径，没有它继续跑只会在半路报含糊的
# find_package 错误，configure 期就指路引导。
if(NOT DEFINED VCPKG_TOOLCHAIN)
    message(FATAL_ERROR
        "未检测到 vcpkg 工具链（VCPKG_TOOLCHAIN 未定义）。请按序执行：\n"
        "  sh script/setup-vcpkg.sh   # 引导 vcpkg 到主仓根平级 <主仓名>.vcpkg 并钉 baseline\n"
        "                            # （configure 自动解析该位置，无需 export）\n"
        "  sh script/setup-qt.sh      # Qt 官方二进制 6.12.0\n"
        "  export QT_ROOT_DIR=...     # 取上一条脚本末尾打印的值\n"
        "然后以 cmake --preset macos|linux|windows configure。\n"
        "自定义 vcpkg 安装可改用 export VCPKG_ROOT=<你的 checkout>。\n"
        "既有 build/ 请先删除再重配（CMake 不支持在原 cache 上切工具链）。\n"
        "政策与台账见 docs/dependency-management.md。")
elseif(STEER_PRESET_CONFIGURE AND NOT DEFINED ENV{QT_ROOT_DIR})
    # preset 是受管 configure 入口，它承诺 QT_ROOT_DIR 提供 Qt 官方二进制前缀。
    # 环境变量缺失时 $env{QT_ROOT_DIR} 展开成空 CMAKE_PREFIX_PATH，错误会推迟到
    # find_package(Qt6) 半路报含糊的 Could not find Qt6——与上面 vcpkg 缺失被
    # configure 期指路的体验对称。
    # 只对带 STEER_PRESET_CONFIGURE 标记的调用生效（CMakePresets.json 置位）：
    # script/bundle/pipeline.ts 显式传参而非走 preset（旧 tag 树不读 preset，
    # 且 macOS 上允许回落 CMake 默认搜索的 Homebrew Qt），不受本守卫约束。
    message(FATAL_ERROR
        "QT_ROOT_DIR 未设置（preset 用它给 CMAKE_PREFIX_PATH）。先执行：\n"
        "  sh script/setup-qt.sh     # 安装 Qt 官方二进制 6.12.0\n"
        "  export QT_ROOT_DIR=...    # 取脚本末尾打印的值（含 lib/cmake/Qt6 的目录）\n"
        "否则 CMake 会在 find_package(Qt6) 处报含糊错误。"
        "政策见 docs/dependency-management.md。")
endif()

# Widgets：Qt.labs.platform（托盘）在无原生托盘实现的平台走 Widgets 回退，
# Qt 文档要求使用该模块的应用链接 QtWidgets 并以 QApplication 起步
# ShaderTools：集成终端渲染管线的 .qsb（qt_add_shaders，PR4）
# 注：终端渲染核心走 Qt Quick 公共 Scene Graph API（自定义 QSGMaterial，
# §6.3），全程不触碰 GuiPrivate——不引入私有模块的版本绑定警告
# 下限与实际开发/CI 的 Qt 对齐（pi-harness-pitfalls §5：下限低于开发版本会踩 API 漂移）
# Shapes：mermaid flowchart 原生渲染（QtQuick.Shapes 矢量节点/边/菱形）
find_package(Qt6 6.12 REQUIRED COMPONENTS Quick Qml QuickControls2 QuickShapes WebEngineQuick WebChannel Widgets ShaderTools Gui Concurrent Network)

qt_standard_project_setup(REQUIRES 6.12)

# 更新下载/清单请求走 Qt6::Network；更新包 Ed25519 签名验证走 OpenSSL
# （vcpkg 显式声明，链接面可审计）。
find_package(OpenSSL REQUIRED)
# schema 2 macOS zip 的 raw deflate 解压（系统 zlib；macOS SDK / Linux 均自带）
find_package(ZLIB REQUIRED)

# install 段的 CMAKE_INSTALL_BINDIR/DATADIR 依赖它；显式 include 不依赖
# qt_standard_project_setup 顺手 include 的巧合（评审 r2 nit 2）
include(GNUInstallDirs)

# ---- 第三方工件 FetchContent（四层取料第 3 层，docs/dependency-management.md）----
# 上游发布工件（URL+SHA256 钉版）configure 期解包消费；SOURCE_SUBDIR 指向
# 不存在的目录 = 只解包不执行（tree-sitter 族确立的既有模式）。SHA256 双锚
# 纪律：此处的 URL_HASH 与 third_party/*/README.md 台账值必须同值；下载实算
# 不符即停，对照上游发布页核实后再动，不得猜。
include(FetchContent)
set(FETCHCONTENT_QUIET OFF)

# ghostty-vt 1.4.0（对齐 OpenCode Rune 终端）：三平台统一从上游 pin
# commit 的源码 tarball 构建后 vendored 入库（D3 例外；上游该版本没有官方
# 预编译工件）。布局 third_party/ghostty-vt/{macos,linux,windows}/；来源/
# commit/sha256/Zig 0.17.x/构建命令/产物校验和见 third_party/ghostty-vt/README.md。

# ---- libghostty-vt：集成终端 VT 仿真（clean-room 包装，非源码引入）----
# 预编译静态库的 imported target（ghostty-vt::ghostty-vt）与 smoke 校验目标
# 在子目录里定义；版本/来源/sha256/许可与 FetchContent 路线见
# third_party/ghostty-vt/README.md
add_subdirectory(third_party/ghostty-vt)

# ---- tree-sitter 语法高亮（P2）：核心 + 语法库白名单 ----
# 许可实证（逐仓 tag LICENSE 核验，全 MIT；核心内嵌 Unicode 数据为 Unicode-DFS-2016
# 宽松许可、非 copyleft，SPDX 清单如实披露）：
#   tree-sitter v0.27.2 / javascript v0.25.0 / python v0.25.0 / cpp v0.23.4 /
#   c v0.24.1 / bash v0.25.1 / json v0.24.8（P1 实验全链实证）+
#   rust v0.24.2 / go v0.25.0 / markdown v0.5.4 / typescript(+tsx) v0.23.2（P2 扩，
#   LICENSE 逐个实证 MIT 后纳入）。
# URL+SHA256 固定 tag tarball（本机 git 传输会卡死，实验已证）；SOURCE_SUBDIR 指向
# 不存在的目录 = 只解包不执行上游 CMakeLists（上游要 tree-sitter CLI 重生成
# parser.c，这里直接编译仓库内已生成的 parser.c/scanner.c）。
include(FetchContent)
set(FETCHCONTENT_QUIET OFF)
set(TREE_SITTER_FEATURE_WASM OFF CACHE BOOL "" FORCE)
# 全局共享变量按值保存恢复，只在本段 FetchContent configure 期间生效
#（lab 的 CACHE FORCE 写法在多子目录工程会波及 ghostty 等子工程的构建形态）
set(STEER_BUILD_SHARED_LIBS_SAVED "${BUILD_SHARED_LIBS}")
set(STEER_BUILD_TESTING_SAVED "${BUILD_TESTING}")
set(BUILD_SHARED_LIBS OFF)
set(BUILD_TESTING OFF)

FetchContent_Declare(tree_sitter
    URL https://github.com/tree-sitter/tree-sitter/archive/refs/tags/v0.27.2.tar.gz
    URL_HASH SHA256=356528363bf7fbad12a2cfeb5a2678c0118ef886a4d69ad9a379db5fdef0735f
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    EXCLUDE_FROM_ALL
)
FetchContent_Declare(ts_javascript
    URL https://github.com/tree-sitter/tree-sitter-javascript/archive/refs/tags/v0.25.0.tar.gz
    URL_HASH SHA256=9712fc283d3dc01d996d20b6392143445d05867a7aad76fdd723824468428b86
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    SOURCE_SUBDIR _upstream_cmake_not_used
)
FetchContent_Declare(ts_python
    URL https://github.com/tree-sitter/tree-sitter-python/archive/refs/tags/v0.25.0.tar.gz
    URL_HASH SHA256=4609a3665a620e117acf795ff01b9e965880f81745f287a16336f4ca86cf270c
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    SOURCE_SUBDIR _upstream_cmake_not_used
)
FetchContent_Declare(ts_cpp
    URL https://github.com/tree-sitter/tree-sitter-cpp/archive/refs/tags/v0.23.4.tar.gz
    URL_HASH SHA256=7a2c55afe3028f4105f25762ea58cc16537d1f5a1dcd9cca90410b3cd5d46051
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    SOURCE_SUBDIR _upstream_cmake_not_used
)
# tree-sitter-c 仅为查询叠加引入（不编译其 parser）：cpp 上游 highlights.scm
# 只有 70 行 C++ 增量节点，不含 comment/number/preproc，生态惯例是叠加 C query
FetchContent_Declare(ts_c
    URL https://github.com/tree-sitter/tree-sitter-c/archive/refs/tags/v0.24.1.tar.gz
    URL_HASH SHA256=25dd4bb3dec770769a407e0fc803f424ce02c494a56ce95fedc525316dcf9b48
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    SOURCE_SUBDIR _upstream_cmake_not_used
)
FetchContent_Declare(ts_bash
    URL https://github.com/tree-sitter/tree-sitter-bash/archive/refs/tags/v0.25.1.tar.gz
    URL_HASH SHA256=2e785a761225b6c433410ef9c7b63cfb0a4e83a35a19e0f2aec140b42c06b52d
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    SOURCE_SUBDIR _upstream_cmake_not_used
)
FetchContent_Declare(ts_json
    URL https://github.com/tree-sitter/tree-sitter-json/archive/refs/tags/v0.24.8.tar.gz
    URL_HASH SHA256=acf6e8362457e819ed8b613f2ad9a0e1b621a77556c296f3abea58f7880a9213
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    SOURCE_SUBDIR _upstream_cmake_not_used
)
FetchContent_Declare(ts_rust
    URL https://github.com/tree-sitter/tree-sitter-rust/archive/refs/tags/v0.24.2.tar.gz
    URL_HASH SHA256=061e90a539a55a6aa65dceb0ad6425c50ab1a6e3e6d4ba430e2795ed4550f10e
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    SOURCE_SUBDIR _upstream_cmake_not_used
)
FetchContent_Declare(ts_go
    URL https://github.com/tree-sitter/tree-sitter-go/archive/refs/tags/v0.25.0.tar.gz
    URL_HASH SHA256=2dc241b97872c53195e01b86542b411a3c1a6201d9c946c78d5c60c063bba1ef
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    SOURCE_SUBDIR _upstream_cmake_not_used
)
# markdown 只纳 block 语法（inline 是独立语言，走 injections 组合本期不做——
# 残差记录：md 块内行内代码/强调以词法器回退观感为准）
FetchContent_Declare(ts_markdown
    URL https://github.com/tree-sitter-grammars/tree-sitter-markdown/archive/refs/tags/v0.5.4.tar.gz
    URL_HASH SHA256=481ce2c1cce7b1130bc8455c186052bd0fa461f1ff488666994c6a3da7fca2ac
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    SOURCE_SUBDIR _upstream_cmake_not_used
)
# typescript 仓库双语法：typescript/ 与 tsx/ 各有 parser.c+scanner.c，
# 查询共用根目录 queries/highlights.scm
FetchContent_Declare(ts_typescript
    URL https://github.com/tree-sitter/tree-sitter-typescript/archive/refs/tags/v0.23.2.tar.gz
    URL_HASH SHA256=2c4ce711ae8d1218a3b2f899189298159d672870b5b34dff5d937bed2f3e8983
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    SOURCE_SUBDIR _upstream_cmake_not_used
)
FetchContent_MakeAvailable(tree_sitter
    ts_javascript ts_python ts_cpp ts_c ts_bash ts_json ts_rust ts_go ts_markdown ts_typescript)

# 第三方（上游 CMake 定义的非 IMPORTED 目标）include 目录对消费方按 SYSTEM 处理，
# 避免严格警告（-Wconversion/-Wold-style-cast 等）被上游头文件噪声污染门禁。
if(TARGET tree-sitter)
    get_target_property(_steer_ts_inc tree-sitter INTERFACE_INCLUDE_DIRECTORIES)
    if(_steer_ts_inc)
        set_target_properties(tree-sitter PROPERTIES
            INTERFACE_SYSTEM_INCLUDE_DIRECTORIES "${_steer_ts_inc}")
    endif()
    unset(_steer_ts_inc)
endif()

set(BUILD_SHARED_LIBS "${STEER_BUILD_SHARED_LIBS_SAVED}")
set(BUILD_TESTING "${STEER_BUILD_TESTING_SAVED}")

# ---- zstd（schema 2 Linux 多帧 tar.zst 的客户端单帧解压）----
# 优先 vcpkg 清单 / 系统 CMake 包（vcpkg.json 显式声明 zstd，随 baseline 1.6.0）；
# flatpak 沙箱没有 vcpkg 清单时回退 FetchContent 1.6.0（URL+SHA256 双锚，见
# third_party/zstd/README.md 与 docs/dependency-management.md D5）。
option(STEER_ZSTD_FORCE_FETCHCONTENT
    "Use FetchContent zstd instead of find_package(zstd) (flatpak offline staging pins 1.6.0)" OFF)
set(STEER_ZSTD_TARGET "")
if(NOT STEER_ZSTD_FORCE_FETCHCONTENT)
    find_package(zstd CONFIG QUIET)
    foreach(_steer_zstd_candidate zstd::libzstd zstd::libzstd_static zstd::libzstd_shared
            libzstd_static libzstd)
        if(TARGET ${_steer_zstd_candidate})
            set(STEER_ZSTD_TARGET ${_steer_zstd_candidate})
            break()
        endif()
    endforeach()
endif()
if(NOT STEER_ZSTD_TARGET)
    set(ZSTD_BUILD_PROGRAMS OFF CACHE BOOL "" FORCE)
    set(ZSTD_BUILD_TESTS OFF CACHE BOOL "" FORCE)
    set(ZSTD_BUILD_CONTRIB OFF CACHE BOOL "" FORCE)
    set(ZSTD_BUILD_SHARED OFF CACHE BOOL "" FORCE)
    set(ZSTD_BUILD_STATIC ON CACHE BOOL "" FORCE)
    set(ZSTD_LEGACY_SUPPORT OFF CACHE BOOL "" FORCE)
    set(ZSTD_MULTITHREAD_SUPPORT OFF CACHE BOOL "" FORCE)
    FetchContent_Declare(zstd
        URL https://github.com/facebook/zstd/releases/download/v1.6.0/zstd-1.6.0.tar.gz
        URL_HASH SHA256=2ba599ae2a257976278e7e71e998433a387bfd18aa7b78678229fd5d84f5e9b8
        SOURCE_SUBDIR build/cmake
        DOWNLOAD_EXTRACT_TIMESTAMP TRUE
        EXCLUDE_FROM_ALL
    )
    FetchContent_MakeAvailable(zstd)
    if(TARGET libzstd_static)
        set(STEER_ZSTD_TARGET libzstd_static)
        get_target_property(_steer_zstd_inc libzstd_static INTERFACE_INCLUDE_DIRECTORIES)
        if(_steer_zstd_inc)
            set_target_properties(libzstd_static PROPERTIES
                INTERFACE_SYSTEM_INCLUDE_DIRECTORIES "${_steer_zstd_inc}")
        endif()
        unset(_steer_zstd_inc)
    endif()
endif()
if(NOT STEER_ZSTD_TARGET)
    message(FATAL_ERROR "zstd library target not found (vcpkg/system package or FetchContent fallback)")
endif()

# 每个语法库编译为独立静态库；parser.c/scanner.c 是仓库内已生成产物，不经 CLI
function(ts_add_grammar target source_dir)
    add_library(${target} STATIC "${source_dir}/src/parser.c")
    if(EXISTS "${source_dir}/src/scanner.c")
        target_sources(${target} PRIVATE "${source_dir}/src/scanner.c")
    endif()
    target_include_directories(${target} PRIVATE "${source_dir}/src")
    set_target_properties(${target} PROPERTIES
        POSITION_INDEPENDENT_CODE ON
        C_STANDARD 11
        C_STANDARD_REQUIRED ON
    )
endfunction()

ts_add_grammar(ts_grammar_javascript "${ts_javascript_SOURCE_DIR}")
ts_add_grammar(ts_grammar_python "${ts_python_SOURCE_DIR}")
ts_add_grammar(ts_grammar_cpp "${ts_cpp_SOURCE_DIR}")
ts_add_grammar(ts_grammar_bash "${ts_bash_SOURCE_DIR}")
ts_add_grammar(ts_grammar_json "${ts_json_SOURCE_DIR}")
ts_add_grammar(ts_grammar_rust "${ts_rust_SOURCE_DIR}")
ts_add_grammar(ts_grammar_go "${ts_go_SOURCE_DIR}")
ts_add_grammar(ts_grammar_markdown "${ts_markdown_SOURCE_DIR}/tree-sitter-markdown")
ts_add_grammar(ts_grammar_typescript "${ts_typescript_SOURCE_DIR}/typescript")
ts_add_grammar(ts_grammar_tsx "${ts_typescript_SOURCE_DIR}/tsx")

set(TS_GRAMMAR_LIBS
    tree-sitter
    ts_grammar_javascript
    ts_grammar_python
    ts_grammar_cpp
    ts_grammar_bash
    ts_grammar_json
    ts_grammar_rust
    ts_grammar_go
    ts_grammar_markdown
    ts_grammar_typescript
    ts_grammar_tsx
)

# highlights.scm 查询随上游 MIT 仓库进 qrc（TsHighlighter 运行期按语言加载）
set(TS_QUERY_FILES
    "${ts_javascript_SOURCE_DIR}/queries/highlights.scm"
    "${ts_python_SOURCE_DIR}/queries/highlights.scm"
    "${ts_cpp_SOURCE_DIR}/queries/highlights.scm"
    "${ts_c_SOURCE_DIR}/queries/highlights.scm"
    "${ts_bash_SOURCE_DIR}/queries/highlights.scm"
    "${ts_json_SOURCE_DIR}/queries/highlights.scm"
    "${ts_rust_SOURCE_DIR}/queries/highlights.scm"
    "${ts_go_SOURCE_DIR}/queries/highlights.scm"
    "${ts_markdown_SOURCE_DIR}/tree-sitter-markdown/queries/highlights.scm"
    "${ts_typescript_SOURCE_DIR}/queries/highlights.scm"
)
set(TS_QUERY_ALIASES javascript.scm python.scm cpp.scm c.scm bash.scm json.scm
    rust.scm go.scm markdown.scm typescript.scm)
list(LENGTH TS_QUERY_FILES ts_query_count)
math(EXPR ts_query_last "${ts_query_count} - 1")
foreach(ts_i RANGE 0 ${ts_query_last})
    list(GET TS_QUERY_FILES ${ts_i} ts_file)
    list(GET TS_QUERY_ALIASES ${ts_i} ts_alias)
    set_source_files_properties("${ts_file}" PROPERTIES QT_RESOURCE_ALIAS "${ts_alias}")
    list(APPEND TS_QUERY_ALIAS_FILES "${ts_file}")
endforeach()

# ---- quickjs-ng v0.18.0（mermaid 全语法服务，泳道 Q）：FetchContent 源码吸收 ----
# vcpkg 端口滞后在 0.16.x，「没有合意版本」口径归第 3 层例外 D1
# （docs/dependency-management.md）；回迁触发器：vcpkg ≥ 0.18 时迁。
# 只复用静态库代码（目标 qjs）：MermaidService 自建 JSRuntime/JSContext，
# 进程内独立实例，与任何 sidecar/引擎宿主能力无涉。
set(QJS_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(QJS_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(QJS_ENABLE_INSTALL OFF CACHE BOOL "" FORCE)
FetchContent_Declare(quickjs
    GIT_REPOSITORY https://github.com/quickjs-ng/quickjs
    GIT_TAG        v0.18.0
    GIT_SHALLOW    TRUE)
FetchContent_MakeAvailable(quickjs)
# qjs 的 PUBLIC include 对消费方按 SYSTEM（第三方头文件不污染严格警告门禁）。
if(TARGET qjs)
    get_target_property(_steer_qjs_inc qjs INTERFACE_INCLUDE_DIRECTORIES)
    if(_steer_qjs_inc)
        set_target_properties(qjs PROPERTIES
            INTERFACE_SYSTEM_INCLUDE_DIRECTORIES "${_steer_qjs_inc}")
    endif()
    unset(_steer_qjs_inc)
endif()

# ---- Piano 高亮 C++ 类型（hl/）：TsHighlighter（tree-sitter）与 AnsiHighlighter
#（ghostty-vt SGR 解析）——同组源码被三个目标复用（Steer 主应用 / hl_test 回归 /
# ts_shots 截图台架），清单收敛为变量
set(STEER_HL_SOURCES
    Steer/piano/hl/TsHighlighter.h
    Steer/piano/hl/TsHighlighter.cpp
    Steer/piano/hl/AnsiHighlighter.h
    Steer/piano/hl/AnsiHighlighter.cpp
    # 回退词法器 C++ 单例（原 Steer/piano/Highlight.js 迁入）
    Steer/piano/hl/Highlight.h
    Steer/piano/hl/Highlight.cpp
)

# ctest 根入口：enable_testing() 若只在子目录调用，构建根不会生成
# CTestTestfile.cmake，`ctest` 在 build/ 下找不到 Steer 的测试
enable_testing()

# ---- QuickMirror 编辑器底座（libs/quickmirror，本仓自研，Apache-2.0）----
# Composer 输入区编辑引擎：Core/Syntax/View/Editor 静态库 +
# QML 模块 QuickMirror.Editor。依赖上文 FetchContent 的 tree-sitter /
# ts_grammar_cpp。位于严格警告目录配置之前：沿用该目录现有警告集（与其代码风格基线同批收敛）
# （libs/quickmirror/CMakeLists.txt 内），不叠加 Steer 额外告警项。
add_subdirectory(libs/quickmirror)

# ---- 项目 C++ 严格警告（AGENTS.instructions.md §1.1）----
# 第三方 add_subdirectory（ghostty-vt）均已在此前处理完毕；目录级选项只作用于
# 此后创建的本仓根目标。
include("${CMAKE_CURRENT_SOURCE_DIR}/cmake/SteerStrictWarnings.cmake")
steer_enable_strict_warnings_directory()

# ---- QuickTeX（src/backend/quicktex，Qt 无关静态库 + quicktex_test）----
# KaTeX 0.19.1「TeX → MathML」路径的 C++ 实现，取代原生公式管线里的
# vendored katex-qml.js；位于严格警告目录配置之后，套用本仓告警集。
add_subdirectory(src/backend/quicktex)

# ---- StreamDown（libs/streamdown，C++/QML 流式 Markdown 渲染库）----
add_subdirectory(libs/streamdown)

set_source_files_properties(Steer/Theme.qml Steer/ShellStore.qml Steer/WebAppProfile.qml
    Steer/BrowserProfile.qml
    Steer/PixelGrid.qml Steer/HostNotifier.qml
    # 弹层锚定算术单例（StyledMenu.popupAttachedTo / Popover 共用的选边规则）
    Steer/PopupAnchor.qml
    Steer/piano/PianoTokens.qml Steer/piano/PianoRichTextStyle.qml
    PROPERTIES QT_QML_SINGLETON_TYPE TRUE
)

# NativeFolderPicker 的 macOS 分册是 Obj-C++（NSOpenPanel）：.cpp 以
# objective-c++ 语义编译（工程语言只有 C/C++，.mm 会让非 Apple 平台在
# project() 阶段找 OBJCXX 编译器而失败）
if(APPLE)
    # 列表形式（分号分隔）：整体字符串会被当成单个选项，clang 收到
    # "-x objective-c++" 连体报 language not recognized
    set_source_files_properties(src/backend/NativeFolderPicker.cpp PROPERTIES
        COMPILE_OPTIONS "-x;objective-c++")
    # SystemNotifier 的 macOS 分册同样是 Obj-C++（UserNotifications，issues-1208 issue_6）
    set_source_files_properties(src/backend/host/SystemNotifier.cpp PROPERTIES
        COMPILE_OPTIONS "-x;objective-c++")
    # DockBadge 的 macOS 分册同样是 Obj-C++（NSDockTile.badgeLabel，issues-1207 issue_2）
    set_source_files_properties(src/backend/host/DockBadge.cpp PROPERTIES
        COMPILE_OPTIONS "-x;objective-c++")
endif()

# ---- 品牌图标（resources/brand/，复用  crates/steer-app/resources 同品牌资产）----
# 应用图标是平台元数据而非 qrc 资源：
#   macOS：icns 进 bundle Resources + MACOSX_BUNDLE_ICON_FILE（plist 模板已引用该变量）；
#   Windows：ico 经 .rc 编进 exe；Linux：hicolor 安装规则见文末。
# 运行时图标（托盘/窗口）另行走 qt_add_resources。资产再生成入口
# script/gen-brand-icons.sh（icns 按 Apple 网格 824/1024 留白、ico 满幅多尺寸）。
set(MACOSX_BUNDLE_ICON_FILE app-icon.icns)
set(STEER_ICON_MACOS "${CMAKE_CURRENT_SOURCE_DIR}/resources/brand/app-icon.icns")
set_source_files_properties(${STEER_ICON_MACOS} PROPERTIES
    MACOSX_PACKAGE_LOCATION "Resources")

# Bundled font assets are single-sourced in @steer/theme (theme/assets/fonts;
# provenance/license ledgers live in each family directory). Defined early:
# qt_add_executable collects the OFL texts as bundle resources. License file
# names carry the family prefix so flat distribution dirs never collide.
# pi-app's web fonts are the exception: they are npm package assets
# (@fontsource-variable), carried with their own license texts in the
# pi-app-font-licenses section below.
set(STEER_TERMINAL_FONT_DIR "${CMAKE_CURRENT_SOURCE_DIR}/theme/assets/fonts/jetbrains-mono")
set(STEER_GEIST_FONT_DIR "${CMAKE_CURRENT_SOURCE_DIR}/theme/assets/fonts/geist")
set_source_files_properties(
    "${STEER_TERMINAL_FONT_DIR}/JetBrainsMono-OFL.txt"
    "${STEER_GEIST_FONT_DIR}/Geist-OFL.txt"
    PROPERTIES MACOSX_PACKAGE_LOCATION "Resources")

# ---- steer-terminal：集成终端静态库（复杂度隔离施工第四项）----
# PTY / 身份探针 / vt 编排 / 渲染核心 / 字体的独立 target：源码清单单点拥有
# （此前 Steer 与七个终端测试目标各自重复罗列同一批源文件），Qt/ghostty
# 依赖在 target 上声明一次（Core/Gui/Quick + vendored ghostty-vt，无 Qml/无
# 私有模块——Renderer 走公共 Scene Graph API，§6.3）。
# 边界（照复杂度隔离系列「库形态」判据）：
#   * TerminalItem 不入本库——它是 QML_ELEMENT 入口件，须留在 Steer 的
#     qt_add_qml_module 里做类型注册（QML 面唯一终端类型；Q_PROPERTY 全
#     原语，无自定义类型暴露），经本库公开头消费；render_test 同理自带它
#     （QQuickRenderControl 验证路径需要真实 Item）。
#   * LoginShellEnv 拆独立 OBJECT 库：TerminalSession（本库）与 SidecarRuntime、
#     sidecar_runtime_test 三方共享的 helper——对象库单一编译，Steer 与终端
#     测试经 steer-terminal PUBLIC 传递拿对象，sidecar 测试直链本对象库而
#     不拖入 ghostty/Quick。（既有第四份副本：sheet_bridge_base_runner 台架
#     是独立 QML 模块镜像、不链本库，自带编译无双符号风险，不属本清单管辖）
#   * Pty.h / TerminalSession.h 的 QML_ELEMENT 死注解随迁移除（QML 面零
#     引用、无属性暴露，类型登记从未被消费）——QtQml 依赖随之收窄。
add_library(steer-login-shell-env OBJECT
    src/backend/LoginShellEnv.h
    src/backend/LoginShellEnv.cpp
)
target_include_directories(steer-login-shell-env PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/src/backend")
# Qt 头路径随 PUBLIC 传播给消费方（sidecar 测试直链时也要编 LoginShellEnv.h）
target_link_libraries(steer-login-shell-env PUBLIC Qt6::Core)
add_library(steer-terminal STATIC
    src/backend/terminal/Pty.h
    src/backend/terminal/Pty.cpp
    src/backend/terminal/PtyPosix.cpp
    src/backend/terminal/PtyConPty.cpp
    src/backend/terminal/TermProfile.h
    src/backend/terminal/TermProfile.cpp
    src/backend/terminal/Types.h
    src/backend/terminal/Theme.h
    src/backend/terminal/Theme.cpp
    src/backend/terminal/GhosttyVt.h
    src/backend/terminal/GhosttyTerminal.h
    src/backend/terminal/GhosttyTerminal.cpp
    src/backend/terminal/Marks.h
    src/backend/terminal/Marks.cpp
    src/backend/terminal/RenderExtract.h
    src/backend/terminal/RenderExtract.cpp
    src/backend/terminal/VtCore.h
    src/backend/terminal/VtCore.cpp
    src/backend/terminal/Compress.h
    src/backend/terminal/Compress.cpp
    src/backend/terminal/Selection.h
    src/backend/terminal/Selection.cpp
    src/backend/terminal/Find.h
    src/backend/terminal/Find.cpp
    src/backend/terminal/InputEncode.h
    src/backend/terminal/InputEncode.cpp
    src/backend/terminal/ui/TerminalLinks.h
    src/backend/terminal/ui/TerminalLinks.cpp
    src/backend/terminal/ui/TerminalUx.h
    src/backend/terminal/ui/TerminalUx.cpp
    src/backend/terminal/ui/TerminalRowCache.h
    src/backend/terminal/ui/TerminalRowCache.cpp
    src/backend/terminal/ShellIntegration.h
    src/backend/terminal/ShellIntegration.cpp
    src/backend/terminal/integration_bash_generated.inc
    src/backend/terminal/integration_pwsh_generated.inc
    src/backend/terminal/authority/ReplayBuffer.h
    src/backend/terminal/authority/ReplayBuffer.cpp
    src/backend/terminal/authority/TerminalAuthority.h
    src/backend/terminal/authority/TerminalAuthority.cpp
    src/backend/terminal/session/ConnectionState.h
    src/backend/terminal/session/ConnectionState.cpp
    src/backend/terminal/session/PublishState.h
    src/backend/terminal/session/PublishState.cpp
    src/backend/terminal/TerminalSession.h
    src/backend/terminal/session/TerminalSession.h
    src/backend/terminal/session/TerminalSession.cpp
    src/backend/terminal/GlyphAtlas.h
    src/backend/terminal/GlyphAtlas.cpp
    src/backend/terminal/TerminalRenderer.h
    src/backend/terminal/TerminalRenderer.cpp
    src/backend/terminal/TerminalFont.h
    src/backend/terminal/TerminalFont.cpp
)
target_include_directories(steer-terminal PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/src/backend")
set_target_properties(steer-terminal PROPERTIES POSITION_INDEPENDENT_CODE ON)
target_link_libraries(steer-terminal PUBLIC
    Qt6::Core
    # TerminalSession 选中即拷贝经 QClipboard（体验批 B #1）+ GlyphAtlas 的
    # QTextLayout/QImage 光栅化
    Qt6::Gui
    # TerminalRenderer 的 QSGMaterial/QSGGeometryNode 场景图（公共 API）
    Qt6::Quick
    # vt 仿真（TerminalSession 的接线对象）
    ghostty-vt::ghostty-vt
    # LoginShellEnv 对象库（对象随 PUBLIC 传播给 Steer 与终端测试）
    steer-login-shell-env
)
# QRhi 公共头（atlas 增量纹理上传：QSGTexture::rhiTexture() +
# QRhiResourceUpdateBatch::uploadTexture；非 GuiPrivate）。Qt 把 rhi/ 装进
# QtGui 版本化头目录：framework 布局在 QtGui.framework/Headers/<ver>/QtGui/rhi，
# 普通布局在 include/QtGui/<ver>/QtGui/rhi。
find_path(STEER_QRHI_INCLUDE_DIR
    NAMES rhi/qrhi.h
    HINTS
        "${Qt6Gui_DIR}/../../../include/QtGui/${Qt6Core_VERSION}/QtGui"
        "${Qt6Gui_DIR}/../../../lib/QtGui.framework/Headers/${Qt6Core_VERSION}/QtGui"
        "${Qt6Gui_DIR}/../../../include/QtGui/${QT6_INSTALL_VERSION}/QtGui"
    PATH_SUFFIXES rhi
)
if(NOT STEER_QRHI_INCLUDE_DIR)
    # 某些包管理器把 rhi 直接放在 include/QtGui/rhi 或 QtGui.framework/Headers/rhi
    find_path(STEER_QRHI_INCLUDE_DIR
        NAMES rhi/qrhi.h
        HINTS
            "${Qt6Gui_DIR}/../../../include/QtGui"
            "${Qt6Gui_DIR}/../../../lib/QtGui.framework/Headers"
    )
endif()
if(NOT STEER_QRHI_INCLUDE_DIR)
    message(FATAL_ERROR "找不到 Qt Gui 公共 RHI 头 rhi/qrhi.h（atlas 增量上传需要）")
endif()
target_include_directories(steer-terminal PRIVATE "${STEER_QRHI_INCLUDE_DIR}")

# rc.exe 以构建目录为工作目录解析 .rc 里的相对路径，能否回落 .rc 所在目录
# 是版本行为——configure_file 注入 ico 绝对路径，不赌 rc 版本
set(STEER_ICON_WINDOWS "")
if(WIN32)
    set(STEER_APP_ICON_ICO "${CMAKE_CURRENT_SOURCE_DIR}/resources/brand/app-icon.ico")
    set(STEER_ICON_WINDOWS "${CMAKE_CURRENT_BINARY_DIR}/app-icon.rc")
    configure_file(resources/brand/app-icon.rc.in ${STEER_ICON_WINDOWS} @ONLY)
endif()

qt_add_executable(Steer
    src/main.cpp
    src/selftest.cpp
    # 自检按组合拆分（纯移动）：共享夹具/工具见 selftest_util.h，入口 run() 仍在 selftest.cpp
    src/selftest_capabilities.cpp
    src/selftest_browser_context.cpp
    src/selftest_sheet_exposure.cpp
    src/selftest_codespace.cpp
    src/selftest_events.cpp
    src/selftest_notify.cpp
    src/selftest_badge.cpp
    src/selftest_pi.cpp
    src/selftest_settings.cpp
    src/selftest_shell.cpp
    src/selftest_terminal.cpp
    src/selftest_quickidea.cpp
    src/selftest_piano.cpp
    ${STEER_ICON_MACOS}
    ${STEER_ICON_WINDOWS}
    # OFL-1.1 requires the license text to travel with the fonts (macOS
    # bundle Resources; qrc + Unix install cover the other forms)
    "${STEER_TERMINAL_FONT_DIR}/JetBrainsMono-OFL.txt"
    "${STEER_GEIST_FONT_DIR}/Geist-OFL.txt"
)

# ---- SteerUpdater：独立于被替换应用的 out-of-process apply helper ----
# 仅 POSIX + 系统工具、不链接 Qt；打包时随包（macOS Contents/Helpers，Linux
# tar 根 Helpers/），主应用退出后由它完成替换/解包/回滚/重启。Windows 不构建
# 更新 helper（本仓更新范围仅 macOS/Linux）。
if(UNIX)
    add_executable(steer-updater
        src/updater/main.cpp
        src/updater/TreeFs.cpp
        src/updater/TreeFs.h
        src/backend/update/TreeManifest.cpp
        src/backend/update/TreeManifest.h
    )
    target_include_directories(steer-updater PRIVATE src/backend)
    set_target_properties(steer-updater PROPERTIES
        OUTPUT_NAME "SteerUpdater"
        RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    )
    # helper 独立复核 apply-job 内更新包的 Ed25519 签名（主应用验签不能替代
    # helper 自身对任务完整性的信任边界）；静态链接 libcrypto，复制到 state 目录后
    # 不依赖应用 bundle 内动态库。
    target_link_libraries(steer-updater PRIVATE OpenSSL::Crypto)
    if(APPLE)
        add_dependencies(Steer steer-updater)
        add_custom_command(TARGET Steer POST_BUILD
            COMMAND ${CMAKE_COMMAND} -E make_directory "$<TARGET_BUNDLE_CONTENT_DIR:Steer>/Helpers"
            COMMAND ${CMAKE_COMMAND} -E copy_if_different
                "$<TARGET_FILE:steer-updater>"
                "$<TARGET_BUNDLE_CONTENT_DIR:Steer>/Helpers/SteerUpdater"
            COMMENT "Copy SteerUpdater helper into Steer.app/Contents/Helpers"
        )
    endif()
endif()

# Linux：可执行文件 build/Steer 与本模块默认输出目录 build/Steer/ 同路撞车
#（macOS 可执行在 bundle 里无碰撞）——非 Apple 平台把 QML 模块产物挪到
# Steer-qml（render2_shots 的 OUTPUT_DIRECTORY 消歧同思路）；run-qml-tests.sh
# 的模块副本拷贝按 uname 同步取对应目录。
if(APPLE)
    set(STEER_QML_MODULE_DIR "${CMAKE_CURRENT_BINARY_DIR}/Steer")
else()
    set(STEER_QML_MODULE_DIR "${CMAKE_CURRENT_BINARY_DIR}/Steer-qml")
endif()

qt_add_qml_module(Steer
    URI Steer
    VERSION 1.0
    OUTPUT_DIRECTORY "${STEER_QML_MODULE_DIR}"
    SOURCES
        # 浏览器纯逻辑 C++ 单例（QML JS 迁入）：
        # BrowserUa = Chrome 兼容 UA derive；Omnibox = 地址栏启发式 + SettingsStore 消费
        src/backend/browser/BrowserUa.h
        src/backend/browser/BrowserUa.cpp
        src/backend/browser/Omnibox.h
        src/backend/browser/Omnibox.cpp
        # 浏览器上下文（选区/元素点选 → 有界 agent 可读 JSON 快照；demo 回显）
        src/backend/browser/BrowserContext.h
        src/backend/browser/BrowserContext.cpp
        src/backend/browser/BrowserPageBridge.h
        src/backend/browser/BrowserPageBridge.cpp
        src/backend/browser/BrowserScripts.h
        src/backend/browser/BrowserScripts.cpp
        # BrowserSheetApi：浏览器 sheet 的 SheetExposure 实现（首个暴露自身 API 的 kind）
        src/backend/browser/BrowserSheetApi.h
        src/backend/browser/BrowserSheetApi.cpp
        # TerminalSheetApi：集成终端的 SheetExposure 实现（terminal.v1）
        src/backend/terminal/TerminalSheetApi.h
        src/backend/terminal/TerminalSheetApi.cpp
        # 宿主注意力投影（原 Steer/AttentionRegistry.qml 迁入 C++）：EventBus
        # attention 事实的单一登记，toast/系统通知/dock badge 只读消费
        src/backend/host/AttentionRegistry.h
        src/backend/host/AttentionRegistry.cpp
        # suggest 触发形状/模糊排序/参数与文件源（原 SuggestSources.js 迁入 C++）
        Steer/piano/suggest/SuggestSources.h
        Steer/piano/suggest/SuggestSources.cpp
        # ModelPicker 纯逻辑（原 ModelPicker.qml 内嵌 JS 迁入 C++）
        Steer/piano/ModelPickerLogic.h
        Steer/piano/ModelPickerLogic.cpp
        # QueuePanel 纯逻辑（拖拽落点/重排/mock 归一/分隔线/闪光差分）
        Steer/piano/QueueReorderLogic.h
        Steer/piano/QueueReorderLogic.cpp
        # 分叉 graph 布局纯逻辑（四期：自根向下的树，子树宽度递归）
        Steer/piano/ForkGraphLayout.h
        Steer/piano/ForkGraphLayout.cpp
        # 引用批注载荷纯逻辑（原 QuoteComposer.qml 内嵌 JS 迁入 C++）
        Steer/piano/annotate/QuoteComposerLogic.h
        Steer/piano/annotate/QuoteComposerLogic.cpp
        # 转录图片引用装载（issues-1222 #3：行快照 imagesJson 的 id → 字节反解，LRU 有界）
        src/backend/piano/ImageCache.h
        src/backend/piano/ImageCache.cpp
        # 转录图片 image:// provider + 就地看图器几何/开合位（issues-1222 #3 段三）
        src/backend/piano/TranscriptImageProvider.h
        src/backend/piano/TranscriptImageProvider.cpp
        src/backend/piano/ImageViewerGeometry.h
        src/backend/piano/ImageViewerState.h
        src/backend/piano/ImageViewerState.cpp
        # composer 粘贴图片归一化边界件（issues-1222 #3 段二：离 UI 线程解码/缩放/重编）
        src/backend/piano/ImageAttachment.h
        src/backend/piano/ImageAttachment.cpp
        src/backend/piano/SelectionController.h
        src/backend/piano/SelectionController.cpp
        # Piano 子应用数据层（docs/piano-protocol.md §6 视图流的协议客户端）：
        # PianoWire = Chord op 应用器（纯函数，QVariant 视图树增量）；
        # PianoEntryModel/PianoToolCallModel/PianoInboxModel = durable 形状的
        # Qt 列表模型（typed roles），控制器按 id 身份重差分（PianoDiff）；
        # PianoConversation = 单会话频道控制器（一命令一 op 的异步请求帧 + 视图
        # 树投影为模型与类型化属性，传输注入，录制回放）。
        src/backend/piano/PianoWire.h
        src/backend/piano/PianoWire.cpp
        src/backend/piano/PianoDiff.h
        src/backend/piano/PianoDiff.cpp
        src/backend/piano/PianoEntryModel.h
        src/backend/piano/PianoEntryModel.cpp
        src/backend/piano/PianoTimeline.h
        src/backend/piano/PianoTimeline.cpp
        src/backend/piano/PianoViewport.h
        src/backend/piano/PianoViewport.cpp
        src/backend/piano/PianoToolCallModel.h
        src/backend/piano/PianoToolCallModel.cpp
        src/backend/piano/PianoInboxModel.h
        src/backend/piano/PianoInboxModel.cpp
        src/backend/piano/PianoConversation.h
        src/backend/piano/PianoConversation.cpp
        src/backend/piano/PianoAskController.h
        src/backend/piano/PianoAskController.cpp
        src/backend/piano/PianoAskResult.h
        src/backend/piano/PianoAskResult.cpp
        # PianoLink（进程装配层，docs/piano-host.md）：QML 单例持有一个 piano
        # sidecar 进程句柄（SidecarProcess headless 直驱），/process 进程级 op +
        # login/report 事件投影、会话频道装配（mint → getChannel → 传输注入 →
        # channel.open → attach，入站帧 → handleFrame）、两张目录模型；
        # PianoSidecarTransport = PianoConversation 的真实传输（频道地址写进程）
        src/backend/piano/PianoSidecarTransport.h
        src/backend/piano/PianoSidecarTransport.cpp
        src/backend/piano/PianoCatalogModels.h
        src/backend/piano/PianoCatalogModels.cpp
        src/backend/piano/PianoLink.h
        src/backend/piano/PianoLink.cpp
        # PianoReplay（docs/piano-host.md §12）：录制回放的 QML 装配口——bench /
        # qmltest 的 mock 路径（无 sidecar 进程）。PianoConversation 本体
        # QML_UNCREATABLE（只能经 PianoLink.attach 获取、随进程槽存活）；回放
        # 会话是本地对象，唯一出口在本单例
        src/backend/piano/PianoReplay.h
        src/backend/piano/PianoReplay.cpp
        # WorkspaceFileIndex（四期 @ 文件补全真源）：root 异步重建的工作区文件
        # 索引（git ls-files -co 或有界走查，QtConcurrent 后台 + 代际号丢迟到），
        # query 经 SuggestSources 模糊内核出 fileItems 同形条目
        src/backend/piano/WorkspaceFileIndex.h
        src/backend/piano/WorkspaceFileIndex.cpp
        src/backend/Workspaces.h
        src/backend/Workspaces.cpp
        # 原生多选目录面板（PR multi-root，进程内 API）：macOS Obj-C++
        # NSOpenPanel（异步回调）/ Windows COM IFileOpenDialog / Linux
        # GTK3(dlopen) → xdg-desktop-portal(QtDBus) → QML FolderDialog 降级
        src/backend/NativeFolderPicker.h
        src/backend/NativeFolderPicker.cpp
        # 通用 sidecar 进程监管（sub-app 框架 PR1 任务 2a，最初抽自 Pi 会话链路，
        # docs/subapp-framework.md §5.2）：懒启动/排队/登录环境探针/hello 握手/
        # 分帧/stderr 尾部/宽限杀进程组。普通 QObject 非 QML 暴露，应用 Link 组合它
        src/backend/host/SidecarRuntime.h
        src/backend/host/SidecarRuntime.cpp
        # sidecar 分帧层（插件 qink-plugin-shell 铺传输层，docs/subapp-framework.md
        # §5.2）：帧体 ↔ 字节流的包装/拆分，换行（Pi 既有）与长度前缀可声明，
        # 超限丢弃语义两者逐条一致；纯 C++ 无 QObject，SidecarRuntime 与后续插件共用
        src/backend/host/SidecarFraming.h
        src/backend/host/SidecarFraming.cpp
        # qink-plugin-shell 插件本体（issues-1210 issue_2，docs 见 subapp-framework.md
        # 插件节）：SidecarPlugin（QML 单例入口：instance/spawn + 唯一权限闸门
        # permit）+ SidecarProcess（进程级句柄：公共频道 + 频道表 + /host 频道 op）
        # + SidecarChannel（频道级句柄，QML 可创建供 WebChannel.id 注册）+ 声明解析
        #（manifest runtime 块读侧，纯函数）。只组合 SidecarRuntime/SidecarFraming 与
        # 引擎 AppRegistry 单例，不 include 应用头（check-host-boundary.sh 扩面 plugins/）
        src/backend/plugins/shell/SidecarDeclarations.h
        src/backend/plugins/shell/SidecarDeclarations.cpp
        src/backend/plugins/shell/SidecarChannel.h
        src/backend/plugins/shell/SidecarChannel.cpp
        src/backend/plugins/shell/SidecarProcess.h
        src/backend/plugins/shell/SidecarProcess.cpp
        src/backend/plugins/shell/SidecarPlugin.h
        src/backend/plugins/shell/SidecarPlugin.cpp
        # manifest 运行时读侧（sub-app 框架 PR1 任务 2b，docs/subapp-framework.md
        # §5.1）：构造读 qrc manifests.json（configure 期聚合），fail-safe 兜底；
        # QML 单例（create/singletonInstance 纪律），启动后静态
        src/backend/host/AppRegistry.h
        src/backend/host/AppRegistry.cpp
        # 宿主状态根（STEER_STATE_ROOT 或 ~/.steer）：Workspaces 与 qink-plugin-shell
        #（给全部 sidecar 注入 STEER_STATE_DIR）共用一个出处，自由函数
        src/backend/host/StateRoot.h
        src/backend/host/StateRoot.cpp
        # settings.json 写者（sub-app 框架 PR2 任务 A，docs/subapp-framework.md
        # §5.5/§10）：补既有 ~/.steer/settings.json 共享契约缺失的写者（读侧
        # pi-harness 装配层已在）。topLevel 提升规则 + schema 校验 + 未知键保留
        # + QSaveFile 原子写；QML 单例（AppRegistry 同款 create/singletonInstance
        # 纪律），schema 经引擎 AppRegistry 单例懒取
        src/backend/host/SettingsStore.h
        src/backend/host/SettingsStore.cpp
        # 宿主事件/事实面（issues-1208 issue_7，docs/subapp-framework.md §5.8）：
        # 子应用向宿主广播框架/自定义事件的单向口（v1 是边沿事实面，不是跨应用
        # 总线）；QML 单例（AppRegistry 同款 create/singletonInstance 纪律），仅 GUI 线程
        src/backend/host/EventBus.h
        src/backend/host/EventBus.cpp
        # 系统通知平台落地层（issues-1208 issue_6，docs/subapp-framework.md §5.9）：
        # macOS UNUserNotificationCenter（Obj-C++，-x objective-c++）；其它平台
        # supported=false（策略层降级）。QML 单例（create/singletonInstance 纪律）
        src/backend/host/SystemNotifier.h
        src/backend/host/SystemNotifier.cpp
        src/backend/host/ContainerDrain.h
        src/backend/host/ContainerDrain.cpp
        src/backend/host/HostNotifier.h
        src/backend/host/HostNotifier.cpp
        src/backend/host/SheetLifecycle.h
        src/backend/host/SheetLifecycle.cpp
        # Sheet 自描述能力协议（SheetExposure）与容器内目录/调用路由（SheetBroker）
        src/backend/host/SheetExposure.h
        src/backend/host/SheetExposure.cpp
        src/backend/host/SheetBroker.h
        src/backend/host/SheetBroker.cpp
        src/backend/host/SheetConfirmation.h
        src/backend/host/SheetConfirmation.cpp
        src/backend/host/SheetClient.h
        src/backend/host/SheetClient.cpp
        # 宿主剪贴板写入口
        src/backend/host/HostClipboard.h
        src/backend/host/HostClipboard.cpp
        # QuickIdea 子应用（正式移植）：sidecar 多 window 宿主 / 每 Sheet 控制器 /
        # 编辑器布局 / 文件树 / 搜索 / 代码洞察 / Git / Markdown。应用层不进入
        # 宿主核心，host 边界守卫不覆盖本目录。
        src/backend/quickidea/ide_types.h
        src/backend/quickidea/vcs_commands.h
        src/backend/quickidea/ide_server_path.h
        src/backend/quickidea/ide_server_path.cpp
        src/backend/quickidea/ide_server_host.h
        src/backend/quickidea/ide_server_host.cpp
        src/backend/quickidea/ide_window_session.h
        src/backend/quickidea/ide_window_session.cpp
        src/backend/quickidea/QuickIdeaEditorLayout.h
        src/backend/quickidea/QuickIdeaEditorLayout.cpp
        src/backend/quickidea/quick_idea_controller.h
        src/backend/quickidea/quick_idea_controller.cpp
        src/backend/quickidea/changeset_json.h
        src/backend/quickidea/changeset_json.cpp
        src/backend/quickidea/lsp_client.h
        src/backend/quickidea/lsp_client.cpp
        src/backend/quickidea/vcs_client.h
        src/backend/quickidea/vcs_client.cpp
        src/backend/quickidea/git_changes_model.h
        src/backend/quickidea/git_changes_model.cpp
        src/backend/quickidea/git_controller.h
        src/backend/quickidea/git_controller.cpp
        src/backend/quickidea/markdown_document.h
        src/backend/quickidea/markdown_document.cpp
        src/backend/quickidea/file_tree_model.h
        src/backend/quickidea/file_tree_model.cpp
        src/backend/quickidea/search_results_model.h
        src/backend/quickidea/search_results_model.cpp
        src/backend/quickidea/completion_model.h
        src/backend/quickidea/completion_model.cpp
        src/backend/quickidea/completion_edit.h
        src/backend/quickidea/completion_edit.cpp
        src/backend/quickidea/completion_controller.h
        src/backend/quickidea/completion_controller.cpp
        src/backend/quickidea/hover_controller.h
        src/backend/quickidea/hover_controller.cpp
        src/backend/quickidea/insight_controller.h
        src/backend/quickidea/insight_controller.cpp
        src/backend/quickidea/diagnostics_model.h
        src/backend/quickidea/diagnostics_model.cpp
        src/backend/quickidea/editor_assist_controller.h
        src/backend/quickidea/editor_assist_controller.cpp
        src/backend/quickidea/lexical_highlighter.h
        src/backend/quickidea/lexical_highlighter.cpp
        src/backend/quickidea/location_model.h
        src/backend/quickidea/location_model.cpp
        src/backend/quickidea/navigation_controller.h
        src/backend/quickidea/navigation_controller.cpp
        src/backend/quickidea/text_positions.h
        src/backend/host/SidebarLogic.h
        src/backend/host/SidebarLogic.cpp
        src/backend/host/CanvasGeometry.h
        src/backend/host/CanvasGeometry.cpp
        src/backend/host/LayoutLogic.h
        src/backend/host/LayoutLogic.cpp
        src/backend/host/ShellDeriveLogic.h
        src/backend/host/ShellDeriveLogic.cpp
        src/backend/host/CanvasGeometry.h
        src/backend/host/CanvasGeometry.cpp
        # dock 未读 badge 平台落地层（issues-1207 issue_2，docs/subapp-framework.md §5.10）：
        # macOS NSApp.dockTile.badgeLabel（Obj-C++）；其它平台 supported=false 空操作
        src/backend/host/DockBadge.h
        src/backend/host/DockBadge.cpp
        # web sheet 的宿主集成面（任务 2b 起为基类，Pi 迁移 qink-plugin-shell 后
        # 转为可直接创建：WebAppSheet 声明它挂 WebChannel.id "sheet"）：
        # dark/title/attached/notice；CodespaceBridge 继承它，WebChannel 发布面
        # 含继承属性与方法
        src/backend/host/SheetBridge.h
        src/backend/host/SheetBridge.cpp
        # 登录 shell 环境解析（SidecarRuntime 与集成终端共用的自由函数 helper，
        # 终端子进程缺 PATH/HOME/locale 修复的共享基座，docs/terminal-architecture.md §4.1/§4.7）
        # ——编译归属 steer-login-shell-env 对象库（经 steer-terminal PUBLIC 传入），
        # 三方共享单一编译，清单不再在此罗列
        src/backend/ShellBridge.h
        src/backend/ShellBridge.cpp
        # WebEngine 懒初始化单例（P3 泳道 J，首帧尾刺杠杆）：main.cpp 只留
        # AA_ShareOpenGLContexts（Qt 文档契约的廉价半边，先于 QGuiApplication），
        # Chromium 引导推迟到首个 web/web-app sheet 实例化（ensureInitialized 幂等）
        src/backend/WebEngineInit.h
        src/backend/WebEngineInit.cpp
        # About 窗口的版本事实源单例：编译期事实（版本/commit/Pi SDK pin）经
        # 上方 compile definition 注入，运行期事实（qVersion / qWebEngine*Version /
        # QSysInfo）原地取；剪贴板写入也收口在此（About 窗口「复制」）
        src/backend/AboutInfo.h
        src/backend/AboutInfo.cpp
        # 自动更新（本地/GitHub Releases 兼容 endpoint）：纯协议 + QML 单例控制器。
        # 下载校验 ready 包、写 apply job、启动独立 SteerUpdater helper；状态/布局
        # 持久化见 docs/local-release-update.md。
        src/backend/update/UpdateProtocol.h
        src/backend/update/UpdateProtocol.cpp
        src/backend/update/TreeManifest.h
        src/backend/update/TreeManifest.cpp
        src/backend/update/UpdateController.h
        src/backend/update/UpdateController.cpp
        # 代码空间桥（本期只读预览）：进程内 QDir/QFile/QFileSystemWatcher，
        # 非 sidecar；fs 请求经 QtConcurrent 不阻 GUI 线程
        src/backend/codespace/CodespaceBridge.h
        src/backend/codespace/CodespaceBridge.cpp
        src/backend/codespace/GitService.h
        src/backend/codespace/GitService.cpp
        src/backend/codespace/ChangelistStore.h
        src/backend/codespace/ChangelistStore.cpp
        # 集成终端（PR2-PR4b，clean-room）：PTY/身份探针/vt 仿真编排/渲染核心/
        # 字体（GlyphAtlas/TerminalRenderer/TerminalFont）编译归属 steer-terminal
        # 静态库（复杂度隔离施工第四项，源码清单单点拥有、Qt/ghostty 依赖
        # target 级声明一次）。本 qml 模块只留 QML_ELEMENT 入口件 TerminalItem
        # （QML 面唯一终端类型；Q_PROPERTY 全原语无自定义类型暴露），经库
        # 公开头消费；下方 OFL.txt 随 bundle 资源不变
        src/backend/terminal/TerminalItem.h
        src/backend/terminal/TerminalItem.cpp
        # mermaid 全语法服务（P2 wave2 泳道 Q）：进程内独立 quickjs-ng
        # JSRuntime（进程内独立 quickjs-ng 实例），lazy init + 按
        # source hash 缓存 SVG；宿主脚本/mermaid/happy-dom 在下方
        # mermaid-host 资源段
        src/backend/mermaid/MermaidService.h
        src/backend/mermaid/MermaidService.cpp
        src/backend/mermaid/MermaidParse.h
        src/backend/mermaid/MermaidParse.cpp
        src/backend/mermaid/MermaidLayout.h
        src/backend/mermaid/MermaidLayout.cpp
        # 行内数学文档引擎（P2 wave2 泳道 Q，机制 B 生产化）：自定义文本
        # 对象绘制/固有尺寸 + 选区重建 $tex$ + 按需渲染登记（与 math QML
        # 同目录同模块）
        Steer/piano/math/MathDoc.h
        Steer/piano/math/MathDoc.cpp
        src/backend/host/GlyphTable.h
        src/backend/host/GlyphTable.cpp
        Steer/piano/math/MathMetrics.h
        Steer/piano/math/MathMetrics.cpp
        Steer/piano/math/MathMl.h
        Steer/piano/math/MathMl.cpp
        # QuickTeX 的 QML 面：TeX → 布局树（内核 steer-quicktex，见
        # src/backend/quicktex），取代 vendored katex-qml.js
        Steer/piano/math/QuickTex.h
        Steer/piano/math/QuickTex.cpp
        # Piano 高亮 C++ 类型（P2）：TsHighlighter = tree-sitter 解析 +
        # highlights.scm 谓词求值（#eq?/#match?/#any-of? 自实现）→ Theme token
        # 彩色 span HTML，按 (hash, lang, theme) 缓存（U1 词法器缓存键同构）；
        # AnsiHighlighter = ghostty-vt SGR 解析 → 彩色 span（AnsiGrid 语义升级）
        ${STEER_HL_SOURCES}
    QML_FILES
        Steer/Main.qml
        Steer/Theme.qml
        Steer/PixelGrid.qml
        Steer/ShellStore.qml
        # 宿主注意力投影（issues-1208 issue_7）已迁 C++（SOURCES 段；
        # 见 AGENTS.instructions.md）
        # 宿主系统通知策略（issues-1208 issue_6，docs/subapp-framework.md §5.9）：
        # EventBus/AttentionRegistry → 前台 toast / 后台系统通知 / 终端 OSC；
        # 点击定位 + 内联回复（steer.notificationReply）
        Steer/SheetHandle.qml
        Steer/TerminationDialog.qml
        Steer/HostToast.qml
        Steer/HostToastLayer.qml
        # 关于 Steer 独立顶窗（应用菜单/侧栏入口唤起）：内容面图标 + 版本
        # 标题行 + provenance 纵轴 + 复制，事实源 AboutInfo 单例
        Steer/AboutContent.qml
        Steer/AboutWindow.qml
        # 自动更新提示/进度/安装面板（主窗顶层，由 UpdateController 驱动）
        Steer/UpdatePanel.qml
        # 设置独立顶窗 + 通用 schema 字段渲染器（sub-app 框架 PR2 任务 B1，
        # docs/subapp-framework.md §6.4/§10）：按 AppRegistry.settingsSections()
        # 列分区，五控件映射，读写经 SettingsStore（宿主统一渲染）
        Steer/SettingsWindow.qml
        Steer/SettingsField.qml
        Steer/DoubleSpinBox.qml
        # 宿主外观权威：host.appearance（浅色/深色/跟随系统）→ Theme.dark 派生
        Steer/AppearanceController.qml
        Steer/Glyph.qml
        # 字形表单源（.pragma library，全实例共享一份分配；Glyph.qml 相对导入）
        # sheets 计数 icon（issue_5）：四格四色直角拼合，身份色不随状态 tint
        Steer/SheetsIcon.qml
        Steer/IconButton.qml
        # 二次确认图标按钮（容器行归档：原地变形「确认」态，替代模态确认）
        Steer/ArmConfirmButton.qml
        Steer/ActionButton.qml
        Steer/CountBadge.qml
        Steer/Spinner.qml
        # 像素点阵 spinner（容器行 running 指示，三变体相位锁）
        Steer/PixelSpinner.qml
        Steer/StyledMenu.qml
        Steer/StyledMenuItem.qml
        Steer/StyledMenuSeparator.qml
        # 弹层底板（菜单/面板共用）与非菜单面板型弹层基座（触发钮锚定弹出）
        Steer/PopoverPlate.qml
        Steer/Popover.qml
        Steer/PopupAnchor.qml
        Steer/SidebarSearchRow.qml
        Steer/SidebarProjectHeader.qml
        Steer/SidebarContainerRow.qml
        Steer/TitleBar.qml
        Steer/Sidebar.qml
        Steer/ContentCard.qml
        Steer/CanvasDragOverlay.qml
        Steer/CanvasView.qml
        Steer/SplitHandles.qml
        Steer/TabGroup.qml
        Steer/SheetHost.qml
        Steer/WebSheet.qml
        # 浏览器上下文回显 Demo sheet（浏览器侧选区/元素 → 有界 JSON 快照）
        Steer/BrowserContextSheet.qml
        # 浏览器 sheet 专用持久 profile（UA 别名 + window.chrome 存在性 shim +
        # Chromium 引导前置）；UA derive / Omnibox 已迁 C++（SOURCES 段）
        Steer/BrowserProfile.qml
        # WebEngine 承载的子应用 sheet 通用 body + 其共用 profile（Pi 迁移
        # qink-plugin-shell：hosting "web-app" 的 kind 一律 WebAppSheet，差异全在
        # manifest；off-the-record，与浏览器 sheet 的 BrowserProfile 隔离）
        Steer/WebAppSheet.qml
        Steer/WebAppProfile.qml
        # 集成终端 sheet body（PR5）：TerminalItem + handle/lifecycle 接线 +
        # software 后备占位（docs/terminal-architecture.md §7）
        Steer/TerminalSheet.qml
        Steer/ProjectDialog.qml
        Steer/ConfirmDialog.qml
        Steer/PlaceholderSheet.qml
        Steer/RestoreGateSheet.qml
        Steer/SelfTest.qml
        # piano sheet（docs/piano-host.md）：PianoLink.attach 按 sheet id 附着 +
        # 占位 body（后续块原地重写 TranscriptView/Composer 装配）；录制回放
        # recordingUrl 走 PianoReplay（bench/qmltest 的 mock 路径）
        Steer/piano/PianoSheet.qml
        Steer/piano/AskCard.qml
        Steer/piano/AskResultCard.qml
        Steer/piano/AskNavButton.qml
        Steer/piano/PianoTokens.qml
        Steer/piano/TranscriptView.qml
        # P3-H 泳道：queue/steer 面板 + subagent 下钻卡（wave3-H）
        Steer/piano/QueuePanel.qml
        Steer/piano/CodeCard.qml
        Steer/piano/ToolCard.qml
        # P2：diff 红绿块（双行号 gutter，clean-room unified 解析行为移植）+
        # 工具输出泳道升级（AnsiBlock → AnsiOutput，ghostty-vt SGR 全集解析）
        Steer/piano/DiffBlock.qml
        Steer/piano/AnsiOutput.qml
        Steer/piano/StreamHostMarkdown.qml
        Steer/piano/StreamHostBlock.qml
        Steer/piano/StreamHostText.qml
        Steer/piano/StreamSelectableTextEdit.qml
        Steer/piano/StreamHostCode.qml
        Steer/piano/StreamHostMath.qml
        Steer/piano/StreamHostMermaid.qml
        Steer/piano/StreamHostSvg.qml
        Steer/piano/StreamHostTable.qml
        Steer/piano/PianoRichTextStyle.qml
        Steer/piano/PianoMarkdown.qml
        Steer/piano/PianoMessageBlocks.qml
        Steer/piano/PianoThought.qml
        Steer/piano/PianoPresentation.qml
        Steer/piano/UserBubble.qml
        Steer/piano/Composer.qml
        # 四期：历史会话重开弹层（C1）+ 重命名内联弹层（C6，RowActions 铅笔入口）
        Steer/piano/HistoryPopup.qml
        Steer/piano/InlineTextPrompt.qml
        # 四期 B1：回卷文件弹层 + 分叉 graph 视图
        Steer/piano/RewindDialog.qml
        Steer/piano/ForkGraphView.qml
        # composer 图片附件条（issues-1222 #3 段二：thumb 缩略 / 三态 / 移除·重试）
        Steer/piano/ImageStrip.qml
        Steer/piano/ImageViewer.qml
        # 四期：看图器标注画布（A5：自由笔/矩形/箭头，随缩放平移走）
        Steer/piano/ImageAnnotateCanvas.qml
        # OpenCode UI 三交互（登录卡 + 用量气泡）：PianoLink login 流/Composer
        # 模型来源与上下文用量面板消费面
        Steer/piano/LoginCard.qml
        Steer/piano/UsageBubble.qml
        # Composer 输入区 QuickMirror 包装面（EditorView 前脸）：placeholder
        # 背景 Text 单一 margins 源 + 键道分派（suggest handleKey 钩 / undo-redo /
        # Enter 发送 · Shift+Enter 换行 · 组合中不发送）
        Steer/piano/editor/EditorInput.qml
        # 行级操作面（P3 泳道 I）：edit/retry/fork/rewind 命令组件（H 泳道经
        # TranscriptView.rowActionsComp 槽位注入；冻结契约 property var row +
        # signal action，sheet 层直调 conversation 命令面）
        Steer/piano/RowActions.qml
        # Composer suggest widget（P2 泳道 S）：编辑器级补全弹层（/ 命令 ·
        # @ 文件 · # 预留），行为基线见 Steer/piano/suggest/SuggestSources
        Steer/piano/suggest/SuggestWidget.qml
        Steer/piano/suggest/SuggestTriggers.qml
        # P3 泳道 K：模型来源选择器（models/current/select；经
        # Composer.modelPickerComp 槽位外挂，行源是 PianoLink.models，
        # select → conversation.setModel 直调）
        Steer/piano/ModelPicker.qml
        # P2 泳道 N：注释全链路 + 左侧 user rail / 查找
        Steer/piano/UserMessageRail.qml
        Steer/piano/FindBar.qml
        Steer/piano/annotate/SelectionMenu.qml
        Steer/piano/annotate/AnnotationBadge.qml
        Steer/piano/annotate/AnnotationEditorCard.qml
        Steer/piano/annotate/AnnotationMark.qml
        Steer/piano/annotate/QuoteChip.qml
        Steer/piano/annotate/QuoteComposer.qml
        # 数学块（P2）：TeX → QuickTeX（C++）→ MathML 布局树 → 递归 QML；KaTeX
        # 字体 TTF 不在此段——走下方 math-fonts 资源段（qrc 前缀与模块一致，
        # 相对 FontLoader 路径解析依赖它）
        Steer/piano/math/MathBlock.qml
        Steer/piano/math/MathNode.qml
        Steer/piano/math/MathLeaf.qml
        Steer/piano/math/MathRow.qml
        Steer/piano/math/MathScript.qml
        Steer/piano/math/MathFrac.qml
        Steer/piano/math/MathSqrt.qml
        Steer/piano/math/MathRoot.qml
        Steer/piano/math/MathFence.qml
        Steer/piano/math/MathTable.qml
        Steer/piano/math/MathUnderOver.qml
        # mermaid flowchart 子集原生渲染（P2）：自研 Shapes；其余图类型走
        # MermaidService SVG（wave2 泳道 Q 混合分派）
        Steer/piano/mermaid/MermaidBlock.qml
        # 行内数学机制 B（P2 wave2 泳道 Q）：QTextObjectInterface +
        # ObjectReplacementCharacter 经 textDocument 嵌入；copy/Cut 钩子
        # 重建 $tex$；按需离屏渲染缓存（MathDoc C++ 单例 + QML 三件套）
        Steer/piano/math/MathRenderItem.qml
        Steer/piano/math/MathCache.qml
        # QuickIdea 子应用 QML Sheet：文件浏览器 / 编辑区 / 侧面板 / 状态栏 /
        # 弹层（由 QuickIdeaController 驱动，接真实 sidecar 与后端模型）。
        Steer/quickidea/QuickIdeaSheet.qml
        Steer/quickidea/QuickIdeaExplorer.qml
        Steer/quickidea/QuickIdeaEditorPane.qml
        Steer/quickidea/QuickIdeaSidePanel.qml
        Steer/quickidea/QuickIdeaStatusBar.qml
        Steer/quickidea/QuickIdeaSmallButton.qml
        Steer/quickidea/QuickIdeaFileIcon.qml
        Steer/quickidea/QuickIdeaFindBar.qml
        Steer/quickidea/QuickIdeaTextField.qml
        Steer/quickidea/QuickIdeaEditorGroup.qml
        Steer/quickidea/QuickIdeaSearchPanel.qml
        Steer/quickidea/QuickIdeaGitPanel.qml
        Steer/quickidea/QuickIdeaProblemsPanel.qml
        Steer/quickidea/QuickIdeaNavigationPanel.qml
        Steer/quickidea/QuickIdeaDiffViewer.qml
        Steer/quickidea/QuickIdeaMarkdownPreview.qml
        Steer/quickidea/QuickIdeaCompletionPopup.qml
        Steer/quickidea/QuickIdeaHoverPopup.qml
        Steer/quickidea/QuickIdeaUsagesPopup.qml
        Steer/quickidea/QuickIdeaSignaturePopup.qml
        Steer/quickidea/QuickIdeaCodeActionPopup.qml
        Steer/quickidea/QuickIdeaInlineGhost.qml
        Steer/quickidea/QuickIdeaRenameDialog.qml
        Steer/quickidea/QuickIdeaRenamePreviewDialog.qml
        Steer/quickidea/QuickIdeaRenameFileDialog.qml
        Steer/quickidea/QuickIdeaConflictDialog.qml
        Steer/quickidea/QuickIdeaSearchEverywhere.qml
    IMPORTS
        TARGET quickmirror_editor
        TARGET streamdown_quick
)

# 集成终端渲染 shader（PR4a）：Vulkan 风格 GLSL 440 经 qsb 产 .qsb，跨后端
# 一套（§6.1）。BASE 使资源名与源文件名解绑：运行时按
# :/terminal-render/<name>.qsb 加载（TerminalRenderer::loadShader 同一约定）
qt_add_shaders(Steer "terminal-render-shaders"
    # Scene Graph 批渲染器的 GL 后端要求顶点着色器带 batchable 变体
    #（自定义 QSGMaterial 必需；QRhi 直连时代不需要，迁移后补上）
    BATCHABLE
    PREFIX
        "/terminal-render"
    BASE
        src/backend/terminal/shaders
    FILES
        src/backend/terminal/shaders/terminal.vert
        src/backend/terminal/shaders/terminal_bg.frag
        src/backend/terminal/shaders/terminal_tint.frag
        src/backend/terminal/shaders/terminal_glyph.frag
)

# ---- pi-app 前端接线：前端产物是原生应用的构建输入 ----
# 前端在仓库根 bun run build:pi-app 构建，产物 pi-app/dist/ 原样打进资源。
# 增量用 stamp 文件：依赖集合（pi-app 源码与配置、进 dist 的 workspace 源码、
# 根清单与锁文件）没变就不重跑。rcc 打包经 add_dependencies 排在 stamp 之后——
# 产物先建好再打包，顺序由目标级依赖保证（CMake 文档：顶层目标之间的
# 依赖，cmake --build 先完成被依赖目标），不靠 configure 与构建的巧合次序。
find_program(STEER_BUN_EXECUTABLE bun)
if(NOT STEER_BUN_EXECUTABLE)
    message(FATAL_ERROR
        "找不到 bun（前端构建需要）。请先安装 bun（https://bun.sh），"
        "把它放进 PATH 后重新执行 cmake。")
endif()
# bun workspaces 的 bin 链接跟着包走：vite 可能在 pi-app/node_modules/.bin，
# 也可能被提升到根 node_modules/.bin，两处任一存在即视为已安装
if(NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/pi-app/node_modules/.bin/vite"
        AND NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/node_modules/.bin/vite")
    message(FATAL_ERROR
        "前端依赖未安装（找不到 vite）。"
        "请先在仓库根执行 bun install，然后重新执行 cmake。")
endif()

set(STEER_PI_APP_DIST "${CMAKE_CURRENT_SOURCE_DIR}/pi-app/dist")
# fresh clone：configure 时还没有产物，先构建一次再扫目录
set(STEER_PI_APP_FRESH_BUILD OFF)
if(NOT EXISTS "${STEER_PI_APP_DIST}/index.html")
    message(STATUS "pi-app/dist 不存在，先构建一次前端（bun run build:pi-app）")
    execute_process(
        COMMAND "${STEER_BUN_EXECUTABLE}" run build:pi-app
        WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
        RESULT_VARIABLE STEER_PI_APP_BUILD_RESULT
    )
    if(NOT STEER_PI_APP_BUILD_RESULT EQUAL 0)
        message(FATAL_ERROR
            "pi-app 前端构建失败（bun run build:pi-app 退出码 "
            "${STEER_PI_APP_BUILD_RESULT}）。可先在仓库根手工执行 "
            "bun run build:pi-app 排查。")
    endif()
    set(STEER_PI_APP_FRESH_BUILD ON)
endif()

# 资源清单扫 dist 全目录：界面任务后续会加固定文件名的延迟 chunk
#（mermaid / shiki / katex），清单必须能容纳任意文件集合。
# CONFIGURE_DEPENDS：dist 里出现新文件时重新 configure，清单跟着更新
file(GLOB_RECURSE STEER_PI_APP_FILES CONFIGURE_DEPENDS "${STEER_PI_APP_DIST}/*")
if(NOT STEER_PI_APP_FILES)
    message(FATAL_ERROR
        "pi-app/dist 为空。请先在仓库根执行 bun run build:pi-app，"
        "然后重新执行 cmake。")
endif()

set(STEER_PI_APP_STAMP "${CMAKE_CURRENT_BINARY_DIR}/pi-app-build.stamp")
# 进 dist 的 workspace 源码：pi-app 自身、线上契约（@steer/pi-contracts）、
# CM6 内核（@steer/editor）、频道客户端（@steer/plugin-shell，经 @steer/web-sdk
# 连通道）。字体来自 npm 包资产（随根清单与锁文件），不再有随包的字体目录与令牌 css。
file(GLOB_RECURSE STEER_PI_APP_INPUTS CONFIGURE_DEPENDS
    "${CMAKE_CURRENT_SOURCE_DIR}/pi-app/src/*"
    "${CMAKE_CURRENT_SOURCE_DIR}/contracts/src/*"
    "${CMAKE_CURRENT_SOURCE_DIR}/editor/src/*"
    "${CMAKE_CURRENT_SOURCE_DIR}/framework/plugin-shell/src/*"
    "${CMAKE_CURRENT_SOURCE_DIR}/framework/web-sdk/src/*"
)
list(APPEND STEER_PI_APP_INPUTS
    "${CMAKE_CURRENT_SOURCE_DIR}/pi-app/index.html"
    "${CMAKE_CURRENT_SOURCE_DIR}/pi-app/vite.config.ts"
    "${CMAKE_CURRENT_SOURCE_DIR}/pi-app/tsconfig.json"
    "${CMAKE_CURRENT_SOURCE_DIR}/pi-app/package.json"
    "${CMAKE_CURRENT_SOURCE_DIR}/package.json"
    "${CMAKE_CURRENT_SOURCE_DIR}/bun.lock"
)
# dist 文件声明为 OUTPUT：ninja 在构建开始时判定脏净，若 rcc 的输入只是
# 「恰好会被另一步更新的文件」，同一次构建里 rcc 会拿到上一份 dist（慢一拍）。
# 声明成产出后 ninja 才会链式调度：前端构建 → rcc → 编译，一次构建到位。
add_custom_command(
    OUTPUT "${STEER_PI_APP_STAMP}" ${STEER_PI_APP_FILES}
    COMMAND "${STEER_BUN_EXECUTABLE}" run build:pi-app
    COMMAND "${CMAKE_COMMAND}" -E touch "${STEER_PI_APP_STAMP}"
    DEPENDS ${STEER_PI_APP_INPUTS}
    WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
    COMMENT "pi-app 前端构建（bun run build:pi-app）"
    VERBATIM
)
# custom_command 的 OUTPUT 不能直接作为目标的依赖，按 CMake 惯例包一层
# custom_target 再 add_dependencies（configure 分支已构建过一次就 touch
# stamp，避免 fresh clone 构建两遍）
if(STEER_PI_APP_FRESH_BUILD AND NOT EXISTS "${STEER_PI_APP_STAMP}")
    execute_process(
        COMMAND "${CMAKE_COMMAND}" -E touch "${STEER_PI_APP_STAMP}"
    )
endif()
add_custom_target(pi-app-build DEPENDS "${STEER_PI_APP_STAMP}")
add_dependencies(Steer pi-app-build)

# 前端产物打进资源，WebEngineView 从 qrc:///steer/pi-app/index.html 加载
qt_add_resources(Steer "pi-app-page"
    PREFIX "/steer/pi-app"
    BASE "${STEER_PI_APP_DIST}"
    FILES ${STEER_PI_APP_FILES}
)

# pi-app 产物里带着 fontsource 的 Geist / Geist Mono web 字体（woff2）：OFL-1.1
# 要求字体自带的版权声明与许可文本随字体分发。两份文本逐字节取自两个包的
# LICENSE（台账与实证见 pi-app/licenses/README.md），照其余字体许可的三种分发
# 形态携带：macOS 进 bundle Resources/licenses/、qrc 给其余形态、Unix 安装落
# doc/steer/licenses。产物里的 KaTeX 字体的版权声明与原生数学字体的 OFL.txt
# 抬头一致，那份文本随 math-fonts 资源段携带。
set(STEER_PI_APP_GEIST_LICENSE "${CMAKE_CURRENT_SOURCE_DIR}/pi-app/licenses/Geist-Fontsource-OFL.txt")
set(STEER_PI_APP_GEIST_MONO_LICENSE "${CMAKE_CURRENT_SOURCE_DIR}/pi-app/licenses/GeistMono-Fontsource-OFL.txt")
if(APPLE)
    set_source_files_properties(${STEER_PI_APP_GEIST_LICENSE} ${STEER_PI_APP_GEIST_MONO_LICENSE}
        PROPERTIES MACOSX_PACKAGE_LOCATION "Resources/licenses")
    target_sources(Steer PRIVATE ${STEER_PI_APP_GEIST_LICENSE} ${STEER_PI_APP_GEIST_MONO_LICENSE})
endif()
qt_add_resources(Steer "pi-app-font-licenses"
    PREFIX "/steer/pi-app/licenses"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/pi-app/licenses"
    FILES ${STEER_PI_APP_GEIST_LICENSE} ${STEER_PI_APP_GEIST_MONO_LICENSE}
)

# ---- codespace-app 前端接线（镜像 pi-app）：产物打进 qrc，页面经进程内桥读 fs ----
set(STEER_CODESPACE_DIST "${CMAKE_CURRENT_SOURCE_DIR}/codespace-app/dist")
set(STEER_CODESPACE_FRESH_BUILD OFF)
if(NOT EXISTS "${STEER_CODESPACE_DIST}/index.html")
    message(STATUS "codespace-app/dist 不存在，先构建一次前端（bun run build:codespace）")
    execute_process(
        COMMAND "${STEER_BUN_EXECUTABLE}" run build:codespace
        WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
        RESULT_VARIABLE STEER_CODESPACE_BUILD_RESULT
    )
    if(NOT STEER_CODESPACE_BUILD_RESULT EQUAL 0)
        message(FATAL_ERROR
            "codespace-app 前端构建失败（bun run build:codespace 退出码 "
            "${STEER_CODESPACE_BUILD_RESULT}）。")
    endif()
    set(STEER_CODESPACE_FRESH_BUILD ON)
endif()
file(GLOB_RECURSE STEER_CODESPACE_FILES CONFIGURE_DEPENDS "${STEER_CODESPACE_DIST}/*")
if(NOT STEER_CODESPACE_FILES)
    message(FATAL_ERROR "codespace-app/dist 为空。请先 bun run build:codespace。")
endif()
set(STEER_CODESPACE_STAMP "${CMAKE_CURRENT_BINARY_DIR}/codespace-build.stamp")
file(GLOB_RECURSE STEER_CODESPACE_INPUTS CONFIGURE_DEPENDS
    "${CMAKE_CURRENT_SOURCE_DIR}/codespace-app/src/*"
    # Font assets and the generated token css reach dist through the app's
    # css url()/@import — changes must retrigger the frontend build
    "${CMAKE_CURRENT_SOURCE_DIR}/theme/assets/fonts/*"
)
list(APPEND STEER_CODESPACE_INPUTS
    "${CMAKE_CURRENT_SOURCE_DIR}/codespace-app/index.html"
    "${CMAKE_CURRENT_SOURCE_DIR}/codespace-app/vite.config.ts"
    "${CMAKE_CURRENT_SOURCE_DIR}/codespace-app/package.json"
    "${CMAKE_CURRENT_SOURCE_DIR}/theme/theme.css"
)
add_custom_command(
    OUTPUT "${STEER_CODESPACE_STAMP}" ${STEER_CODESPACE_FILES}
    COMMAND "${STEER_BUN_EXECUTABLE}" run build:codespace
    COMMAND "${CMAKE_COMMAND}" -E touch "${STEER_CODESPACE_STAMP}"
    DEPENDS ${STEER_CODESPACE_INPUTS}
    WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
    COMMENT "codespace-app 前端构建（bun run build:codespace）"
    VERBATIM
)
if(STEER_CODESPACE_FRESH_BUILD AND NOT EXISTS "${STEER_CODESPACE_STAMP}")
    execute_process(COMMAND "${CMAKE_COMMAND}" -E touch "${STEER_CODESPACE_STAMP}")
endif()
add_custom_target(codespace-build DEPENDS "${STEER_CODESPACE_STAMP}")
add_dependencies(Steer codespace-build)
qt_add_resources(Steer "codespace-page"
    PREFIX "/steer/codespace-app"
    BASE "${STEER_CODESPACE_DIST}"
    FILES ${STEER_CODESPACE_FILES}
)

# ---- sub-app manifest 注册：编译期注册，configure 期生成 ----
# subapps/*.ts（satisfies SubAppManifest，决策理由注释随文件）经 bun 脚本聚合
# 校验成 manifests.json 落二进制目录（不入库、无 stamp、无漂移）；manifest
# 非法则 configure 失败并定位到文件（fail-fast，docs/subapp-framework.md §4.3）。
# 与前端产物接线不同：纯声明聚合没有构建缓存，每次 configure 重跑。
# GLOB CONFIGURE_DEPENDS 只在文件列表变化（增删改名）时触发重新 configure，
# 既有文件的内容改动看不到——所以把 glob 结果一并挂进 CMAKE_CONFIGURE_DEPENDS
# （评审 th_CZS3FF）：声明/schema/脚本的内容变更同样触发重新 configure，
# gen 产物不静默过期（docs/subapp-framework.md §4.1「产物不过期」口径）。
# C++ AppRegistry 启动读 qrc:///steer/apps/manifests.json（fail-safe 兜底）。
file(GLOB STEER_SUBAPP_DECLS CONFIGURE_DEPENDS "${CMAKE_SOURCE_DIR}/subapps/*.ts")
file(GLOB STEER_PROTOCOL_SOURCES CONFIGURE_DEPENDS "${CMAKE_SOURCE_DIR}/framework/protocol/src/*.ts")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
    "${CMAKE_SOURCE_DIR}/script/gen-app-registry.ts"
    ${STEER_SUBAPP_DECLS} ${STEER_PROTOCOL_SOURCES})
execute_process(
    COMMAND "${STEER_BUN_EXECUTABLE}" "${CMAKE_SOURCE_DIR}/script/gen-app-registry.ts"
        "${CMAKE_BINARY_DIR}/steer-apps/manifests.json"
    WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}"
    RESULT_VARIABLE STEER_APPS_GEN_RESULT
    OUTPUT_VARIABLE STEER_APPS_GEN_OUTPUT
    ERROR_VARIABLE STEER_APPS_GEN_ERROR
)
if(NOT STEER_APPS_GEN_RESULT EQUAL 0)
    message(FATAL_ERROR
        "sub-app manifest 聚合失败（gen-app-registry.ts 退出码 "
        "${STEER_APPS_GEN_RESULT}）：\n${STEER_APPS_GEN_OUTPUT}${STEER_APPS_GEN_ERROR}")
endif()
qt_add_resources(Steer "subapp-manifests"
    PREFIX "/steer/apps"
    BASE "${CMAKE_BINARY_DIR}/steer-apps"
    FILES "${CMAKE_BINARY_DIR}/steer-apps/manifests.json"
)

# 自检 W 组（属性上报协议）的离线夹具：确定的 <title> 与内联 favicon
qt_add_resources(Steer "selftest-title-page"
    PREFIX "/steer/selftest-title"
    BASE src/web/selftest-title
    FILES src/web/selftest-title/index.html
)

# 运行时品牌图标：托盘（Main.qml SystemTrayIcon）与窗口图标（main.cpp setWindowIcon）。
# app-icon.svg 服务 About 对话框（矢量源任意缩放不糊，64pt 展示位）
qt_add_resources(Steer "brand-icons"
    PREFIX "/steer/brand"
    BASE resources/brand
    FILES
        resources/brand/tray-icon.png
        resources/brand/app-icon.png
        resources/brand/app-icon@2x.png
        resources/brand/app-icon.svg
)

# 品牌狐獴（resources/brand/mascot/，24×24 stroke 风 currentColor 资产；
# README 见同目录）：终端启动空白期占位（TerminalSheet，§7.2）消费
# meerkat-thinking.svg；pi-app 合并 plan 节的 agent 图标已改 lucide Bot / BotCheck，
# 其余四态作为备用素材一并进 qrc 供宿主/QML 与打包完整性。
qt_add_resources(Steer "brand-mascot"
    PREFIX "/steer/brand/mascot"
    BASE resources/brand/mascot
    FILES
        resources/brand/mascot/meerkat-default.svg
        resources/brand/mascot/meerkat-thinking.svg
        resources/brand/mascot/meerkat-happy.svg
        resources/brand/mascot/meerkat-dead.svg
        resources/brand/mascot/meerkat-sleepy.svg
)

# ---- 终端 TERM/terminfo 自管理（§4.7）：vendored xterm-ghostty terminfo 源 ----
# 来源/许可注明在源文件头注释与 third_party/ghostty-vt/LICENSES/
# xterm-ghostty-terminfo.txt（ncurses 上游提取，X11/MIT 系）。TermProfile 探针
# 失败时从 qrc 读出（tic 只吃文件路径）落临时文件经 tic -x 装用户目录
qt_add_resources(Steer "terminfo-src"
    PREFIX "/terminfo"
    BASE third_party/ghostty-vt/terminfo
    FILES
        third_party/ghostty-vt/terminfo/xterm-ghostty.src
)

# ---- 终端内嵌字体（#8）：JetBrains Mono v2.304 四静态字面（OFL-1.1）----
# 来源/版本/许可见 theme/assets/fonts/jetbrains-mono/README.md。qrc 资源名与
# TerminalFont.cpp 的注册路径一一对应；渲染测试目标复用同一份清单（测试
# 也会构造 TerminalItem，不能只嵌进主应用）。许可文本一并进 qrc，保证所有
# 分发形态（含没有单独 Resources 目录的便携包）都随字体携带许可文本。
set(STEER_TERMINAL_FONT_FILES
    ${STEER_TERMINAL_FONT_DIR}/JetBrainsMono-Regular.ttf
    ${STEER_TERMINAL_FONT_DIR}/JetBrainsMono-Bold.ttf
    ${STEER_TERMINAL_FONT_DIR}/JetBrainsMono-Italic.ttf
    ${STEER_TERMINAL_FONT_DIR}/JetBrainsMono-BoldItalic.ttf
    ${STEER_TERMINAL_FONT_DIR}/JetBrainsMono-OFL.txt
)
qt_add_resources(Steer "terminal-fonts"
    PREFIX "/steer/fonts/jetbrains-mono"
    BASE "${STEER_TERMINAL_FONT_DIR}"
    FILES ${STEER_TERMINAL_FONT_FILES}
)

# Geist (codespace web UI font) ships inside the web dist via css url();
# only its OFL text needs a native qrc seat so every distribution form
# carries the license. pi-app's Geist / Geist Mono come from fontsource and
# are covered by pi-app-font-licenses above.
qt_add_resources(Steer "geist-font-license"
    PREFIX "/steer/fonts/geist"
    BASE "${STEER_GEIST_FONT_DIR}"
    FILES "${STEER_GEIST_FONT_DIR}/Geist-OFL.txt"
)

# ---- 数学内嵌字体（P2）：KaTeX 11 字面（OFL-1.1，TTF name 表实证）----
# 来源/版本/许可证门禁证据见 Steer/piano/math/fonts/README.md。qrc 前缀
# 与 QML 模块资源前缀（/qt/qml/Steer/...）对齐：MathBlock.qml 的相对
# FontLoader source（fonts/KaTeX_*.ttf）按其 qrc 位置解析，两处必须一致。
# OFL-1.1 要求许可文本随字体分发，OFL.txt 一并进 qrc。
set(STEER_MATH_FONT_DIR "${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/math/fonts")
set(STEER_MATH_FONT_FILES
    ${STEER_MATH_FONT_DIR}/KaTeX_AMS-Regular.ttf
    ${STEER_MATH_FONT_DIR}/KaTeX_Main-Bold.ttf
    ${STEER_MATH_FONT_DIR}/KaTeX_Main-BoldItalic.ttf
    ${STEER_MATH_FONT_DIR}/KaTeX_Main-Italic.ttf
    ${STEER_MATH_FONT_DIR}/KaTeX_Main-Regular.ttf
    ${STEER_MATH_FONT_DIR}/KaTeX_Math-BoldItalic.ttf
    ${STEER_MATH_FONT_DIR}/KaTeX_Math-Italic.ttf
    ${STEER_MATH_FONT_DIR}/KaTeX_Size1-Regular.ttf
    ${STEER_MATH_FONT_DIR}/KaTeX_Size2-Regular.ttf
    ${STEER_MATH_FONT_DIR}/KaTeX_Size3-Regular.ttf
    ${STEER_MATH_FONT_DIR}/KaTeX_Size4-Regular.ttf
    ${STEER_MATH_FONT_DIR}/OFL.txt
)
# Resource name must be unique across targets in this CMake dir: qt_add_resources
# writes build/.qt/rcc/<name>.qrc, and render2_shots/mathvisual_shots also add a
# "math-fonts" with a different prefix (their bench QML layout keeps Steer/piano/…).
# Reusing the name overwrote Steer's qrc prefix and made MathBlock FontLoader miss
# every KaTeX TTF in the app bundle.
qt_add_resources(Steer "steer-math-fonts"
    PREFIX "/qt/qml/Steer/Steer/piano/math/fonts"
    BASE "${STEER_MATH_FONT_DIR}"
    FILES ${STEER_MATH_FONT_FILES}
)

# KaTeX 字体度量数据（MathMetrics 读取；源数据 KaTeX 0.19.1 MIT）：纯 qrc。
qt_add_resources(Steer "math-metrics-data"
    PREFIX "/qt/qml/Steer/Steer/piano/math/vendor"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/math/vendor"
    FILES
        ${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/math/vendor/fontMetrics.json
)
qt_add_resources(Steer "glyph-table-data"
    PREFIX "/qt/qml/Steer/Steer"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/Steer"
    FILES ${CMAKE_CURRENT_SOURCE_DIR}/Steer/GlyphTable.json
)

# tree-sitter highlights.scm 查询（P2）：TsHighlighter 按 :/ts-queries/<lang>.scm 加载
qt_add_resources(Steer "ts-queries"
    PREFIX "/ts-queries"
    FILES ${TS_QUERY_ALIAS_FILES}
)

set_target_properties(Steer PROPERTIES
    MACOSX_BUNDLE TRUE
    WIN32_EXECUTABLE TRUE
    MACOSX_BUNDLE_GUI_IDENTIFIER "app.steer.desktop"
    MACOSX_BUNDLE_INFO_PLIST "${CMAKE_CURRENT_SOURCE_DIR}/resources/MacOSXBundleInfo.plist.in"
    # plist 数值版本（CFBundleVersion/CFBundleShortVersionString）在下方版本
    # 事实源段随 STEER_VERSION_OVERRIDE 同源设置，不在这里硬编码
)

# ---- QuickIdea 外部 sidecar：显式 opt-in 构建目标（不阻断 Steer 默认构建）----
# 外部依赖（不随仓；打包产物由 script/bundle-mac 管线调用同一脚本确保就位并打入
# Contents/Resources/quickidea/），默认 OFF：不挂入默认构建/Steer 链接，脚本失败只让
# 开发构建的 QuickIdea Sheet 显示不可用。需要随构建产出时显式 `make quickidea-sidecar` /
# `cmake --build build --target quickidea-sidecar`，或配置
# -DSTEER_BUILD_QUICKIDEA_SIDECAR=ON 让 Steer 依赖该目标；CI 用单独显式步骤构建。
# 仅 macOS arm64 在验收范围内；其他平台盲写编译并由 Sheet 给出不可用提示。
option(STEER_BUILD_QUICKIDEA_SIDECAR
    "Build external QuickIdea openidea-server sidecar as part of the default Steer build" OFF)
add_custom_target(quickidea-sidecar
    COMMAND sh "${CMAKE_CURRENT_SOURCE_DIR}/script/quickidea/build-sidecar.sh"
    WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
    COMMENT "QuickIdea: ensure external openidea-server sidecar artifact"
    VERBATIM
)
if(STEER_BUILD_QUICKIDEA_SIDECAR)
    add_dependencies(Steer quickidea-sidecar)
endif()

# terminal/ 也要进 include 路径：qmltyperegistration 生成的注册代码按
# <Pty.h> 角括号找头文件（与其余 backend 头同等待遇）；hl/ 同理
# （<TsHighlighter.h>/<AnsiHighlighter.h>）；host/ 同理（任务 2b 起
# <AppRegistry.h>/<SheetBridge.h> 进 QML 注册面）；piano/ 同理
# （<PianoEntryModel.h> 等三模型 QML_ELEMENT 注册面）
target_include_directories(Steer PRIVATE src/backend src/backend/browser src/backend/terminal
    src/backend/codespace src/backend/mermaid src/backend/host src/backend/plugins/shell
    src/backend/update src/backend/quickidea src/backend/piano
    Steer/piano Steer/piano/annotate
    Steer/piano/math Steer/piano/hl Steer/piano/suggest)
# src/backend/plugins/shell：qmltyperegistrar 生成的 steer_qmltyperegistrations.cpp 按基名
# include（<SidecarChannel.h> 等，受 __has_include 保护）——目录不在包含路径里，插件
# 三个 QML 类型就会被静默跳过、命名空间解析失败（与 host/ 同目录同款纪律）

# tree-sitter 核心 + 语法库静态表（P2，方案 §3.2：+~5.6MB 量级静态成本，
# 白名单 10 语言全 MIT 实证；queries 已按上文名单进 qrc）
target_link_libraries(Steer PRIVATE
    ${TS_GRAMMAR_LIBS}
    StreamDown::Quick
)

# ---- 版本事实源（About 窗口）----
# 单一出处纪律（issues-1208 issue_4）：
#   git tag 是版本单一事实源：script/bundle-mac 推导完整显示版本（v 前缀，
#   如 v0.1.2-f6c819b-dirty 或 tag 本身 v0.1.1）经 -DSTEER_VERSION_OVERRIDE 注入；
#   未注入（直连 cmake 的 dev 构建）回退根 project() 的 VERSION（加 v 前缀，
#   与注入形态同构，AboutContent 不再前置 v）；
#   git short/full commit 配置期取（非 git 树 / 无 git 回退空串，标题行退到裸版本）；
#   Pi SDK 版本配置期读 pi-harness/package.json 的 @earendil-works/pi-coding-agent
#   pin——与 pi-harness/scripts/check-version.mjs 校验的是同一处 package.json，
#   读 pin 即同源，configure 期不必再跑一遍校验脚本；
#   Qt/WebEngine/Chromium/OS/架构不走这里：它们是运行时事实，见 AboutInfo。
# 已知边界：commit 是 configure 时刻快照，HEAD 前进不会自动重跑 cmake——需要
# 新 commit 进 About 时重新 configure（cmake -B build）。
set(STEER_VERSION_OVERRIDE "" CACHE STRING
    "Full display version injected by script/bundle-mac (empty = fall back to project VERSION)")
# 打包标记：script/bundle-mac / bundle-flatpak 注入 ON（旧 tag 树不认识时保持
# OFF 默认）；直接 cmake dev 构建保持 OFF，UpdateController 默认不弹自动检查。
option(STEER_PACKAGED_BUILD "Archive build produced by the bundle pipelines" OFF)
# 更新包 Ed25519 验签公钥（raw 32-byte Base64）：默认 dev 夹具公钥仅本地测试，
# 正式发布用 -DSTEER_UPDATE_PUBLIC_KEY_B64=... 覆盖；私钥绝不入库。
set(STEER_UPDATE_PUBLIC_KEY_B64 "" CACHE STRING
    "Base64 raw Ed25519 public key for steer-update.json package signatures")
file(READ "${CMAKE_CURRENT_SOURCE_DIR}/script/release-local/fixtures/dev-public-key.b64"
    _steer_dev_update_public_key)
string(STRIP "${_steer_dev_update_public_key}" _steer_dev_update_public_key)
if(STEER_PACKAGED_BUILD)
    if(NOT STEER_UPDATE_PUBLIC_KEY_B64)
        message(FATAL_ERROR
            "STEER_PACKAGED_BUILD=ON 必须显式提供 -DSTEER_UPDATE_PUBLIC_KEY_B64=<base64 raw 32-byte Ed25519 公钥>；"
            "先运行 script/local-release keygen --out <prefix> 生成发布密钥并导出 .pub.b64 内容。")
    endif()
    if(STEER_UPDATE_PUBLIC_KEY_B64 STREQUAL _steer_dev_update_public_key)
        message(FATAL_ERROR
            "打包构建禁止使用仓库内公开的 dev 夹具公钥（对应私钥已入库）；"
            "请用 script/local-release keygen 生成独立发布密钥并通过 STEER_UPDATE_PUBLIC_KEY_B64 注入。")
    endif()
    # CMake 正则不支持 {n} 量词，长度单独校验（44 字符 = 43 Base64 字符 + 末尾 `=`）。
    string(LENGTH "${STEER_UPDATE_PUBLIC_KEY_B64}" _steer_update_key_len)
    if(NOT _steer_update_key_len EQUAL 44
       OR NOT STEER_UPDATE_PUBLIC_KEY_B64 MATCHES "^[A-Za-z0-9+/]+=$")
        message(FATAL_ERROR "STEER_UPDATE_PUBLIC_KEY_B64 必须是 raw 32-byte Ed25519 公钥的 Base64（44 字符，末尾 =）。")
    endif()
elseif(NOT STEER_UPDATE_PUBLIC_KEY_B64)
    # 直接 CMake dev 构建/单测可用 dev 夹具公钥；打包构建已在上面强制拒绝。
    set(STEER_UPDATE_PUBLIC_KEY_B64 "${_steer_dev_update_public_key}")
endif()
if(UNIX)
    # helper 与主应用共用同一份已裁决的公钥（变量在目标声明之后才落定，故此处注入）。
    target_compile_definitions(steer-updater PRIVATE
        "STEER_UPDATE_PUBLIC_KEY_B64=\"${STEER_UPDATE_PUBLIC_KEY_B64}\""
    )
endif()
if(STEER_VERSION_OVERRIDE)
    set(STEER_APP_VERSION "${STEER_VERSION_OVERRIDE}")
else()
    set(STEER_APP_VERSION "v${PROJECT_VERSION}")
endif()
# plist 数值版本：CFBundleVersion/CFBundleShortVersionString 只吃数字点分段，
# 剥 v 前缀与 -hash/-dirty 后缀取数值核；非数值回退 project VERSION。
string(REGEX REPLACE "^v" "" STEER_VERSION_CORE "${STEER_APP_VERSION}")
string(REGEX REPLACE "-.*$" "" STEER_VERSION_CORE "${STEER_VERSION_CORE}")
if(NOT STEER_VERSION_CORE MATCHES "^[0-9]+(\\.[0-9]+)*$")
    set(STEER_VERSION_CORE "${PROJECT_VERSION}")
endif()
set_target_properties(Steer PROPERTIES
    MACOSX_BUNDLE_BUNDLE_VERSION "${STEER_VERSION_CORE}"
    MACOSX_BUNDLE_SHORT_VERSION_STRING "${STEER_VERSION_CORE}"
)
set(STEER_GIT_COMMIT "")
set(STEER_GIT_COMMIT_FULL "")
find_package(Git QUIET)
if(GIT_FOUND)
    execute_process(
        COMMAND "${GIT_EXECUTABLE}" rev-parse --short=7 HEAD
        WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
        OUTPUT_VARIABLE STEER_GIT_COMMIT
        OUTPUT_STRIP_TRAILING_WHITESPACE
        ERROR_QUIET
        RESULT_VARIABLE STEER_GIT_COMMIT_RC
    )
    if(NOT STEER_GIT_COMMIT_RC EQUAL 0)
        set(STEER_GIT_COMMIT "")
    endif()
    execute_process(
        COMMAND "${GIT_EXECUTABLE}" rev-parse HEAD
        WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
        OUTPUT_VARIABLE STEER_GIT_COMMIT_FULL
        OUTPUT_STRIP_TRAILING_WHITESPACE
        ERROR_QUIET
        RESULT_VARIABLE STEER_GIT_COMMIT_FULL_RC
    )
    if(NOT STEER_GIT_COMMIT_FULL_RC EQUAL 0)
        set(STEER_GIT_COMMIT_FULL "")
    endif()
endif()

if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/pi-harness/package.json")
    file(READ "${CMAKE_CURRENT_SOURCE_DIR}/pi-harness/package.json" _steer_pi_pkg_json)
    string(JSON STEER_PI_SDK_VERSION ERROR_VARIABLE _steer_pi_pkg_err
        GET "${_steer_pi_pkg_json}" "dependencies" "@earendil-works/pi-coding-agent")
    if(_steer_pi_pkg_err)
        message(FATAL_ERROR
            "pi-harness/package.json 读不到 @earendil-works/pi-coding-agent 的 "
            "版本 pin（${_steer_pi_pkg_err}）。About 窗口的 Pi SDK 版本行需要它，"
            "若依赖移名请同步本注入段。")
    endif()
else()
    message(FATAL_ERROR
        "找不到 pi-harness/package.json。About 窗口的 Pi SDK 版本行需要读它的 "
        "@earendil-works/pi-coding-agent pin。")
endif()

# 源码树路径（自检据此定位测试桩）。sidecar 产物的开发态路径由 manifest 的
# distDir/binary 接管（SidecarProcess 解析），不再按应用注入编译定义。
# STEER_APP_VERSION：应用版本（上方版本事实源段：STEER_VERSION_OVERRIDE 注入或
# project VERSION 回退，恒 v 前缀）——About 窗口与
# TERM_PROGRAM_VERSION 子进程身份注入（§4.7，身份即能力契约；Pty.cpp 消费）共用。
target_compile_definitions(Steer PRIVATE
    "STEER_SOURCE_DIR=\"${CMAKE_CURRENT_SOURCE_DIR}\""
    # 版本事实源（About 窗口，见上方注入段）
    "STEER_APP_VERSION=\"${STEER_APP_VERSION}\""
    "STEER_GIT_COMMIT=\"${STEER_GIT_COMMIT}\""
    "STEER_GIT_COMMIT_FULL=\"${STEER_GIT_COMMIT_FULL}\""
    "STEER_PI_SDK_VERSION=\"${STEER_PI_SDK_VERSION}\""
    "STEER_PACKAGED_BUILD=$<BOOL:${STEER_PACKAGED_BUILD}>"
    "STEER_UPDATE_PUBLIC_KEY_B64=\"${STEER_UPDATE_PUBLIC_KEY_B64}\""
)

target_link_libraries(Steer PRIVATE
    Qt6::Quick
    Qt6::QuickControls2
    # mermaid flowchart 原生渲染（QtQuick.Shapes；CMake 组件名 QuickShapes）
    Qt6::QuickShapes
    Qt6::WebEngineQuick
    Qt6::WebChannel
    # 更新清单/安装包异步请求（loopback 与 GitHub HTTPS）
    Qt6::Network
    # 更新包 Ed25519 签名验证
    OpenSSL::Crypto
    # schema 2 更新：zip raw deflate（zlib）+ 多帧 tar.zst 单帧解压（zstd）
    ZLIB::ZLIB
    ${STEER_ZSTD_TARGET}
    # 代码空间桥 fs 任务走 QtConcurrent + QFutureWatcher，不阻 GUI 线程
    Qt6::Concurrent
    # QDesktopServices（ShellBridge 的外壳动作）+ 终端渲染核心（PR4a，
    # 公共 Scene Graph API，§6.3——无私有模块依赖）
    Qt6::Gui
    # Qt.labs.platform 托盘的 Widgets 回退
    Qt6::Widgets
    # 集成终端核心（PTY/探针/仿真/渲染/字体，复杂度隔离施工第四项；
    # ghostty-vt 经其 PUBLIC 传递，不再直链）
    steer-terminal
    # QuickIdea 应用层消费树内 QuickMirror（EditorView / SharedEditorState /
    # ChangeSet）——经公开头与静态库链接，不引入第二份编辑器底座。
    QuickMirror::Editor
    # 公式解析内核（src/backend/quicktex）：KaTeX 0.19.1 TeX→MathML 路径的
    # C++ 实现，QML 面见 Steer/piano/math/QuickTex
    steer-quicktex
    # mermaid 全语法服务（泳道 Q）直链 quickjs-ng 库目标 qjs：只复用该
    # 静态库代码，MermaidService 自建 JSRuntime/JSContext（进程内独立实例，
    # 与任何 sidecar/引擎宿主能力无涉）
    qjs
)

# NativeFolderPicker 平台分册的链接与能力开关：
#   Linux portal 降级链走 QtDBus；Qt 缺 DBus 模块时静默关掉该分册（GTK 与
#   portal 皆缺则 QML FolderDialog 兜底——能力降级而非构建失败）
find_package(Qt6 COMPONENTS DBus QUIET)
if(TARGET Qt6::DBus)
    target_compile_definitions(Steer PRIVATE STEER_HAVE_DBUS)
    target_link_libraries(Steer PRIVATE Qt6::DBus)
endif()
if(APPLE)
    # NSOpenPanel（AppKit）+ NSURL/NSString（Foundation）+ UNUserNotificationCenter（UserNotifications）
    target_link_libraries(Steer PRIVATE "-framework AppKit" "-framework Foundation" "-framework UserNotifications")
endif()
if(WIN32)
    # CoCreateInstance/CoTaskMemFree（IFileOpenDialog）
    target_link_libraries(Steer PRIVATE ole32)
endif()
if(UNIX AND NOT APPLE)
    # GTK3 分册 dlopen/dlsym
    target_link_libraries(Steer PRIVATE ${CMAKE_DL_LIBS})
endif()

# ---- mermaid 宿主资源（泳道 Q）：宿主脚本 + mermaid + happy-dom 打包版 ----
# 三者均 MIT；mermaid.min.js 为 mermaid@11 dist 产物（版本见 vendor/README），
# happy.sandbox.js 是 pi-app node_modules happy-dom 的 esbuild 单文件打包
# （暴露 __hostCreateWindow）。qrc 前缀 /mermaid 与 host.js 内 __hostRead
# 路径（qrc:///mermaid/...）一致，两处必须同步改。
qt_add_resources(Steer "mermaid-host"
    PREFIX "/mermaid"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/mermaid"
    FILES
        src/backend/mermaid/host/host.js
        src/backend/mermaid/vendor/mermaid.min.js
        src/backend/mermaid/vendor/happy.sandbox.js
)

# 可执行/bundle 安装：Linux 上 app.steer.desktop 的 Exec=Steer 指向它，
# 没有这条 cmake --install 产出的桌面入口悬空。注意本段不构成可分发包：
# sidecar（pi-harness/dist）与随包技能目录没有安装规则，Linux 打包归
#  bundle-deb，不要把 cmake --install 当发布路径
install(TARGETS Steer
    BUNDLE DESTINATION .
    RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})

# ---- pty_test：PTY 层 headless 回归（PR2）----
# 纯控制台 QCoreApplication，绝不打开 GUI；经 steer-terminal 静态库共用与
# Steer 同一份 Pty 源码（平台分册以 #ifdef 隔离，任何平台都全量编译）。
# 验证命令：cmake --build build && ./build/pty_test（逐条 PASS/FAIL，退出码
# 非 0 即失败）
qt_add_executable(pty_test
    src/backend/terminal/pty_test.cpp
)
target_link_libraries(pty_test PRIVATE
    steer-terminal
)
# 输出目录固定到构建根：子目录目标的默认输出随目录层级落位，
# 验证命令按 ./build/pty_test 约定（同 ghostty_vt_smoke）
set_target_properties(pty_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- ptysize_test：spawn 后子进程立即可读 winsize 回归 ----
# 纯控制台 QCoreApplication，绝不打开 GUI；经 steer-terminal 静态库共用与
# Steer 同一份 Pty 源码。盯 macOS slave 首开归零坑：临时 slave 必须跨
# spawn 存活，否则快子进程（stty size / TUI init）读到 0x0 落回默认网格。
# 验证命令：cmake --build build && ./build/ptysize_test（逐条 PASS/FAIL，
# 退出码非 0 即失败）
qt_add_executable(ptysize_test
    src/backend/terminal/ptysize_test.cpp
)
target_link_libraries(ptysize_test PRIVATE
    steer-terminal
)
# 输出目录固定到构建根（同 pty_test 约定）
set_target_properties(ptysize_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- terminal_core_test：双 VT 权威/视图/核心逻辑 headless 回归 ----
qt_add_executable(terminal_core_test
    src/backend/terminal/core_test.cpp
)
target_link_libraries(terminal_core_test PRIVATE
    steer-terminal
)
set_target_properties(terminal_core_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    AUTOMOC ON
)
add_test(NAME terminal_core_test COMMAND terminal_core_test)

# ---- terminal_ui_test：ShellIntegration / UI 纯逻辑（links/ux）/ 4 级 RowCache ----
qt_add_executable(terminal_ui_test
    src/backend/terminal/terminal_ui_test.cpp
)
target_link_libraries(terminal_ui_test PRIVATE
    steer-terminal
)
set_target_properties(terminal_ui_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME terminal_ui_test COMMAND terminal_ui_test)

# ---- terminal_bench：终端渲染 CPU/结构基准（headless）----
# 确定性结构门禁（terminal_bench_gate）进 ctest；计时为 report-only（跨机
# 器毫秒阈值易抖）。用法：./build/terminal_bench [--gate] [--json path]
qt_add_executable(terminal_bench
    src/backend/terminal/terminal_bench.cpp
)
qt_add_resources(terminal_bench "terminal-bench-fonts"
    PREFIX "/steer/fonts/jetbrains-mono"
    BASE "${STEER_TERMINAL_FONT_DIR}"
    FILES ${STEER_TERMINAL_FONT_FILES}
)
target_link_libraries(terminal_bench PRIVATE
    steer-terminal
    Qt6::Gui
)
set_target_properties(terminal_bench PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- terminal_e2e_bench：真实 PTY/shell 端到端基准（report-only）----
# startup / yes / cat 吞吐 / fullscreen_tui 重绘 / 洪泛下输入回显与帧就绪延迟。
# 计时对硬件/系统负载敏感，不进 ctest 硬阈值；JSON/报告见 docs/terminal-perf.md。
qt_add_executable(terminal_e2e_bench
    src/backend/terminal/terminal_e2e_bench.cpp
)
qt_add_resources(terminal_e2e_bench "terminal-e2e-bench-fonts"
    PREFIX "/steer/fonts/jetbrains-mono"
    BASE "${STEER_TERMINAL_FONT_DIR}"
    FILES ${STEER_TERMINAL_FONT_FILES}
)
target_link_libraries(terminal_e2e_bench PRIVATE
    steer-terminal
    Qt6::Gui
)
target_compile_definitions(terminal_e2e_bench PRIVATE
    STEER_TERMINAL_FIXTURE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/src/backend/terminal/fixtures"
)
set_target_properties(terminal_e2e_bench PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- session_test：TerminalSession vt 编排 headless 回归（PR3）----
# 纯控制台 QCoreApplication，绝不打开 GUI；经 steer-terminal 共用与 Steer
# 同一份 Pty/TerminalSession 源码 + vendored 静态库。验证命令：
# cmake --build build && ./build/session_test（逐条 PASS/FAIL，退出码非 0 即失败）
qt_add_executable(session_test
    src/backend/terminal/session_test.cpp
)
target_link_libraries(session_test PRIVATE
    steer-terminal
)
set_target_properties(session_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- input_test：终端输入统一批 headless 回归（focus 上报 / shift 不消费 /
# AltGr·Option 文本消费 / keypad 物理键位 / 键表扩充 / 全按键鼠标 + 水平
# 滚轮 / RESET 回调 / TERMINFO_NAME / IME 组合守卫）----
# QGuiApplication + offscreen（绝不打开窗口；合成 QKeyEvent/QInputMethodEvent
# 直投 TerminalItem 的事件路径，IME 守卫断言需要真实 item）。自带
# TerminalItem.cpp（QML 入口件不入 steer-terminal，render_test 同款）。
# 验证命令：cmake --build build && QT_QPA_PLATFORM=offscreen ./build/input_test
#（逐条 PASS/FAIL，退出码非 0 即失败）
qt_add_executable(input_test
    src/backend/terminal/input_test.cpp
    src/backend/terminal/TerminalItem.cpp
)
target_link_libraries(input_test PRIVATE
    steer-terminal
    # QQuickItem 基类链（TerminalItem 事件路径直投）与 QApplication::beep
    # 空守卫（attentionBeep 的 Widgets 依赖）
    Qt6::Quick
    Qt6::Widgets
)
set_target_properties(input_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- item_test：TerminalItem 集成面 headless 回归（启动防线 / spawn 失败
# 透传 / ⌘V 图片转发 + 文本粘贴回归锚）----
# QGuiApplication + offscreen（绝不打开窗口；合成 QKeyEvent 直投 TerminalItem
# 事件路径，闭环断言走真 PTY——input_test 同款夹具）。自带 TerminalItem.cpp
#（QML 入口件不入 steer-terminal，render_test 同款）。
# 验证命令：cmake --build build && QT_QPA_PLATFORM=offscreen ./build/item_test
#（逐条 PASS/FAIL，退出码非 0 即失败）
qt_add_executable(item_test
    src/backend/terminal/item_test.cpp
    src/backend/terminal/TerminalItem.cpp
)
target_link_libraries(item_test PRIVATE
    steer-terminal
    # QQuickItem 基类链（TerminalItem 事件路径直投）与 QApplication::beep
    # 空守卫（attentionBeep 的 Widgets 依赖）
    Qt6::Quick
    Qt6::Widgets
)
set_target_properties(item_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- conformance_test：终端一致性驱动（esctest2 + ucs-detect）----
# 把业界标准行为套件当普通终端程序跑在产品同款 Pty + TerminalSession 上；
# 只负责跑套件与打机器可读标记，计分与门禁归 script/conformance.mjs。
# 平时默认构建（同 session_test），跑法：make conformance（需要 python3；
# esctest2 由脚本按 pin 下载缓存到 ~/.cache/steer-conformance）。验证命令：
# cmake --build build --target conformance_test && ./build/conformance_test esctest
qt_add_executable(conformance_test
    src/backend/terminal/conformance_test.cpp
)
target_link_libraries(conformance_test PRIVATE
    steer-terminal
)
set_target_properties(conformance_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- env_test：登录 shell 环境 + 登录态 headless 回归（终端子进程环境修复）----
# 纯控制台 QCoreApplication，绝不打开 GUI；覆盖 LoginShellEnv（探针解析共享
# helper）与 TerminalSession 真实终端路径（异步探针 → 登录 shell → env/locale
# 兜底）。与 Steer 共用同一份源码。验证命令：
# cmake --build build && ./build/env_test（逐条 PASS/FAIL，退出码非 0 即失败）
qt_add_executable(env_test
    src/backend/terminal/env_test.cpp
)
target_link_libraries(env_test PRIVATE
    steer-terminal
)
set_target_properties(env_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- sidecar_runtime_test：SidecarRuntime 通用 sidecar 监管 headless 回归
#（sub-app 框架 PR1 任务 2a，docs/subapp-framework.md §5.2/§11.4）----
# 纯控制台 QCoreApplication，绝不打开 GUI；自写最小假 sidecar
#（script/sidecar-test-fixture.mjs，与 pi 桩无关）经真实管道驱动：握手 ok/
# 版本不匹配拉黑（换路径可再试）/就绪前排队按序写出/崩溃 exitCode=信号号/
# 整行半行超限丢弃不失步/stderr 尾部/stop 宽限杀进程组/pendingFramesDropped
# 负载/hostEnv 最后写；分帧层泛化后新增：分帧器纯逻辑（相位 0）/长度前缀分帧
# 下握手、字节面往返（含 \n 与非 UTF-8）、跨读重组、超长帧丢弃不失步（相位 10）/
# 宿主路由 /host 行 → hostLine（相位 11）/换行分帧下字节面与文本面同帧同切分
#（相位 12）/未起跑时 stop 取消在途拉起并作废排队帧（相位 13）。与 Steer 共用
# 同一份 SidecarRuntime/SidecarFraming/LoginShellEnv 源码。
# 验证命令：cmake --build build && ./build/sidecar_runtime_test（逐条 PASS/FAIL，
# 退出码非 0 即失败）
qt_add_executable(sidecar_runtime_test
    src/backend/host/sidecar_runtime_test.cpp
    src/backend/host/SidecarRuntime.cpp
    src/backend/host/SidecarFraming.cpp
)
target_include_directories(sidecar_runtime_test PRIVATE src/backend src/backend/host)
target_compile_definitions(sidecar_runtime_test PRIVATE
    "STEER_SOURCE_DIR=\"${CMAKE_CURRENT_SOURCE_DIR}\""
)
target_link_libraries(sidecar_runtime_test PRIVATE
    Qt6::Core
    # LoginShellEnv 对象库（sidecar 测试不拖入 ghostty/Quick，直链对象库）
    steer-login-shell-env
)
set_target_properties(sidecar_runtime_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    AUTOMOC ON
)
add_test(NAME sidecar_runtime COMMAND sidecar_runtime_test)

# ---- shell_plugin_test：qink-plugin-shell 插件本体 headless 回归（issue_2 任务 B）----
# 纯控制台 QCoreApplication，绝不打开 GUI；复用 sidecar_runtime_test 的假 sidecar
#（script/sidecar-test-fixture.mjs：channel.open/close 应答、频道地址回显）经真实
# 管道驱动，声明经 SidecarPlugin::setDeclarations 注入（无引擎时 AppRegistry 不可得）：
# 相位 1–23（逐相位清单见 shell_plugin_test.cpp 文件头；23 = /host event op：活
# 频道校验、appId 取声明、畸形丢弃）。与 Steer 共用同一份
# SidecarRuntime/SidecarFraming/LoginShellEnv/plugins/shell 源码。
# 验证命令：cmake --build build --target shell_plugin_test && ./build/shell_plugin_test
#（逐条 PASS/FAIL，退出码非 0 即失败）
qt_add_executable(shell_plugin_test
    src/backend/plugins/shell/shell_plugin_test.cpp
    src/backend/host/SidecarRuntime.cpp
    src/backend/host/SidecarFraming.cpp
    # SidecarPlugin 经引擎 AppRegistry 单例懒取声明（symbols 要链进来；headless 下无引擎，
    # 构造函数不跑、不读 qrc）
    src/backend/host/AppRegistry.cpp
    # 宿主事件/事实面（issues-1208 issue_7）：SidecarPlugin 懒取引擎单例 /event op
    # 发布（相位 23 经 setEventBus 注入）
    src/backend/host/EventBus.cpp
    src/backend/host/StateRoot.cpp
    src/backend/plugins/shell/SidecarDeclarations.cpp
    src/backend/plugins/shell/SidecarChannel.cpp
    src/backend/plugins/shell/SidecarProcess.cpp
    src/backend/plugins/shell/SidecarPlugin.cpp
)
target_include_directories(shell_plugin_test PRIVATE src/backend src/backend/host src/backend/plugins/shell)
# STEER_SOURCE_DIR：SidecarProcess 的开发树产物候选（manifest distDir/binary），
# 相位 2 走 devPath 解析夹具（sidecar_runtime_test 夹具同款纪律）
target_compile_definitions(shell_plugin_test PRIVATE
    "STEER_SOURCE_DIR=\"${CMAKE_CURRENT_SOURCE_DIR}\""
)
target_link_libraries(shell_plugin_test PRIVATE
    Qt6::Core
    # QML_ELEMENT/QML_SINGLETON 注解、QJSValue filter 与 QQmlEngine 所有权接口需要 QtQml
    Qt6::Qml
    # LoginShellEnv 对象库（sidecar 测试不拖入 ghostty/Quick，直链对象库）
    steer-login-shell-env
)
set_target_properties(shell_plugin_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    AUTOMOC ON
)
add_test(NAME shell_plugin COMMAND shell_plugin_test)
# offscreen 不弹窗；STEER_PI_NO_LOGIN_ENV=1 走快路径（声明 loginShellEnv=false 同款）
set_tests_properties(shell_plugin PROPERTIES
    ENVIRONMENT "QT_QPA_PLATFORM=offscreen;STEER_PI_NO_LOGIN_ENV=1")

# ---- app_registry_test：AppRegistry manifest 读侧 headless 回归
#（sub-app 框架 PR1 任务 2b，docs/subapp-framework.md §5.1/§4.3）----
# 纯控制台 QCoreApplication，绝不打开 GUI。覆盖：已知 kind spec 逐字段等于
# manifests.json（golden + qrc 交叉核对）/未知 kind 兜底逐字等于 SheetRegistry
# default 分支/app/apps/settingsSections/metricDecls 读面/parseManifests
# fail-safe（整体非法→空注册表，单份非法→禁用+qWarning 不拖垮好应用）/
# create() 经引擎注册后 singletonInstance 同一实例。qrc manifests.json 与主
# 应用同源（configure 期 gen 产物，上方 subapp-manifests 段已生成）。
# 验证命令：cmake --build build && ./build/app_registry_test（逐条 PASS/FAIL，
# 退出码非 0 即失败）
qt_add_executable(app_registry_test
    src/backend/host/app_registry_test.cpp
    src/backend/host/AppRegistry.cpp
)
target_include_directories(app_registry_test PRIVATE src/backend src/backend/host)
qt_add_resources(app_registry_test "subapp-manifests"
    PREFIX "/steer/apps"
    BASE "${CMAKE_BINARY_DIR}/steer-apps"
    FILES "${CMAKE_BINARY_DIR}/steer-apps/manifests.json"
)
target_link_libraries(app_registry_test PRIVATE
    Qt6::Core
    # QML_ELEMENT/QML_SINGLETON 注解与引擎单例纪律验证需要 QtQml
    Qt6::Qml
)
set_target_properties(app_registry_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME app_registry COMMAND app_registry_test)

# ---- quickidea_editor_layout_test：QuickIdea 编辑器分屏/页签布局 headless 回归 ----
qt_add_executable(quickidea_editor_layout_test
    src/backend/quickidea/quickidea_editor_layout_test.cpp
    src/backend/quickidea/QuickIdeaEditorLayout.cpp
)
target_include_directories(quickidea_editor_layout_test PRIVATE
    src/backend src/backend/quickidea)
target_link_libraries(quickidea_editor_layout_test PRIVATE
    Qt6::Core
    Qt6::Qml
)
set_target_properties(quickidea_editor_layout_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    AUTOMOC ON
)
add_test(NAME quickidea_editor_layout COMMAND quickidea_editor_layout_test)

# ---- quickidea_server_test：QuickIdea sidecar 多 window 宿主/会话 headless 回归
# 假 server 为 tests/quickidea/fake_server.py（python3 启动，经 shebang 可执行）；
# 覆盖握手协议/命令缺失/可执行缺失/多 window 请求/事件/通道隔离/取消/错误映射/
# 崩溃恢复/最后窗口释放停进程。
qt_add_executable(quickidea_server_test
    src/backend/quickidea/quickidea_server_test.cpp
    src/backend/quickidea/ide_server_host.cpp
    src/backend/quickidea/ide_window_session.cpp
    src/backend/quickidea/ide_server_path.cpp
    src/backend/host/StateRoot.cpp
)
target_include_directories(quickidea_server_test PRIVATE
    src/backend src/backend/quickidea src/backend/host)
target_compile_definitions(quickidea_server_test PRIVATE
    QUICKIDEA_FAKE_SERVER="${CMAKE_CURRENT_SOURCE_DIR}/tests/quickidea/fake_server.py"
)
target_link_libraries(quickidea_server_test PRIVATE
    Qt6::Core
    Qt6::Qml
)
set_target_properties(quickidea_server_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    AUTOMOC ON
)
add_test(NAME quickidea_server COMMAND quickidea_server_test)

# NavigationController / HoverController 鼠标语言服务交互回归（goto kind 分流、self-target→
# 用法弹窗、dismiss 竞态、hover 链接态失效）；同 fake server 架构。
qt_add_executable(quickidea_navigation_test
    src/backend/quickidea/quickidea_navigation_test.cpp
    src/backend/quickidea/navigation_controller.cpp
    src/backend/quickidea/hover_controller.cpp
    src/backend/quickidea/lsp_client.cpp
    src/backend/quickidea/location_model.cpp
    src/backend/quickidea/ide_server_host.cpp
    src/backend/quickidea/ide_window_session.cpp
    src/backend/quickidea/ide_server_path.cpp
    src/backend/host/StateRoot.cpp
)
target_include_directories(quickidea_navigation_test PRIVATE
    src/backend src/backend/quickidea src/backend/host)
target_compile_definitions(quickidea_navigation_test PRIVATE
    QUICKIDEA_FAKE_SERVER="${CMAKE_CURRENT_SOURCE_DIR}/tests/quickidea/fake_server.py"
)
target_link_libraries(quickidea_navigation_test PRIVATE
    Qt6::Core
    Qt6::Gui
    Qt6::Qml
)
set_target_properties(quickidea_navigation_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    AUTOMOC ON
)
add_test(NAME quickidea_navigation COMMAND quickidea_navigation_test)

# ---- quickidea_bench：QuickIdeaController + EditorView 每键同步路径基准（headless）----
# 复用 tests/quickidea/fake_server.py 夹具走真实 openProject/openFile/attachPaneEditor
# 流程；计时 report-only 出 JSON（docs/quickidea-perf-baseline.md），不进 ctest
# 硬阈值。与 Steer 同源编译 QuickIdea 应用层与所需宿主依赖。
qt_add_executable(quickidea_bench
    tests/quickidea/quickidea_bench.cpp
    src/backend/quickidea/ide_server_path.cpp
    src/backend/quickidea/ide_server_host.cpp
    src/backend/quickidea/ide_window_session.cpp
    src/backend/quickidea/QuickIdeaEditorLayout.cpp
    src/backend/quickidea/quick_idea_controller.cpp
    src/backend/quickidea/changeset_json.cpp
    src/backend/quickidea/lsp_client.cpp
    src/backend/quickidea/vcs_client.cpp
    src/backend/quickidea/git_changes_model.cpp
    src/backend/quickidea/git_controller.cpp
    src/backend/quickidea/markdown_document.cpp
    src/backend/quickidea/file_tree_model.cpp
    src/backend/quickidea/search_results_model.cpp
    src/backend/quickidea/completion_model.cpp
    src/backend/quickidea/completion_edit.cpp
    src/backend/quickidea/completion_controller.cpp
    src/backend/quickidea/hover_controller.cpp
    src/backend/quickidea/insight_controller.cpp
    src/backend/quickidea/diagnostics_model.cpp
    src/backend/quickidea/editor_assist_controller.cpp
    src/backend/quickidea/lexical_highlighter.cpp
    src/backend/quickidea/location_model.cpp
    src/backend/quickidea/navigation_controller.cpp
    src/backend/host/StateRoot.cpp
    src/backend/host/SettingsStore.cpp
    src/backend/host/HostNotifier.cpp
    src/backend/host/AppRegistry.cpp
)
target_include_directories(quickidea_bench PRIVATE
    src/backend src/backend/quickidea src/backend/host)
target_compile_definitions(quickidea_bench PRIVATE
    "STEER_SOURCE_DIR=\"${CMAKE_CURRENT_SOURCE_DIR}\""
    "QUICKIDEA_FAKE_SERVER=\"${CMAKE_CURRENT_SOURCE_DIR}/tests/quickidea/fake_server.py\""
)
target_link_libraries(quickidea_bench PRIVATE
    Qt6::Core
    Qt6::Gui
    Qt6::Quick
    Qt6::Qml
    Qt6::Concurrent
    QuickMirror::Editor
)
set_target_properties(quickidea_bench PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    AUTOMOC ON
)

# ---- event_bus_test：宿主事件/事实面（EventBus）headless 回归
#（issues-1208 issue_7，docs/subapp-framework.md §5.8）----
# 纯控制台 QCoreApplication，绝不打开 GUI。覆盖：信封字段与 time 落窗/框架四词/
# 可选键缺省省略/空 appId·name 丢弃 + 告警/未登记 steer.* 保留前缀丢弃/非 steer.
# 自定义名透传/options 覆写 appId·name·time 无效/sheetId+address 同时非空丢弃/
# 空串归一/非串 summary·非 map data 忽略/多订阅者同收/QML 单例 singletonInstance
# 同实例 + QMetaObject 调 publish。
# 验证命令：cmake --build build --target event_bus_test && ./build/event_bus_test
#（逐条 PASS/FAIL，退出码非 0 即失败）
qt_add_executable(event_bus_test
    src/backend/host/event_bus_test.cpp
    src/backend/host/EventBus.cpp
)
target_include_directories(event_bus_test PRIVATE src/backend src/backend/host)
target_link_libraries(event_bus_test PRIVATE
    Qt6::Core
    # QML_ELEMENT/QML_SINGLETON 注解与引擎单例纪律验证需要 QtQml
    Qt6::Qml
)
set_target_properties(event_bus_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME event_bus COMMAND event_bus_test)

# ---- settings_store_test：SettingsStore settings.json 写者 headless 回归
#（sub-app 框架 PR2 任务 A，docs/subapp-framework.md §5.5/§10/§11.5）----
# 纯控制台 QCoreApplication，绝不打开 GUI。覆盖：defaults（文件缺失/坏 JSON/
# 非对象根）/golden 双向锁定写侧（真实 pi schema + 遗留未知键 → 写产物逐字节
# 等于 tests/fixtures/settings-golden.json，读侧 pi-harness settings.test.ts
# 对同一份夹具断言）/topLevel 提升（disabledExtensions 落根键不落
# pi.disabledExtensions）/未知键保留 + 浅合并/schema 校验拒绝（type/enum/
# min-max/string-set 元素/未声明键，失败不落盘不发信号）/stateRoot 隔离
#（显式临时目录 + STEER_STATE_ROOT env 同源）/QSaveFile 原子写无残留/
# 无分区 appId 拒绝/QML 单例纪律 + schema 经引擎 AppRegistry 懒取。
# qrc manifests.json 与主应用同源（configure 期 gen 产物）；golden 夹具经
# STEER_SOURCE_DIR 从源树直读（sidecar_runtime_test 夹具同款纪律）。
# 验证命令：cmake --build build && ./build/settings_store_test（逐条 PASS/FAIL，
# 退出码非 0 即失败）
qt_add_executable(settings_store_test
    src/backend/host/settings_store_test.cpp
    src/backend/host/SettingsStore.cpp
    src/backend/host/StateRoot.cpp
    src/backend/host/AppRegistry.cpp
)
target_include_directories(settings_store_test PRIVATE src/backend src/backend/host)
target_compile_definitions(settings_store_test PRIVATE
    "STEER_SOURCE_DIR=\"${CMAKE_CURRENT_SOURCE_DIR}\""
)
qt_add_resources(settings_store_test "subapp-manifests"
    PREFIX "/steer/apps"
    BASE "${CMAKE_BINARY_DIR}/steer-apps"
    FILES "${CMAKE_BINARY_DIR}/steer-apps/manifests.json"
)
target_link_libraries(settings_store_test PRIVATE
    Qt6::Core
    # QML_ELEMENT/QML_SINGLETON 注解与引擎单例纪律验证需要 QtQml
    Qt6::Qml
)
set_target_properties(settings_store_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME settings_store COMMAND settings_store_test)

# ---- update_protocol_test / update_controller_test：自动更新协议与本地 HTTP 回归 ----
# 纯控制台 QCoreApplication，无真实网络/无真实安装。协议测试覆盖 endpoint 默认与
# 校验、版本比较、清单 fail-closed、Ed25519 签名；控制器测试用本地 QTcpServer
# 夹具覆盖 latest 302、下载流式校验、取消、篡改拒绝、apply job、apply-result。
# 验证命令：ctest -R '^update_' 或 ./build/update_protocol_test && ./build/update_controller_test
qt_add_executable(update_protocol_test
    src/backend/update/update_protocol_test.cpp
    src/backend/update/UpdateProtocol.cpp
    src/backend/update/TreeManifest.cpp
)
target_include_directories(update_protocol_test PRIVATE src/backend src/backend/update)
target_compile_definitions(update_protocol_test PRIVATE
    "STEER_UPDATE_PUBLIC_KEY_B64=\"${STEER_UPDATE_PUBLIC_KEY_B64}\""
)
target_link_libraries(update_protocol_test PRIVATE
    Qt6::Core
    OpenSSL::Crypto
)
set_target_properties(update_protocol_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME update_protocol COMMAND update_protocol_test)

qt_add_executable(update_controller_test
    src/backend/update/update_controller_test.cpp
    src/backend/update/UpdateController.cpp
    src/backend/update/UpdateProtocol.cpp
    src/backend/update/TreeManifest.cpp
    src/backend/host/StateRoot.cpp
)
target_include_directories(update_controller_test PRIVATE src/backend src/backend/update src/backend/host)
target_compile_definitions(update_controller_test PRIVATE
    "STEER_APP_VERSION=\"${STEER_APP_VERSION}\""
    "STEER_PACKAGED_BUILD=0"
    "STEER_UPDATE_PUBLIC_KEY_B64=\"${STEER_UPDATE_PUBLIC_KEY_B64}\""
)
target_link_libraries(update_controller_test PRIVATE
    Qt6::Core
    Qt6::Network
    Qt6::Qml
    Qt6::Concurrent
    OpenSSL::Crypto
    ZLIB::ZLIB
    ${STEER_ZSTD_TARGET}
)
set_target_properties(update_controller_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    AUTOMOC ON
)
add_test(NAME update_controller COMMAND update_controller_test)

if(UNIX)
    # ---- updater_tree_test：SteerUpdater tree 物化/校验/哈希/xattr 纯 POSIX 回归 ----
    # 不链接 Qt；覆盖已安装树物化（overlay/额外条目清理/只读目录最终权限/末位 chmod）、
    # verifyTree 失败路径、SHA-256 与 macOS com.apple.cs.* xattr 清理/重写。
    add_executable(updater_tree_test
        src/updater/tree_fs_test.cpp
        src/updater/TreeFs.cpp
        src/backend/update/TreeManifest.cpp
    )
    target_include_directories(updater_tree_test PRIVATE src/backend src/updater)
    target_link_libraries(updater_tree_test PRIVATE OpenSSL::Crypto)
    set_target_properties(updater_tree_test PROPERTIES
        RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    )
    add_test(NAME updater_tree COMMAND updater_tree_test)
endif()

# ---- sheet_exposure_test：SheetExposure 协议端点 headless 回归 ----
qt_add_executable(sheet_exposure_test
    src/backend/host/sheet_exposure_test.cpp
    src/backend/host/SheetExposure.h
    src/backend/host/SheetExposure.cpp
    src/backend/host/SheetConfirmation.h
    src/backend/host/SheetConfirmation.cpp
)
target_include_directories(sheet_exposure_test PRIVATE src/backend src/backend/host)
target_link_libraries(sheet_exposure_test PRIVATE
    Qt6::Core
    Qt6::Qml
)
set_target_properties(sheet_exposure_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    AUTOMOC ON
)
add_test(NAME sheet_exposure COMMAND sheet_exposure_test)

# ---- browser_test：浏览器纯逻辑 C++ 单例回归（QML JS 迁入 C++）----
# 原 tests/qml/tst_BrowserUa.qml / tst_Omnibox.qml 的断言等义迁移：BrowserUa
# Chrome UA 别名 derive（跨平台/版本无关/幂等）+ Omnibox 地址栏启发式与
# encodeURIComponent / AI Mode 常量；headless 控制台，不依赖 QML 引擎。
qt_add_executable(browser_test
    src/backend/browser/browser_test.cpp
    src/backend/browser/BrowserUa.h
    src/backend/browser/BrowserUa.cpp
    src/backend/browser/Omnibox.h
    src/backend/browser/Omnibox.cpp
    src/backend/browser/BrowserContext.h
    src/backend/browser/BrowserContext.cpp
    src/backend/browser/BrowserPageBridge.h
    src/backend/browser/BrowserPageBridge.cpp
    src/backend/browser/BrowserScripts.h
    src/backend/browser/BrowserScripts.cpp
    src/backend/browser/BrowserSheetApi.h
    src/backend/browser/BrowserSheetApi.cpp
    src/backend/host/SheetExposure.h
    src/backend/host/SheetExposure.cpp
    src/backend/host/SettingsStore.h
    src/backend/host/SettingsStore.cpp
    src/backend/host/AppRegistry.h
    src/backend/host/AppRegistry.cpp
    src/backend/host/StateRoot.h
    src/backend/host/StateRoot.cpp
)
target_include_directories(browser_test PRIVATE src/backend src/backend/host)
target_link_libraries(browser_test PRIVATE
    Qt6::Core
    # QML_ELEMENT/QML_SINGLETON 注解 + QQmlEngine::singletonInstance 需要 QtQml
    Qt6::Qml
    # BrowserScripts 读 :/qtwebchannel/qwebchannel.js（QtWebChannel qrc 资源）
    Qt6::WebChannel
)
# QtWebChannel 只为它的 qrc 资源而链（本目标零符号引用）：资源由库内静态初始化器
# 注册，Ubuntu 的 binutils 默认 --as-needed 会把「没引用任何符号」的库从 DT_NEEDED
# 丢掉，运行时 :/qtwebchannel/qwebchannel.js 不存在（Fedora/macOS 的 ld 默认不丢，
# 所以本地过、ubuntu CI 红）。
if(CMAKE_CXX_COMPILER_ID STREQUAL "GNU" AND CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_link_options(browser_test PRIVATE "-Wl,--no-as-needed")
    target_link_libraries(browser_test PRIVATE "-Wl,--as-needed")
endif()
set_target_properties(browser_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME browser COMMAND browser_test)

# ---- attention_registry_test：宿主注意力投影 C++ 单例回归 ----
# 原 Steer/AttentionRegistry.qml 迁入 C++ 后的语义锁定（raise/去重/clear/
# dropSheet/dropAddress/entriesList/entriesOfApp + 信号）；纯控制台。
qt_add_executable(attention_registry_test
    src/backend/host/attention_registry_test.cpp
    src/backend/host/AttentionRegistry.h
    src/backend/host/AttentionRegistry.cpp
)
target_include_directories(attention_registry_test PRIVATE src/backend src/backend/host)
target_link_libraries(attention_registry_test PRIVATE
    Qt6::Core
    Qt6::Qml
)
set_target_properties(attention_registry_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME attention_registry COMMAND attention_registry_test)

# ---- suggest_sources_test：原 SuggestSources.js 迁入 C++ 后的语义锁定 ----
# 覆盖触发形状（slash/file）、命令/参数/文件源排序与富文本标注、mock 文件表
# 与上限。纯控制台。
qt_add_executable(suggest_sources_test
    Steer/piano/suggest/suggest_sources_test.cpp
    Steer/piano/suggest/SuggestSources.h
    Steer/piano/suggest/SuggestSources.cpp
)
target_include_directories(suggest_sources_test PRIVATE src/backend Steer/piano/suggest)
target_link_libraries(suggest_sources_test PRIVATE
    Qt6::Core
    Qt6::Qml
)
set_target_properties(suggest_sources_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME suggest_sources COMMAND suggest_sources_test)

# ---- model_picker_logic_test：ModelPicker 内嵌 JS 迁入 C++ 后的语义锁定 ----
# 覆盖千分位格式化、provider 保序分组、大小写不敏感过滤四字段并集与 nullish
# 回退。纯控制台（Gui 仅因 widestLabelWidth 的 QFont 签名而链接；字体实测面由
# tst_ComposerToolbar 在 GUI 进程覆盖）。
qt_add_executable(model_picker_logic_test
    Steer/piano/model_picker_logic_test.cpp
    Steer/piano/ModelPickerLogic.h
    Steer/piano/ModelPickerLogic.cpp
)
target_include_directories(model_picker_logic_test PRIVATE src/backend Steer/piano)
target_link_libraries(model_picker_logic_test PRIVATE
    Qt6::Core
    Qt6::Gui
    Qt6::Qml
)
set_target_properties(model_picker_logic_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME model_picker_logic COMMAND model_picker_logic_test)

# ---- queue_reorder_logic_test：QueuePanel 拖拽/重排/归一/闪光纯逻辑单测 ----
# 覆盖 resolveDrop 同泳道槽/钳制/no-op、applyReorder 字段保留、snapshotOrder、
# stepBeforeId、laneBoundaryIndex、freshIdsJson/mergeSeenIdsJson/isFlashing。
qt_add_executable(queue_reorder_logic_test
    Steer/piano/queue_reorder_logic_test.cpp
    Steer/piano/QueueReorderLogic.h
    Steer/piano/QueueReorderLogic.cpp
)
target_include_directories(queue_reorder_logic_test PRIVATE src/backend Steer/piano)
target_link_libraries(queue_reorder_logic_test PRIVATE
    Qt6::Core
    Qt6::Qml
)
set_target_properties(queue_reorder_logic_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME queue_reorder_logic COMMAND queue_reorder_logic_test)

# ---- fork_graph_layout_test：分叉 graph 布局纯逻辑单测 ----
# 覆盖单根链、多叉子树宽度、多根横排、断链按独立根、badge 取 reason / child。
qt_add_executable(fork_graph_layout_test
    Steer/piano/fork_graph_layout_test.cpp
    Steer/piano/ForkGraphLayout.h
    Steer/piano/ForkGraphLayout.cpp
    src/backend/piano/PianoDiff.h
    src/backend/piano/PianoDiff.cpp
)
target_include_directories(fork_graph_layout_test PRIVATE src/backend Steer/piano)
target_link_libraries(fork_graph_layout_test PRIVATE
    Qt6::Core
    Qt6::Qml
)
set_target_properties(fork_graph_layout_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME fork_graph_layout COMMAND fork_graph_layout_test)

# ---- quote_composer_logic_test：QuoteComposer 内嵌 JS 迁入 C++ 后的语义锁定 ----
# 覆盖 rowFromQuote、buildQuotes、canFire。纯控制台。
qt_add_executable(quote_composer_logic_test
    Steer/piano/annotate/quote_composer_logic_test.cpp
    Steer/piano/annotate/QuoteComposerLogic.h
    Steer/piano/annotate/QuoteComposerLogic.cpp
)
target_include_directories(quote_composer_logic_test PRIVATE
    src/backend Steer/piano/annotate)
target_link_libraries(quote_composer_logic_test PRIVATE
    Qt6::Core
    Qt6::Qml
)
set_target_properties(quote_composer_logic_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME quote_composer_logic COMMAND quote_composer_logic_test)

# ---- piano_wire_test：PianoWire op 应用器语义锁定（docs/piano-protocol.md §6）----
# 覆盖七类 op 正语义（嵌套造路径/末尾拼接/重排/根替换）、严格错误面（坏 tag/元数/
# 载荷/越界/非双射置换）、JSON 解析（数字保持 double、2^53 id 无精度损失）与
# 真实视图流序列（value → 流式 a → entries 拼接 → 窗口裁剪 → r）。纯控制台。
qt_add_executable(piano_wire_test
    src/backend/piano/piano_wire_test.cpp
    src/backend/piano/PianoWire.h
    src/backend/piano/PianoWire.cpp
)
target_include_directories(piano_wire_test PRIVATE src/backend)
target_link_libraries(piano_wire_test PRIVATE
    Qt6::Core
    Qt6::Qml
)
set_target_properties(piano_wire_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME piano_wire COMMAND piano_wire_test)

# ---- piano_models_test：Piano 三列表模型差分/角色语义锁定 ----
# 覆盖条目模型（追加/earlier 前置/窗口头部裁剪/根替换/角色内容）、工具调用模型
# （pending → running+output → done+result、错误结果、槽位差分）、收箱模型
# （rowsMoved 重排/增删差分/角色内容 + write 条目 entry.kind/summary 角色）、
# 模型目录的 type 过滤（非 chat 条目不入表）。纯控制台。
qt_add_executable(piano_models_test
    src/backend/piano/piano_models_test.cpp
    src/backend/piano/PianoWire.h
    src/backend/piano/PianoWire.cpp
    src/backend/piano/PianoDiff.h
    src/backend/piano/PianoDiff.cpp
    src/backend/piano/PianoEntryModel.h
    src/backend/piano/PianoEntryModel.cpp
    src/backend/piano/PianoTimeline.h
    src/backend/piano/PianoTimeline.cpp
    src/backend/piano/PianoToolCallModel.h
    src/backend/piano/PianoToolCallModel.cpp
    src/backend/piano/PianoInboxModel.h
    src/backend/piano/PianoInboxModel.cpp
    src/backend/piano/PianoCatalogModels.h
    src/backend/piano/PianoCatalogModels.cpp
    # CatalogModels 持活会话的 QPointer<PianoConversation>，需其完整类型与实现
    src/backend/piano/PianoConversation.h
    src/backend/piano/PianoConversation.cpp
    src/backend/piano/PianoAskController.h
    src/backend/piano/PianoAskController.cpp
    src/backend/piano/PianoAskResult.h
    src/backend/piano/PianoAskResult.cpp
)
target_include_directories(piano_models_test PRIVATE src/backend)
target_link_libraries(piano_models_test PRIVATE
    Qt6::Core
    Qt6::Qml
)
set_target_properties(piano_models_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME piano_models COMMAND piano_models_test)

# ---- piano_conversation_test：PianoConversation 频道控制器语义锁定 ----
# 覆盖 attach 双形态（conversationId / key+cwd + NotFound 错误面）、五份真实
# 录制回放的派生状态（busy/streaming/usage/工具槽/收箱/运行失败）、全部命令
# 出站 JSON 形状（interruptAndSend 顺序、queueMove 编辑形状、entries 翻页）、
# ok:false → commandFailed、settled 转发。录制素材按源码相对路径读取。
qt_add_executable(piano_conversation_test
    src/backend/piano/piano_conversation_test.cpp
    src/backend/piano/PianoWire.h
    src/backend/piano/PianoWire.cpp
    src/backend/piano/PianoDiff.h
    src/backend/piano/PianoDiff.cpp
    src/backend/piano/PianoEntryModel.h
    src/backend/piano/PianoEntryModel.cpp
    src/backend/piano/PianoTimeline.h
    src/backend/piano/PianoTimeline.cpp
    src/backend/piano/PianoToolCallModel.h
    src/backend/piano/PianoToolCallModel.cpp
    src/backend/piano/PianoInboxModel.h
    src/backend/piano/PianoInboxModel.cpp
    src/backend/piano/PianoConversation.h
    src/backend/piano/PianoConversation.cpp
    src/backend/piano/PianoAskController.h
    src/backend/piano/PianoAskController.cpp
    src/backend/piano/PianoAskResult.h
    src/backend/piano/PianoAskResult.cpp
)
target_include_directories(piano_conversation_test PRIVATE src/backend)
target_link_libraries(piano_conversation_test PRIVATE
    Qt6::Core
    Qt6::Qml
)
set_target_properties(piano_conversation_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME piano_conversation COMMAND piano_conversation_test)

# ---- workspace_file_index_test：工作区文件索引语义锁定 ----
# 覆盖 git 仓内 ls-files 口径（ignored 不入、untracked 入）与非仓走查的剪枝
# （隐藏目录/文件、node_modules、深度与条数封顶）、三角色内容、query 的
# fileItems 同形条目与模糊排序、root 变更的代际作废（迟到结果不落模型）、
# 清空回就绪空集。worker 结果经事件循环等待；git 在场才跑 git 分支（无 git
# 环境自动回落走查，断言只锁走查口径）。纯控制台。
qt_add_executable(workspace_file_index_test
    src/backend/piano/workspace_file_index_test.cpp
    src/backend/piano/WorkspaceFileIndex.h
    src/backend/piano/WorkspaceFileIndex.cpp
    Steer/piano/suggest/SuggestSources.h
    Steer/piano/suggest/SuggestSources.cpp
)
target_include_directories(workspace_file_index_test PRIVATE src/backend Steer/piano)
target_link_libraries(workspace_file_index_test PRIVATE
    Qt6::Core
    Qt6::Concurrent
    Qt6::Qml
)
set_target_properties(workspace_file_index_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME workspace_file_index COMMAND workspace_file_index_test)

# ---- piano_link_test：PianoLink 进程装配层 headless 回归 ----
# 纯控制台 QCoreApplication，绝不打开 GUI；自写最小 piano sidecar
#（script/piano-test-fixture.mjs，与 sidecar-test-fixture.mjs 同一运行时）经真实
# 管道驱动：懒启动 + hello 字段（protocolVersion/pianoDurableVersion/pianoProtocol）/
# 目录模型自动刷新（models 两 provider 展平、conversations 两行）/频道装配闭环
# （channel.open → attach → 罐头录制流送）/send 双向往返/shutdown 脱离/重启重附着。
# 与 Steer 共用同一份 PianoLink/SidecarRuntime/plugins/shell 源码。
# 验证命令：cmake --build build --target piano_link_test && ./build/piano_link_test
#（逐条 PASS/FAIL，退出码非 0 即失败）
qt_add_executable(piano_link_test
    src/backend/piano/piano_link_test.cpp
    src/backend/piano/PianoWire.h
    src/backend/piano/PianoWire.cpp
    src/backend/piano/PianoDiff.h
    src/backend/piano/PianoDiff.cpp
    src/backend/piano/PianoEntryModel.h
    src/backend/piano/PianoEntryModel.cpp
    src/backend/piano/PianoTimeline.h
    src/backend/piano/PianoTimeline.cpp
    src/backend/piano/PianoToolCallModel.h
    src/backend/piano/PianoToolCallModel.cpp
    src/backend/piano/PianoInboxModel.h
    src/backend/piano/PianoInboxModel.cpp
    src/backend/piano/PianoConversation.h
    src/backend/piano/PianoConversation.cpp
    src/backend/piano/PianoAskController.h
    src/backend/piano/PianoAskController.cpp
    src/backend/piano/PianoAskResult.h
    src/backend/piano/PianoAskResult.cpp
    src/backend/piano/PianoSidecarTransport.h
    src/backend/piano/PianoSidecarTransport.cpp
    src/backend/piano/PianoCatalogModels.h
    src/backend/piano/PianoCatalogModels.cpp
    src/backend/piano/PianoLink.h
    src/backend/piano/PianoLink.cpp
    # SidecarProcess headless 直驱（PianoLink 的进程句柄）：runtime/framing/
    # 声明解析/频道/进程句柄 + AppRegistry·EventBus·StateRoot 符号（include 面）
    src/backend/host/SidecarRuntime.cpp
    src/backend/host/SidecarFraming.cpp
    src/backend/host/AppRegistry.cpp
    src/backend/host/EventBus.cpp
    src/backend/host/StateRoot.cpp
    src/backend/plugins/shell/SidecarDeclarations.cpp
    src/backend/plugins/shell/SidecarChannel.cpp
    src/backend/plugins/shell/SidecarProcess.cpp
    src/backend/plugins/shell/SidecarPlugin.cpp
)
target_include_directories(piano_link_test PRIVATE src/backend src/backend/piano
    src/backend/host src/backend/plugins/shell)
# STEER_SOURCE_DIR：夹具与录制素材（piano-harness/mock/chat.json）按源码根定位
target_compile_definitions(piano_link_test PRIVATE
    "STEER_SOURCE_DIR=\"${CMAKE_CURRENT_SOURCE_DIR}\""
)
target_link_libraries(piano_link_test PRIVATE
    Qt6::Core
    # QML_ELEMENT/QML_UNCREATABLE 注解与 QQmlEngine 所有权接口需要 QtQml
    Qt6::Qml
    # LoginShellEnv 对象库（sidecar 测试不拖入 ghostty/Quick，直链对象库）
    steer-login-shell-env
)
set_target_properties(piano_link_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    AUTOMOC ON
)
add_test(NAME piano_link COMMAND piano_link_test)
set_tests_properties(piano_link PROPERTIES
    ENVIRONMENT "STEER_PI_NO_LOGIN_ENV=1")


# ---- image_attachment_test：composer 粘贴图片归一化 + 附件列表控制器回归 ----
# 覆盖：PNG 直通（≤1MiB、≤2048）/ 超长边缩到 2048 / 重编后 ≤5MiB / SVG 拒 / 非图片
# unsupported / 表格文本仲裁（hasHtml <table 与含 \t 文本）/ 第 9 张拒；合成 QImage 与
# 临时文件做夹具，离 UI 线程结果经事件循环等待。
qt_add_executable(image_attachment_test
    src/backend/piano/image_attachment_test.cpp
    src/backend/piano/ImageAttachment.h
    src/backend/piano/ImageAttachment.cpp
    # provider 直读 ImageCache（评审 th_5CAEPW：删副本表，ImageCache 是字节唯一副本）
    src/backend/piano/ImageCache.h
    src/backend/piano/ImageCache.cpp
    src/backend/piano/TranscriptImageProvider.h
    src/backend/piano/TranscriptImageProvider.cpp
    src/backend/piano/ImageViewerGeometry.h
    src/backend/piano/ImageViewerState.h
    src/backend/piano/ImageViewerState.cpp
)
target_include_directories(image_attachment_test PRIVATE src/backend src/backend/piano)
target_compile_definitions(image_attachment_test PRIVATE STEER_SOURCE_DIR="${CMAKE_CURRENT_SOURCE_DIR}")
target_link_libraries(image_attachment_test PRIVATE
    Qt6::Core
    Qt6::Gui
    Qt6::Concurrent
    Qt6::Qml
)
set_target_properties(image_attachment_test PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}")
add_test(NAME image_attachment COMMAND image_attachment_test)

# ---- selection_copy_test：转录选区拷贝拼接回归（Piano 二期 #7）----
# 覆盖：跨块按阅读顺序拼接 text/plain / 格式化块（markdownSource + 整块覆盖）
# 产 text/markdown、部分块按块内选区文本 / 无选区空返回且不动剪贴板。
# FakeEdit 反射面与 Qt Quick TextEdit 同形子集（length/text/getText）。
qt_add_executable(selection_copy_test
    src/backend/piano/selection_copy_test.cpp
    src/backend/piano/SelectionController.h
    src/backend/piano/SelectionController.cpp
)
target_include_directories(selection_copy_test PRIVATE src/backend src/backend/piano)
target_link_libraries(selection_copy_test PRIVATE
    Qt6::Core
    Qt6::Gui
    Qt6::Quick
    Qt6::Qml
    Qt6::Test
)
set_target_properties(selection_copy_test PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}")
add_test(NAME piano_selection_copy COMMAND selection_copy_test)

# ---- transcript_image_provider_test：转录图片 provider + 看图器开合位 + 缩放/平移几何 ----
qt_add_executable(transcript_image_provider_test
    src/backend/piano/transcript_image_provider_test.cpp
    # provider 直读 ImageCache（评审 th_5CAEPW：删副本表，ImageCache 是字节唯一副本）
    src/backend/piano/ImageCache.h
    src/backend/piano/ImageCache.cpp
    src/backend/piano/TranscriptImageProvider.h
    src/backend/piano/TranscriptImageProvider.cpp
    src/backend/piano/ImageViewerGeometry.h
    src/backend/piano/ImageViewerState.h
    src/backend/piano/ImageViewerState.cpp
)
target_include_directories(transcript_image_provider_test PRIVATE src/backend src/backend/piano)
target_link_libraries(transcript_image_provider_test PRIVATE
    Qt6::Core
    Qt6::Gui
    Qt6::Quick
    Qt6::Qml
)
set_target_properties(transcript_image_provider_test PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}")
add_test(NAME transcript_image_provider COMMAND transcript_image_provider_test)

# ---- qml 直跑台架运行器（qml CLI 无 C++ 类型注册；替换 $QML_BIN 默认）----
# 显式注册迁入 C++ 的 QML 单例（Highlight / SuggestSources 等）
# 后加载 QML 文件；与 build/Steer/qmldir 公共 QML 类型并存（Phase 2 迁移基础设施）。
qt_add_executable(steer_qml_runner
    tests/support/steer_qml_runner_main.cpp
    tests/support/steer_qml_runner_types.h
    # Piano 会话数据面（轻量，无 PianoLink 进程链）：IntegrateShots 的 Composer
    # 需要一个回放会话（PianoReplay）
    tests/support/piano_qml_runner_types.h
    src/backend/piano/PianoWire.h
    src/backend/piano/PianoWire.cpp
    src/backend/piano/PianoDiff.h
    src/backend/piano/PianoDiff.cpp
    src/backend/piano/PianoEntryModel.h
    src/backend/piano/PianoEntryModel.cpp
    src/backend/piano/PianoTimeline.h
    src/backend/piano/PianoTimeline.cpp
    src/backend/piano/PianoViewport.h
    src/backend/piano/PianoViewport.cpp
    src/backend/piano/PianoToolCallModel.h
    src/backend/piano/PianoToolCallModel.cpp
    src/backend/piano/PianoInboxModel.h
    src/backend/piano/PianoInboxModel.cpp
    src/backend/piano/PianoConversation.h
    src/backend/piano/PianoConversation.cpp
    src/backend/piano/PianoAskController.h
    src/backend/piano/PianoAskController.cpp
    src/backend/piano/PianoAskResult.h
    src/backend/piano/PianoAskResult.cpp
    src/backend/piano/PianoCatalogModels.h
    src/backend/piano/PianoCatalogModels.cpp
    src/backend/piano/PianoReplay.h
    src/backend/piano/PianoReplay.cpp
    Steer/piano/hl/Highlight.h
    Steer/piano/hl/Highlight.cpp
    Steer/piano/suggest/SuggestSources.h
    Steer/piano/suggest/SuggestSources.cpp
    Steer/piano/ModelPickerLogic.h
    Steer/piano/ModelPickerLogic.cpp
    Steer/piano/QueueReorderLogic.h
    Steer/piano/QueueReorderLogic.cpp
        Steer/piano/ForkGraphLayout.h
        Steer/piano/ForkGraphLayout.cpp
        src/backend/piano/WorkspaceFileIndex.h
        src/backend/piano/WorkspaceFileIndex.cpp
    Steer/piano/annotate/QuoteComposerLogic.h
    Steer/piano/annotate/QuoteComposerLogic.cpp
    src/backend/piano/ImageCache.h
    src/backend/piano/ImageCache.cpp
    src/backend/piano/TranscriptImageProvider.h
    src/backend/piano/TranscriptImageProvider.cpp
    src/backend/piano/ImageViewerGeometry.h
    src/backend/piano/ImageViewerState.h
    src/backend/piano/ImageViewerState.cpp
    src/backend/piano/ImageAttachment.h
    src/backend/piano/ImageAttachment.cpp
    src/backend/piano/TranscriptImageProvider.h
    src/backend/piano/TranscriptImageProvider.cpp
    src/backend/piano/ImageViewerGeometry.h
    src/backend/piano/ImageViewerState.h
    src/backend/piano/ImageViewerState.cpp
    src/backend/piano/SelectionController.h
    src/backend/piano/SelectionController.cpp
    src/backend/host/ContainerDrain.h
    src/backend/host/ContainerDrain.cpp
    src/backend/host/HostNotifier.h
    src/backend/host/HostNotifier.cpp
    src/backend/host/SheetLifecycle.h
    src/backend/host/SheetLifecycle.cpp
    src/backend/host/SidebarLogic.h
    src/backend/host/SidebarLogic.cpp
    src/backend/host/CanvasGeometry.h
    src/backend/host/CanvasGeometry.cpp
    src/backend/host/LayoutLogic.h
    src/backend/host/LayoutLogic.cpp
    src/backend/host/ShellDeriveLogic.h
    src/backend/host/ShellDeriveLogic.cpp
    src/backend/host/GlyphTable.h
    src/backend/host/GlyphTable.cpp
    Steer/piano/math/MathDoc.h
    Steer/piano/math/MathDoc.cpp
    Steer/piano/math/MathMetrics.h
    Steer/piano/math/MathMetrics.cpp
    Steer/piano/math/MathMl.h
    Steer/piano/math/MathMl.cpp
    Steer/piano/math/QuickTex.h
    Steer/piano/math/QuickTex.cpp
    src/backend/mermaid/MermaidParse.h
    src/backend/mermaid/MermaidParse.cpp
    src/backend/mermaid/MermaidLayout.h
    src/backend/mermaid/MermaidLayout.cpp
)
target_include_directories(steer_qml_runner PRIVATE
    src/backend src/backend/host src/backend/piano src/backend/mermaid
    Steer/piano Steer/piano/math Steer/piano/annotate
    Steer/piano/hl Steer/piano/suggest tests/support)
target_link_libraries(steer_qml_runner PRIVATE
    Qt6::Gui
    Qt6::Qml
    Qt6::Quick
    steer-quicktex
    StreamDown::Quick
)
set_target_properties(steer_qml_runner PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- sheet_bridge_base_qmltest：sheet 桥（SheetBridge）+ 插件句柄的 WebChannel
# 发布面回归（sub-app 框架 PR1 任务 2b 起，Pi 迁移 qink-plugin-shell 后 sheet 桥
# 转为可直接创建的宿主集成面；docs/subapp-framework.md §5.3，评审 r2 附录 A）----
# Qt Quick Test 自定义入口（ime_guards_runner 同款范式）：桥类型经本目标的
# qt_add_qml_module（URI SteerHost）静态注册——与主应用同一条 QML_ELEMENT
# 真实注册路径；断言全在 QML 用例（tests/bridge/tst_SheetBridge.qml：
# SheetBridge {} 直接创建并挂 WebChannel.id "sheet"、attached/notice/noticed
# 发布面、子类继承 dark/title 且 NOTIFY 生效、codespace 发布面含继承属性
# 与子类自有面；tests/bridge/tst_SidecarChannelWebChannel.qml：插件
# 句柄的发布面）。FakeTransport 捕获初始化应答。目录纪律同 tests/ime：stock
# qmltestrunner -input 递归子目录且注不了 C++ 类型，本组用例独立在 tests/bridge/
#（不入 tests/qml/）。
# 验证：ctest -R sheet_bridge_base_qmltest
find_package(Qt6 COMPONENTS QuickTest QUIET)
if(TARGET Qt6::QuickTest)
    qt_add_executable(sheet_bridge_base_runner
        tests/bridge/sheet_bridge_base_runner_main.cpp
    )
    qt_add_qml_module(sheet_bridge_base_runner
        URI SteerHost
        VERSION 1.0
        SOURCES
            src/backend/host/SheetBridge.h
            src/backend/host/SheetBridge.cpp
            # sidecar 进程监管底座：SidecarProcess（下方插件句柄）组合它
            src/backend/host/SidecarRuntime.h
            src/backend/host/SidecarRuntime.cpp
            src/backend/host/SidecarFraming.h
            src/backend/host/SidecarFraming.cpp
            src/backend/LoginShellEnv.h
            src/backend/LoginShellEnv.cpp
            src/backend/codespace/CodespaceBridge.h
            src/backend/codespace/CodespaceBridge.cpp
            src/backend/codespace/GitService.h
            src/backend/codespace/GitService.cpp
            src/backend/codespace/ChangelistStore.h
            src/backend/codespace/ChangelistStore.cpp
            # 假传输（QWebChannelAbstractTransport）：捕获发布面的证据面
            tests/bridge/faketransport.h
            # qink-plugin-shell 的句柄（Pi 迁移的「网页前端 × sidecar」发布面回归，
            # tst_SidecarChannelWebChannel.qml）：进程句柄懒取引擎 AppRegistry 单例，
            # 编译面带上注册表
            src/backend/host/AppRegistry.h
            src/backend/host/AppRegistry.cpp
            # 宿主事件/事实面（issues-1208 issue_7）：SidecarPlugin 懒取引擎单例
            src/backend/host/EventBus.h
            src/backend/host/EventBus.cpp
            src/backend/host/StateRoot.h
            src/backend/host/StateRoot.cpp
            src/backend/plugins/shell/SidecarDeclarations.h
            src/backend/plugins/shell/SidecarDeclarations.cpp
            src/backend/plugins/shell/SidecarChannel.h
            src/backend/plugins/shell/SidecarChannel.cpp
            src/backend/plugins/shell/SidecarProcess.h
            src/backend/plugins/shell/SidecarProcess.cpp
            src/backend/plugins/shell/SidecarPlugin.h
            src/backend/plugins/shell/SidecarPlugin.cpp
    )
    # qmltyperegistrations 以裸文件名探头包含（<SheetBridge.h> 等）
    target_include_directories(sheet_bridge_base_runner PRIVATE
        src/backend src/backend/host src/backend/codespace src/backend/plugins/shell tests/bridge)
    target_compile_definitions(sheet_bridge_base_runner PRIVATE
        SHEET_BRIDGE_TEST_SOURCE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/tests/bridge")
    target_link_libraries(sheet_bridge_base_runner PRIVATE
        Qt6::QuickTest
        Qt6::Quick
        Qt6::Qml
        Qt6::Gui
        # FakeTransport 基类 QWebChannelAbstractTransport + QML WebChannel 面
        Qt6::WebChannel
        # CodespaceBridge fs 任务走 QtConcurrent
        Qt6::Concurrent
    )
    set_target_properties(sheet_bridge_base_runner PROPERTIES
        RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    )
    add_test(NAME sheet_bridge_base_qmltest
        COMMAND sheet_bridge_base_runner
            -input "${CMAKE_CURRENT_SOURCE_DIR}/tests/bridge"
        WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}")
    set_tests_properties(sheet_bridge_base_qmltest PROPERTIES
        ENVIRONMENT "QT_QPA_PLATFORM=offscreen;QT_QUICK_CONTROLS_STYLE=Basic")
endif()

# ---- experience_test：终端体验批 B headless 回归（Paper 默认主题 #8 + 选中
# 即拷贝 #1）----
# QGuiApplication + offscreen（绝不打开窗口；#1 的剪贴板断言需要 QClipboard，
# 纯 QCoreApplication 没有平台剪贴板）。与 Steer/session_test 共用同一份
# TerminalSession/Pty 源码 + vendored 静态库。验证命令：
# cmake --build build && ./build/experience_test（逐条 PASS/FAIL，退出码非 0
# 即失败）
qt_add_executable(experience_test
    src/backend/terminal/experience_test.cpp
)
target_link_libraries(experience_test PRIVATE
    # QGuiApplication/QClipboard（offscreen 平台的进程内剪贴板）由
    # steer-terminal 的 Qt6::Gui PUBLIC 传递
    steer-terminal
)
set_target_properties(experience_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- title_test：运行命令即标题（终端批 C #5）headless 回归 ----
# 纯控制台 QCoreApplication，绝不打开 GUI；覆盖 Pty 前台进程组追踪（Unix
# tcgetpgrp + 进程名 basename，交互 shell 夹具）与 TerminalSession 标题
# 合成（运行命令 > OSC 0/2）。与 Steer/session_test 共用同一份源码。验证
# 命令：cmake --build build && ./build/title_test（逐条 PASS/FAIL，退出码
# 非 0 即失败）
qt_add_executable(title_test
    src/backend/terminal/title_test.cpp
)
target_link_libraries(title_test PRIVATE
    steer-terminal
)
set_target_properties(title_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- render_test：渲染核心 headless 像素回归（PR4a）----
# 纯离屏，绝不打开桌面窗口（QT_QPA_PLATFORM 未设时测试进程内强制 offscreen）。
# 双验证路径：
#   帧逻辑（主验）：buildTerminalFrame 纯函数 + 实例级断言，无 GPU；
#   像素（窗口链）：QQuickRenderControl + OpenGL 离屏 FBO（公开 API，无
#     GuiPrivate），glReadPixels 读回断言——offscreen 平台的默认场景图是
#     software（自定义 QSGMaterial 不可渲染），必须走 render control 自备
#     GL 环境才能驱动真实管线。
# 验证命令：cmake --build build && ./build/render_test（逐条 PASS/FAIL，退出码
# 非 0 即失败）
qt_add_executable(render_test
    src/backend/terminal/render_test.cpp
    # QQuickRenderControl 验证路径需要真实 Item（QML 入口件，与 Steer 同一份）
    src/backend/terminal/TerminalItem.cpp
)
# 字体注册/度量/变体断言需要内嵌字面与主应用同一份 qrc 资源
qt_add_resources(render_test "terminal-fonts"
    PREFIX "/steer/fonts/jetbrains-mono"
    BASE "${STEER_TERMINAL_FONT_DIR}"
    FILES ${STEER_TERMINAL_FONT_FILES}
)
qt_add_shaders(render_test "terminal-render-shaders"
    BATCHABLE
    PREFIX
        "/terminal-render"
    BASE
        src/backend/terminal/shaders
    FILES
        src/backend/terminal/shaders/terminal.vert
        src/backend/terminal/shaders/terminal_bg.frag
        src/backend/terminal/shaders/terminal_tint.frag
        src/backend/terminal/shaders/terminal_glyph.frag
)
target_link_libraries(render_test PRIVATE
    steer-terminal
    # QQuickItem/QQuickWindow/QQuickRenderControl（渲染验证路径直连）
    Qt6::Quick
    # TerminalItem::attentionBeep 的 QApplication::beep（§4.7 parity bell 接线）
    Qt6::Widgets
)
set_target_properties(render_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- osc_wiring_test：终端应用层能力接线 headless 回归（§4.7 parity，PR6）----
# QGuiApplication + offscreen（绝不打开窗口；OSC 52 剪贴板断言需要 QClipboard，
# 纯 QCoreApplication 没有平台剪贴板）。覆盖 bell / OSC 52 剪贴板写（含
# selection 目的地 X11 语义映射）/ OSC 52 读 fail-closed / OSC 9|777 通知
# （含控制符卫生）/ OSC 9;4 进度态机。与 Steer/session_test 共用同一份
# TerminalSession/Pty 源码 + vendored 静态库。验证命令：
# cmake --build build && ./build/osc_wiring_test（逐条 PASS/FAIL，退出码非 0
# 即失败）
qt_add_executable(osc_wiring_test
    src/backend/terminal/osc_wiring_test.cpp
)
target_link_libraries(osc_wiring_test PRIVATE
    steer-terminal
)
set_target_properties(osc_wiring_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- 终端测试 ctest 注册（GPU-free 组）：此前这些目标只有头注释里的手工
# 验证命令，ctest 从未跑过它们。注册进根 ctest 后 CI 两条腿的 ctest 步骤
# 直接覆盖。环境与各目标头注释一致：全部 offscreen（断言在 vt/session/
# 输入映射层，无 GL）；render_test 的像素组需要 GL（offscreen 平台起不了
# GL 上下文），以 STEER_RENDER_TEST_SKIP_PIXELS=1 只跑帧逻辑组——真像素
# 验证归 make terminal-tests（cocoa 真平台 + --dpr 1/--dpr 2 双腿 + 真窗
# sheet 自检）。conformance_test 不注册：由 script/conformance.mjs 驱动
#（make conformance-gate，需要 python3 + 网络，非纯 ctest 形态）。
# 守护条件与目标完全一致（目标本身无平台 if 包裹；非 Apple 的 configure
# 在 third_party/ghostty-vt——steer-terminal 的依赖——就 FATAL_ERROR，走
# 不到这里）。if(TARGET) 兜注册与目标定义的解耦（目标被未来平台守护挪走
# 时注册随之跳过，而不是 generate 期报未知目标）
if(TARGET pty_test)
    add_test(NAME pty_test COMMAND pty_test)
    add_test(NAME ptysize_test COMMAND ptysize_test)
    add_test(NAME session_test COMMAND session_test)
    add_test(NAME env_test COMMAND env_test)
    add_test(NAME experience_test COMMAND experience_test)
    add_test(NAME title_test COMMAND title_test)
    add_test(NAME osc_wiring_test COMMAND osc_wiring_test)
    add_test(NAME input_test COMMAND input_test)
    add_test(NAME item_test COMMAND item_test)
    set_tests_properties(pty_test ptysize_test session_test env_test experience_test
        title_test osc_wiring_test input_test item_test PROPERTIES
        ENVIRONMENT "QT_QPA_PLATFORM=offscreen")
    add_test(NAME render_test COMMAND render_test)
    set_tests_properties(render_test PROPERTIES
        ENVIRONMENT "QT_QPA_PLATFORM=offscreen;STEER_RENDER_TEST_SKIP_PIXELS=1")
    if(TARGET terminal_bench)
        add_test(NAME terminal_bench_gate COMMAND terminal_bench --gate)
        set_tests_properties(terminal_bench_gate PROPERTIES
            ENVIRONMENT "QT_QPA_PLATFORM=offscreen")
    endif()
endif()

# ---- hl_test：Piano 高亮 C++ 类型 headless 回归（P2）----
# 纯控制台 QCoreApplication，绝不打开 GUI。覆盖：tree-sitter 谓词求值
#（#eq?/#match?/#any-of? 不再把 identifier 误涂常量色）、capture→token 映射、
# (hash, lang, theme) 缓存命中、分段与整块一致性、ANSI（SGR 8/256/RGB 色、
# 加粗/斜体/下划线、OSC/CSI 剔除）、HTML 空白实体化。验证：
# ctest -R hl_test 或 ./build/hl_test（逐条 PASS/FAIL，退出码非 0 即失败）
qt_add_executable(hl_test
    Steer/piano/hl/hl_test.cpp
    ${STEER_HL_SOURCES}
)
target_include_directories(hl_test PRIVATE src/backend Steer/piano/hl)
qt_add_resources(hl_test "ts-queries"
    PREFIX "/ts-queries"
    FILES ${TS_QUERY_ALIAS_FILES}
)
target_link_libraries(hl_test PRIVATE
    Qt6::Core
    # AnsiHighlighter 的 QColor（Qt6::Gui 头）+ QML_ELEMENT 注解需要 QtQml 头
    Qt6::Gui
    Qt6::Qml
    # AnsiHighlighter 经 ghostty-vt SGR 解析器（sgr.h）产彩色 span
    ghostty-vt::ghostty-vt
    ${TS_GRAMMAR_LIBS}
)
set_target_properties(hl_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME hl_test COMMAND hl_test)

# ---- ts_shots：高亮对照截图台架（P2 验收，offscreen 不弹窗）----
# TsHighlighter(tree-sitter) 与词法器回退同码对照，深/浅各一张，落
# build/shots/ts/；同时输出 1000 行性能数字。与 hl_test 共用 hl/ 源码与查询
# 资源；不注册进 ctest（产物型台架）。运行：./build/ts_shots --out build/shots/ts
qt_add_executable(ts_shots
    script/ts/ts_shots_main.cpp
    ${STEER_HL_SOURCES}
)
qt_add_resources(ts_shots "ts-queries"
    PREFIX "/ts-queries"
    FILES ${TS_QUERY_ALIAS_FILES}
)
set_source_files_properties(script/ts/TsShotsView.qml PROPERTIES
    QT_QML_SKIP_CACHEGEN TRUE)
target_compile_definitions(ts_shots PRIVATE
    "TS_SHOTS_VIEW=\"${CMAKE_CURRENT_SOURCE_DIR}/script/ts/TsShotsView.qml\""
)
target_include_directories(ts_shots PRIVATE src/backend Steer/piano/hl)
target_link_libraries(ts_shots PRIVATE
    Qt6::Quick
    # QML_ELEMENT 注解需要 QtQml 头
    Qt6::Qml
    # AnsiHighlighter 经 ghostty-vt SGR 解析器产彩色 span
    ghostty-vt::ghostty-vt
    ${TS_GRAMMAR_LIBS}
)
set_target_properties(ts_shots PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- mermaid_service_test：全语法服务 headless 回归（P2 wave2 泳道 Q）----
# QGuiApplication（宿主 QFontMetricsF 度量注入需要字体系统），ctest 环境
# offscreen 不弹窗。覆盖：图类型识别、懒初始化、sequence/class/gantt 渲染、
# tspan/foreignObject 扁平化、按 source hash 缓存命中、失败错误路径。
# 验证：QT_QPA_PLATFORM=offscreen ./build/mermaid_service_test
qt_add_executable(mermaid_service_test
    src/backend/mermaid/mermaid_service_test.cpp
    src/backend/mermaid/MermaidService.cpp
)
qt_add_resources(mermaid_service_test "mermaid-service-test-host"
    PREFIX "/mermaid"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/mermaid"
    FILES
        src/backend/mermaid/host/host.js
        src/backend/mermaid/vendor/mermaid.min.js
        src/backend/mermaid/vendor/happy.sandbox.js
)
target_link_libraries(mermaid_service_test PRIVATE
    Qt6::Core
    # QFontMetricsF 度量与 QGuiApplication 字体系统
    Qt6::Gui
    # QML_ELEMENT/QML_SINGLETON 注解需要 QtQml 头
    Qt6::Qml
    qjs
)
set_target_properties(mermaid_service_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME mermaid_service
    COMMAND mermaid_service_test)
# offscreen：headless 回归不弹窗（AGENTS 约定）
set_tests_properties(mermaid_service PROPERTIES
    ENVIRONMENT "QT_QPA_PLATFORM=offscreen")

# ---- math_doc_test：行内数学机制 B headless 回归（P2 wave2 泳道 Q）----
# QGuiApplication（QFont/文档布局需要），ctest 环境 offscreen 不弹窗。
# 覆盖：字号 0.5px 量化、span→ORC 对象嵌入、选区重建 $tex$/$$tex$$、
# 黑图回退等比缩放、cut 删除。验证：
#   QT_QPA_PLATFORM=offscreen ./build/math_doc_test
qt_add_executable(math_doc_test
    Steer/piano/math/math_doc_test.cpp
    Steer/piano/math/MathDoc.cpp
    Steer/piano/math/MathDoc.h
)
target_include_directories(math_doc_test PRIVATE src/backend)
target_link_libraries(math_doc_test PRIVATE
    Qt6::Core
    Qt6::Gui
    # QQuickTextDocument 薄包装（QML 面）的实现符号在 Quick
    Qt6::Quick
    # 剪贴板（copySelectionDoc 延迟覆盖路径）
    Qt6::Qml
)
set_target_properties(math_doc_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME math_doc
    COMMAND math_doc_test)
set_tests_properties(math_doc PROPERTIES
    ENVIRONMENT "QT_QPA_PLATFORM=offscreen")

# ---- annotate_selection_qmltest：注释交互式拖选 QtQuick.Test 回归（P2 收尾 F）----
# qmltestrunner 事件注入级证据（QML 投递管线，非 OS 级真鼠标，用例内如实
# 披露）：mouseDrag 跨块选区→菜单→引用入 chips 全链、越块吸附中途快照、
# 无拖拽链接点击保留 linkActivated、纯文本点击不起选。模块副本与截图落盘
# 在 script/run-qml-tests.sh 内完成（build/testmod + build/shots/finish/）。
# 需先完成一次主构建（build/Steer/qmldir）。验证：ctest -R annotate_selection_qmltest
# runner 在下方与 Qt6::QuickTest 一起定义（steer_qmltest_runner），脚本直跑它。
if(TARGET Qt6::QuickTest)
    add_test(NAME annotate_selection_qmltest
        COMMAND "${CMAKE_CURRENT_SOURCE_DIR}/script/run-qml-tests.sh"
        WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}")
endif()

# ---- render2_shots：泳道 Q 验收截图台架（offscreen 不弹窗，产物型不进
# ctest）。同款 URI=Steer 的独立 QML 模块副本（bench 页 + math/mermaid
# 子树 + 服务 C++），与主应用互不影响。产物落 build/shots/render2/。
# 运行：QT_QPA_PLATFORM=offscreen ./build/render2_shots（worktree 根执行）
qt_add_executable(render2_shots
    script/render2/render2_shots_main.cpp
)
# bench 页挂模块根下的 render2/（主程序按 qrc:/qt/qml/Steer/render2/ 装载）；
# set_source_files_properties 必须先于 qt_add_qml_module
set_source_files_properties(script/render2/Render2Shots.qml PROPERTIES
    QT_RESOURCE_ALIAS "render2/Render2Shots.qml"
)
qt_add_qml_module(render2_shots
    URI Steer
    VERSION 1.0
    # qmldir 资源名按 target 消歧：否则与主模块同 URI 共享 qmake_Steer.qrc，
    # bench 的 qmldir（无 Main）会覆盖主应用嵌入件致启动失败（main 可用性红线）。
    __QT_INTERNAL_DISAMBIGUATE_QMLDIR_RESOURCE
    # 模块产物目录独占：与主目标 Steer 的 build/Steer 错开，也不能与
    # 同名可执行输出（build/render2_shots）撞车
    OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/render2_shots-qml/Steer"
    QML_FILES
        script/render2/Render2Shots.qml
        Steer/Theme.qml
        # StreamSelectableTextEdit 默认字体走 PianoTokens 单例
        Steer/piano/PianoTokens.qml
        Steer/piano/mermaid/MermaidBlock.qml
        Steer/piano/StreamSelectableTextEdit.qml
        Steer/piano/math/MathCache.qml
        Steer/piano/math/MathRenderItem.qml
        Steer/piano/math/MathBlock.qml
        Steer/piano/math/MathNode.qml
        Steer/piano/math/MathLeaf.qml
        Steer/piano/math/MathRow.qml
        Steer/piano/math/MathScript.qml
        Steer/piano/math/MathFrac.qml
        Steer/piano/math/MathSqrt.qml
        Steer/piano/math/MathRoot.qml
        Steer/piano/math/MathFence.qml
        Steer/piano/math/MathTable.qml
        Steer/piano/math/MathUnderOver.qml
    SOURCES
        src/backend/mermaid/MermaidService.h
        src/backend/mermaid/MermaidService.cpp
        src/backend/mermaid/MermaidParse.h
        src/backend/mermaid/MermaidParse.cpp
        src/backend/mermaid/MermaidLayout.h
        src/backend/mermaid/MermaidLayout.cpp
        Steer/piano/math/MathDoc.h
        Steer/piano/math/MathDoc.cpp
        Steer/piano/math/MathMetrics.h
        Steer/piano/math/MathMetrics.cpp
        Steer/piano/math/MathMl.h
        Steer/piano/math/MathMl.cpp
        Steer/piano/math/QuickTex.h
        Steer/piano/math/QuickTex.cpp
        # StreamSelectableTextEdit 的 SelectionController 静态类型面（QML_ELEMENT 注册；
        # 行内数学探针直接驱动该宿主件）
        src/backend/piano/SelectionController.h
        src/backend/piano/SelectionController.cpp
)
set_source_files_properties(Steer/Theme.qml PROPERTIES QT_QML_SINGLETON_TYPE TRUE)
qt_add_resources(render2_shots "mermaid-host"
    PREFIX "/mermaid"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/mermaid"
    FILES
        src/backend/mermaid/host/host.js
        src/backend/mermaid/vendor/mermaid.min.js
        src/backend/mermaid/vendor/happy.sandbox.js
)
qt_add_resources(render2_shots "math-fonts"
    PREFIX "/qt/qml/Steer/piano/math/fonts"
    BASE "${STEER_MATH_FONT_DIR}"
    FILES ${STEER_MATH_FONT_FILES}
)
# bench 模块的 QML_FILES 保留 Steer/ 源相对路径（/qt/qml/Steer/Steer/...），
# 与主应用模块（/qt/qml/Steer/piano/...）差一层：FontLoader "fonts/…"
# 按自身 qrc 位置解析，同内容再打一份双前缀即可，不动共享源
qt_add_resources(render2_shots "math-fonts-bench"
    PREFIX "/qt/qml/Steer/Steer/piano/math/fonts"
    BASE "${STEER_MATH_FONT_DIR}"
    FILES ${STEER_MATH_FONT_FILES}
)
# KaTeX 字体度量数据（MathMetrics 读取），bench 双前缀布局
qt_add_resources(render2_shots "math-metrics-data-bench"
    PREFIX "/qt/qml/Steer/Steer/piano/math/vendor"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/math/vendor"
    FILES
        ${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/math/vendor/fontMetrics.json
)
target_link_libraries(render2_shots PRIVATE
    Qt6::Quick
    Qt6::Qml
    Qt6::Gui
    qjs
    steer-quicktex
    StreamDown::Quick
)
# qmltyperegistrations 以裸文件名 include C++ 类型头（<MermaidService.h> 等）
target_include_directories(render2_shots PRIVATE
    src/backend
    src/backend/mermaid
    src/backend/piano
    Steer/piano
    Steer/piano/math
)
set_target_properties(render2_shots PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- mathvisual_shots：泳道 G 视觉残差清零验收截图台架（offscreen 不弹窗，
# 产物型不进 ctest）。md 块行内数学真路径（StreamDown→StreamHostMarkdown）+
# mermaid 深色四图 + display Σ 基线探针 + 0.5px 档栅格对照。产物落
# build/shots/mathvisual/。运行：QT_QPA_PLATFORM=offscreen ./build/mathvisual_shots
# （worktree 根执行）
qt_add_executable(mathvisual_shots
    script/mathvisual/mathvisual_shots_main.cpp
)
# bench 页挂模块根下的 mathvisual/（主程序按 qrc:/qt/qml/Steer/mathvisual/ 装载）；
# set_source_files_properties 必须先于 qt_add_qml_module
set_source_files_properties(script/mathvisual/MathVisualShots.qml PROPERTIES
    QT_RESOURCE_ALIAS "mathvisual/MathVisualShots.qml"
)
# mermaid 六图页同布局惯例挂 mermaid/（argv[1]=mermaid 装载）
set_source_files_properties(Steer/piano/mermaid/MermaidShots.qml PROPERTIES
    QT_RESOURCE_ALIAS "mermaid/MermaidShots.qml"
)
# 泳道 B 修复验收页挂 fixb/（argv[1]=fixb 装载）
set_source_files_properties(script/fixb/FixBShots.qml PROPERTIES
    QT_RESOURCE_ALIAS "fixb/FixBShots.qml"
)
qt_add_qml_module(mathvisual_shots
    URI Steer
    VERSION 1.0
    # 同 URI 独立模块副本：qmldir 资源名按 target 消歧（同 render2_shots 注）
    __QT_INTERNAL_DISAMBIGUATE_QMLDIR_RESOURCE
    OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/mathvisual_shots-qml/Steer"
    QML_FILES
        script/mathvisual/MathVisualShots.qml
        Steer/Theme.qml
        Steer/piano/PianoTokens.qml
        Steer/piano/StreamHostMarkdown.qml
        Steer/piano/StreamHostBlock.qml
        Steer/piano/StreamHostText.qml
        Steer/piano/StreamHostCode.qml
        Steer/piano/StreamHostMath.qml
        Steer/piano/StreamHostMermaid.qml
        Steer/piano/StreamHostSvg.qml
        Steer/piano/StreamHostTable.qml
        Steer/piano/StreamSelectableTextEdit.qml
        # StreamDown 真路径依赖面：块分派 + math/mermaid 子树
        Steer/piano/CodeCard.qml
        Steer/piano/math/MathBlock.qml
        Steer/piano/math/MathNode.qml
        Steer/piano/math/MathLeaf.qml
        Steer/piano/math/MathRow.qml
        Steer/piano/math/MathScript.qml
        Steer/piano/math/MathFrac.qml
        Steer/piano/math/MathSqrt.qml
        Steer/piano/math/MathRoot.qml
        Steer/piano/math/MathFence.qml
        Steer/piano/math/MathTable.qml
        Steer/piano/math/MathUnderOver.qml
        Steer/piano/math/MathRenderItem.qml
        Steer/piano/math/MathCache.qml
        Steer/piano/mermaid/MermaidBlock.qml
        # mermaid 六图验收页（孤儿页挂台架目标，argv[1]=mermaid 装载；
        # QT_RESOURCE_ALIAS 对齐模块根 mermaid/ 布局）
        Steer/piano/mermaid/MermaidShots.qml
        # 泳道 B 修复验收页（argv[1]=fixb 装载）
        script/fixb/FixBShots.qml
    SOURCES
        src/backend/mermaid/MermaidService.h
        src/backend/mermaid/MermaidService.cpp
        src/backend/mermaid/MermaidParse.h
        src/backend/mermaid/MermaidParse.cpp
        src/backend/mermaid/MermaidLayout.h
        src/backend/mermaid/MermaidLayout.cpp
        Steer/piano/math/MathDoc.h
        Steer/piano/math/MathDoc.cpp
        Steer/piano/math/MathMetrics.h
        Steer/piano/math/MathMetrics.cpp
        Steer/piano/math/MathMl.h
        Steer/piano/math/MathMl.cpp
        Steer/piano/math/QuickTex.h
        Steer/piano/math/QuickTex.cpp
        Steer/piano/hl/Highlight.h
        Steer/piano/hl/Highlight.cpp
        # StreamSelectableTextEdit 的 SelectionController 静态类型面（QML_ELEMENT 注册；
        # 行内数学探针直接驱动该宿主件）
        src/backend/piano/SelectionController.h
        src/backend/piano/SelectionController.cpp
    # StreamHostText/Block 引用 StreamBlockView：模块级 import StreamDown 与主模块
    # 同口径（IMPORTS TARGET），否则页内 StreamHostMarkdown 解析不到 StreamDown 类型
    IMPORTS
        TARGET streamdown_quick
)
set_source_files_properties(Steer/Theme.qml PROPERTIES QT_QML_SINGLETON_TYPE TRUE)
qt_add_resources(mathvisual_shots "geist-fonts"
    PREFIX "/steer/pi-app"
    BASE "${STEER_PI_APP_DIST}"
    FILES
        "${STEER_PI_APP_DIST}/geist-latin-wght-normal.woff2"
)
qt_add_resources(mathvisual_shots "mermaid-host"
    PREFIX "/mermaid"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/mermaid"
    FILES
        src/backend/mermaid/host/host.js
        src/backend/mermaid/vendor/mermaid.min.js
        src/backend/mermaid/vendor/happy.sandbox.js
)
qt_add_resources(mathvisual_shots "math-fonts"
    PREFIX "/qt/qml/Steer/piano/math/fonts"
    BASE "${STEER_MATH_FONT_DIR}"
    FILES ${STEER_MATH_FONT_FILES}
)
# bench 模块 QML_FILES 保留 Steer/ 源相对路径（/qt/qml/Steer/Steer/...，
# 同 render2_shots 双前缀惯例）
qt_add_resources(mathvisual_shots "math-fonts-bench"
    PREFIX "/qt/qml/Steer/Steer/piano/math/fonts"
    BASE "${STEER_MATH_FONT_DIR}"
    FILES ${STEER_MATH_FONT_FILES}
)
# KaTeX 字体度量数据（MathMetrics 读取），bench 双前缀布局
qt_add_resources(mathvisual_shots "math-metrics-data-bench"
    PREFIX "/qt/qml/Steer/Steer/piano/math/vendor"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/math/vendor"
    FILES
        ${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/math/vendor/fontMetrics.json
)
target_link_libraries(mathvisual_shots PRIVATE
    Qt6::Quick
    Qt6::Qml
    Qt6::Gui
    qjs
    steer-quicktex
    StreamDown::Quick
)
target_include_directories(mathvisual_shots PRIVATE
    src/backend
    src/backend/mermaid
    src/backend/piano
    Steer/piano
    Steer/piano/math
    Steer/piano/hl
)
set_target_properties(mathvisual_shots PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- mathjax_probe：MathJax-on-QuickJS 可行性探针（原型台架，非生产）。
# 在进程内独立 quickjs-ng 运行时里装载 MathJax 3.2.2（tex-svg），验证可求值并能取到 MathJax 全局。
# 运行：QT_QPA_PLATFORM=offscreen ./build/mathjax_probe
qt_add_executable(mathjax_probe
    src/backend/mathjax/mathjax_probe.cpp
)
qt_add_resources(mathjax_probe "mathjax-bundle"
    PREFIX "/mathjax"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/mathjax/vendor"
    FILES
        src/backend/mathjax/vendor/tex-svg.js
)
# 资源名唯一（多个目标都叫 "mermaid-host" 会写到同一个 .qt/rcc/<name>.qrc，后声明者覆盖前者；
# mathjax_probe 曾用同名但没列 mermaid.min.js，导致共享 qrc 丢文件、原型里 Mermaid 缺失）
qt_add_resources(mathjax_probe "mathjax-probe-host"
    PREFIX "/mermaid"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/mermaid"
    FILES
        src/backend/mermaid/host/host.js
        src/backend/mermaid/vendor/happy.sandbox.js
)
target_link_libraries(mathjax_probe PRIVATE
    Qt6::Core
    Qt6::Gui
    qjs
)
set_target_properties(mathjax_probe PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- Linux 桌面集成：hicolor 图标 + .desktop（安装/打包时生效，非目标源）----
if(UNIX AND NOT APPLE)
    install(FILES resources/brand/app-icon.png
        RENAME app.steer.desktop.png
        DESTINATION ${CMAKE_INSTALL_DATADIR}/icons/hicolor/128x128/apps)
    install(FILES resources/brand/app-icon@2x.png
        RENAME app.steer.desktop.png
        DESTINATION ${CMAKE_INSTALL_DATADIR}/icons/hicolor/256x256/apps)
    install(FILES resources/linux/app.steer.desktop
        DESTINATION ${CMAKE_INSTALL_DATADIR}/applications)
endif()

# OFL-1.1 许可文本随字体分发（macOS 走上面的 bundle Resources；Unix 安装
# 落共享文档目录。Windows 便携包打包时同样应随包携带本文件）。
# KaTeX 数学字体同款义务：文本也在 qrc 内（math-fonts 资源段）随包携带。
# JetBrains/Geist 许可带家族前缀名，flat 目录里不与 KaTeX 的 OFL.txt 撞名。
# pi-app 的 fontsource Geist 两份另算（字体文件自带的版权行不同，见
# pi-app/licenses/README.md），文件名以 Fontsource 区分。
if(UNIX)
    install(FILES "${STEER_TERMINAL_FONT_DIR}/JetBrainsMono-OFL.txt"
        DESTINATION ${CMAKE_INSTALL_DATADIR}/doc/steer/licenses)
    install(FILES "${STEER_GEIST_FONT_DIR}/Geist-OFL.txt"
        DESTINATION ${CMAKE_INSTALL_DATADIR}/doc/steer/licenses)
    install(FILES ${STEER_PI_APP_GEIST_LICENSE} ${STEER_PI_APP_GEIST_MONO_LICENSE}
        DESTINATION ${CMAKE_INSTALL_DATADIR}/doc/steer/licenses)
    install(FILES "${STEER_MATH_FONT_DIR}/OFL.txt"
        DESTINATION ${CMAKE_INSTALL_DATADIR}/doc/steer/licenses)
endif()

# ---- 第三方引擎许可文本随二进制分发（三轮评审阻断项 1）----
# QuickMirror（Apache-2.0 LICENSE + NOTICE：含 CodeMirror 6 MIT 移植与
# tree-sitter MIT 出处声明）与 ghostty-vt LICENSE（MIT）照 OFL 现成模式：
# macOS 进 bundle Resources/licenses/（target_sources + MACOSX_PACKAGE_LOCATION；
# cmake --install BUNDLE 与 script/bundle-mac 的 ditto 全量拷贝随之携带，shim
# 尾部 test -f 兜底校验）；Unix 安装落 doc/steer/licenses/（统一加组件前缀，
# 避免与其他组件裸 LICENSE 撞名）。QuickMirror 的 LICENSE/NOTICE 在构建目录
# 生成带前缀副本供 bundle 落盘（源文件保持原名）。
set(STEER_QUICKMIRROR_LICENSE_SRC "${CMAKE_CURRENT_SOURCE_DIR}/libs/quickmirror/LICENSE")
set(STEER_QUICKMIRROR_NOTICE_SRC "${CMAKE_CURRENT_SOURCE_DIR}/libs/quickmirror/NOTICE")
set(STEER_QUICKMIRROR_LICENSE "${CMAKE_CURRENT_BINARY_DIR}/licenses/quickmirror-LICENSE")
set(STEER_QUICKMIRROR_NOTICE "${CMAKE_CURRENT_BINARY_DIR}/licenses/quickmirror-NOTICE")
configure_file("${STEER_QUICKMIRROR_LICENSE_SRC}" "${STEER_QUICKMIRROR_LICENSE}" COPYONLY)
configure_file("${STEER_QUICKMIRROR_NOTICE_SRC}" "${STEER_QUICKMIRROR_NOTICE}" COPYONLY)
set(STEER_GHOSTTY_VT_LICENSE "${CMAKE_CURRENT_SOURCE_DIR}/third_party/ghostty-vt/LICENSE")
if(APPLE)
    set_source_files_properties(${STEER_QUICKMIRROR_LICENSE} ${STEER_QUICKMIRROR_NOTICE}
        ${STEER_GHOSTTY_VT_LICENSE}
        PROPERTIES MACOSX_PACKAGE_LOCATION "Resources/licenses")
    target_sources(Steer PRIVATE ${STEER_QUICKMIRROR_LICENSE} ${STEER_QUICKMIRROR_NOTICE}
        ${STEER_GHOSTTY_VT_LICENSE})
endif()
if(UNIX)
    install(FILES "${STEER_QUICKMIRROR_LICENSE_SRC}"
        RENAME quickmirror-LICENSE
        DESTINATION ${CMAKE_INSTALL_DATADIR}/doc/steer/licenses)
    install(FILES "${STEER_QUICKMIRROR_NOTICE_SRC}"
        RENAME quickmirror-NOTICE
        DESTINATION ${CMAKE_INSTALL_DATADIR}/doc/steer/licenses)
    install(FILES "${STEER_GHOSTTY_VT_LICENSE}"
        RENAME ghostty-vt-LICENSE
        DESTINATION ${CMAKE_INSTALL_DATADIR}/doc/steer/licenses)
endif()

# ---- ime_guards_qmltest：IME 组合态守卫注入级回归（P3 泳道 J）----
# QInputMethodEvent 合成注入（tests/ime/imeinject.h，SteerIme/ImeInject C++
# 单例）：qmltestrunner 无法注自定义类型，故用自定义 Qt Quick Test 入口
# （ime_guards_runner）跑 tests/ime/——断言全在 QML 用例（tst_ImeGuards.qml），
# C++ 只承担注册 + 转发。注入级证据如实口径：合成事件与真机输入法同走
# TextEdit inputMethodEvent 处理路径，但不经平台 IME 会话（无候选窗/提交键路由）。
# 目录纪律（实测口径）：qmltestrunner -input 会递归子目录，故本组用例独立在
# tests/ime/（不入 tests/qml/），stock runner（run-qml-tests.sh）不见它。
# 模块副本依赖 annotate_selection_qmltest 先建（build/testmod 作 -import）。
# ---- steer_qmltest_runner：qmltestrunner 无 C++ 类型注册，迁入 C++ 的 QML
# 单例（Highlight / SuggestSources 等，后续 Phase 2 继续追加）由此 runner 注册后
# 跑 tests/qml；QuickIdea 弹层用例的 controller/hover 测试替身见
# tests/support/quickidea_qml_mocks.h（MarkdownDocument 用真解析器）。
if(TARGET Qt6::QuickTest)
    qt_add_executable(steer_qmltest_runner
        Steer/piano/hl/AnsiHighlighter.cpp
        Steer/piano/hl/AnsiHighlighter.h
        Steer/piano/hl/TsHighlighter.cpp
        Steer/piano/hl/TsHighlighter.h
        tests/support/steer_qmltest_runner_main.cpp
        tests/support/steer_qml_runner_types.h
        # Piano qmltest 注册（独立头，进程链依赖见 piano_link_test；CLI 台架
        # runner 不背这串依赖）
        tests/support/piano_qml_runner_types.h
        # 剪贴板夹具（图文混贴门控回归：QML 无法写 QImage/urls，经此造确定性快照）
        tests/support/clipboard_fixture.h
        tests/support/quickidea_qml_mocks.h
        tests/support/quickidea_qml_mocks.cpp
        src/backend/quickidea/markdown_document.h
        src/backend/quickidea/markdown_document.cpp
        Steer/piano/hl/Highlight.h
        Steer/piano/hl/Highlight.cpp
        Steer/piano/suggest/SuggestSources.h
        Steer/piano/suggest/SuggestSources.cpp
        Steer/piano/ModelPickerLogic.h
        Steer/piano/ModelPickerLogic.cpp
        Steer/piano/QueueReorderLogic.h
        Steer/piano/QueueReorderLogic.cpp
        Steer/piano/ForkGraphLayout.h
        Steer/piano/ForkGraphLayout.cpp
        src/backend/piano/WorkspaceFileIndex.h
        src/backend/piano/WorkspaceFileIndex.cpp
        Steer/piano/annotate/QuoteComposerLogic.h
        Steer/piano/annotate/QuoteComposerLogic.cpp
        # 转录图片引用装载（issues-1222 #3：行快照 imagesJson 的 id → 字节反解，LRU 有界）
        src/backend/piano/ImageCache.h
        src/backend/piano/ImageCache.cpp
        # 转录图片 image:// provider + 就地看图器几何/开合位（issues-1222 #3 段三）
        src/backend/piano/TranscriptImageProvider.h
        src/backend/piano/TranscriptImageProvider.cpp
        src/backend/piano/ImageViewerGeometry.h
        src/backend/piano/ImageViewerState.h
        src/backend/piano/ImageViewerState.cpp
        # composer 粘贴图片归一化边界件（issues-1222 #3 段二：离 UI 线程解码/缩放/重编）
        src/backend/piano/ImageAttachment.h
        src/backend/piano/ImageAttachment.cpp
        src/backend/piano/SelectionController.h
        src/backend/piano/SelectionController.cpp
        src/backend/host/ContainerDrain.h
        src/backend/host/ContainerDrain.cpp
        src/backend/host/HostNotifier.h
        src/backend/host/HostNotifier.cpp
        src/backend/host/SheetLifecycle.h
        src/backend/host/SheetLifecycle.cpp
        src/backend/host/SidebarLogic.h
        src/backend/host/SidebarLogic.cpp
        src/backend/host/CanvasGeometry.h
        src/backend/host/CanvasGeometry.cpp
        src/backend/host/LayoutLogic.h
        src/backend/host/LayoutLogic.cpp
        src/backend/host/ShellDeriveLogic.h
        src/backend/host/ShellDeriveLogic.cpp
        src/backend/host/GlyphTable.h
        src/backend/host/GlyphTable.cpp
        Steer/piano/math/MathMetrics.h
        Steer/piano/math/MathMetrics.cpp
        Steer/piano/math/MathMl.h
        Steer/piano/math/MathMl.cpp
        Steer/piano/math/QuickTex.h
        Steer/piano/math/QuickTex.cpp
        Steer/piano/math/MathDoc.h
        Steer/piano/math/MathDoc.cpp
        src/backend/mermaid/MermaidParse.h
        src/backend/mermaid/MermaidParse.cpp
        src/backend/mermaid/MermaidLayout.h
        src/backend/mermaid/MermaidLayout.cpp
        # Piano 数据面（PianoSheet 类型面：PianoConversation/PianoLink/PianoReplay；
        # 进程链与 Steer 主模块同源，依赖集见 piano_link_test）
        src/backend/piano/PianoWire.h
        src/backend/piano/PianoWire.cpp
        src/backend/piano/PianoDiff.h
        src/backend/piano/PianoDiff.cpp
        src/backend/piano/PianoEntryModel.h
        src/backend/piano/PianoEntryModel.cpp
        src/backend/piano/PianoTimeline.h
        src/backend/piano/PianoTimeline.cpp
        src/backend/piano/PianoViewport.h
        src/backend/piano/PianoViewport.cpp
        src/backend/piano/PianoToolCallModel.h
        src/backend/piano/PianoToolCallModel.cpp
        src/backend/piano/PianoInboxModel.h
        src/backend/piano/PianoInboxModel.cpp
        src/backend/piano/PianoConversation.h
        src/backend/piano/PianoConversation.cpp
        src/backend/piano/PianoAskController.h
        src/backend/piano/PianoAskController.cpp
        src/backend/piano/PianoAskResult.h
        src/backend/piano/PianoAskResult.cpp
        src/backend/piano/PianoSidecarTransport.h
        src/backend/piano/PianoSidecarTransport.cpp
        src/backend/piano/PianoCatalogModels.h
        src/backend/piano/PianoCatalogModels.cpp
        src/backend/piano/PianoLink.h
        src/backend/piano/PianoLink.cpp
        src/backend/piano/PianoReplay.h
        src/backend/piano/PianoReplay.cpp
        src/backend/host/SidecarRuntime.cpp
        src/backend/host/SidecarFraming.cpp
        src/backend/host/AppRegistry.cpp
        src/backend/host/EventBus.cpp
        src/backend/host/StateRoot.cpp
        src/backend/plugins/shell/SidecarDeclarations.cpp
        src/backend/plugins/shell/SidecarChannel.cpp
        src/backend/plugins/shell/SidecarProcess.cpp
        src/backend/plugins/shell/SidecarPlugin.cpp
    )
    target_include_directories(steer_qmltest_runner PRIVATE
        src/backend src/backend/piano src/backend/host src/backend/mermaid
        src/backend/quickidea src/backend/plugins/shell
        Steer/piano Steer/piano/math Steer/piano/annotate
        Steer/piano/hl Steer/piano/suggest tests/support)
    target_link_libraries(steer_qmltest_runner PRIVATE
        ghostty-vt::ghostty-vt
        Qt6::QuickTest
        Qt6::Quick
        Qt6::Qml
        Qt6::Gui
        steer-quicktex
        # LoginShellEnv 对象库（SidecarRuntime 依赖，sidecar 测试不拖入 ghostty/Quick）
        steer-login-shell-env
        StreamDown::Quick
        ${TS_GRAMMAR_LIBS}
)
    qt_add_resources(steer_qmltest_runner "ts-queries"
        PREFIX "/ts-queries"
        FILES ${TS_QUERY_ALIAS_FILES}
    )
    set_target_properties(steer_qmltest_runner PROPERTIES
        RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    )
endif()

find_package(Qt6 COMPONENTS QuickTest QUIET)
if(TARGET Qt6::QuickTest)
    qt_add_executable(ime_guards_runner
        tests/ime/ime_guards_runner_main.cpp
        # ImeInject 为 Q_OBJECT 头文件单例：列进目标源 AUTOMOC 才生成 moc
        tests/ime/imeinject.h
        tests/support/steer_qml_runner_types.h
        Steer/piano/hl/Highlight.h
        Steer/piano/hl/Highlight.cpp
        Steer/piano/suggest/SuggestSources.h
        Steer/piano/suggest/SuggestSources.cpp
        Steer/piano/ModelPickerLogic.h
        Steer/piano/ModelPickerLogic.cpp
        Steer/piano/QueueReorderLogic.h
        Steer/piano/QueueReorderLogic.cpp
        Steer/piano/ForkGraphLayout.h
        Steer/piano/ForkGraphLayout.cpp
        src/backend/piano/WorkspaceFileIndex.h
        src/backend/piano/WorkspaceFileIndex.cpp
        src/backend/piano/PianoDiff.h
        src/backend/piano/PianoDiff.cpp
        # QuoteComposer 的 PianoInboxModel 类型面（暂存批注绑定）
        src/backend/piano/PianoInboxModel.h
        src/backend/piano/PianoInboxModel.cpp
        Steer/piano/annotate/QuoteComposerLogic.h
        Steer/piano/annotate/QuoteComposerLogic.cpp
        # 转录图片引用装载（issues-1222 #3：行快照 imagesJson 的 id → 字节反解，LRU 有界）
        src/backend/piano/ImageCache.h
        src/backend/piano/ImageCache.cpp
        # 转录图片 image:// provider + 就地看图器几何/开合位（issues-1222 #3 段三）
        src/backend/piano/TranscriptImageProvider.h
        src/backend/piano/TranscriptImageProvider.cpp
        src/backend/piano/ImageViewerGeometry.h
        src/backend/piano/ImageViewerState.h
        src/backend/piano/ImageViewerState.cpp
        # composer 粘贴图片归一化边界件（issues-1222 #3 段二：离 UI 线程解码/缩放/重编）
        src/backend/piano/ImageAttachment.h
        src/backend/piano/ImageAttachment.cpp
        src/backend/piano/SelectionController.h
        src/backend/piano/SelectionController.cpp
        src/backend/host/ContainerDrain.h
        src/backend/host/ContainerDrain.cpp
        src/backend/host/HostNotifier.h
        src/backend/host/HostNotifier.cpp
        src/backend/host/SheetLifecycle.h
        src/backend/host/SheetLifecycle.cpp
        src/backend/host/SidebarLogic.h
        src/backend/host/SidebarLogic.cpp
        src/backend/host/CanvasGeometry.h
        src/backend/host/CanvasGeometry.cpp
        src/backend/host/LayoutLogic.h
        src/backend/host/LayoutLogic.cpp
        src/backend/host/ShellDeriveLogic.h
        src/backend/host/ShellDeriveLogic.cpp
        src/backend/host/GlyphTable.h
        src/backend/host/GlyphTable.cpp
        Steer/piano/math/MathDoc.h
        Steer/piano/math/MathDoc.cpp
        Steer/piano/math/MathMetrics.h
        Steer/piano/math/MathMetrics.cpp
        Steer/piano/math/MathMl.h
        Steer/piano/math/MathMl.cpp
        Steer/piano/math/QuickTex.h
        Steer/piano/math/QuickTex.cpp
        src/backend/mermaid/MermaidParse.h
        src/backend/mermaid/MermaidParse.cpp
        src/backend/mermaid/MermaidLayout.h
        src/backend/mermaid/MermaidLayout.cpp
    )
    target_link_libraries(ime_guards_runner PRIVATE
        Qt6::QuickTest
        Qt6::Quick
        Qt6::Qml
        Qt6::Gui
        steer-quicktex
        StreamDown::Quick
)
    target_include_directories(ime_guards_runner PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/tests/ime"
        "${CMAKE_CURRENT_SOURCE_DIR}/tests/support"
        "${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano"
        "${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/math"
        "${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/annotate"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/piano"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/host"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/mermaid"
        "${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/hl"
        "${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/suggest"
        "${CMAKE_CURRENT_SOURCE_DIR}/src/backend")
    target_compile_definitions(ime_guards_runner PRIVATE
        IME_TEST_SOURCE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/tests/ime")
    add_test(NAME ime_guards_qmltest
        COMMAND ime_guards_runner
            -input "${CMAKE_CURRENT_SOURCE_DIR}/tests/ime"
            -import "${CMAKE_CURRENT_BINARY_DIR}/testmod"
        WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}")
    set_tests_properties(ime_guards_qmltest PROPERTIES
        DEPENDS annotate_selection_qmltest
        ENVIRONMENT "QT_QPA_PLATFORM=offscreen;QT_QUICK_CONTROLS_STYLE=Basic")
endif()

# ---- quickmirror_editor_test：EditorView QML/编辑族契约 headless 回归 ----
# 纯 QGuiApplication + offscreen（无 QApplication/QtWidgets 依赖）。覆盖
# text/cursor/insertAt/clear/undo/redo/剪贴板族/IME 组合态/QML keyHandler/
# autoClose 与主题开关/lineHeightPx。验证：ctest -R quickmirror_editor_test
qt_add_executable(quickmirror_editor_test
    tests/editor/tst_editor_view.cpp
)
# 真 EditorInput.qml 需要 import Steer（Theme 单例）；测试挂独立 URI=Steer
# QML 模块副本（Theme 用 tests/editor/qml/Theme.qml 夹具，EditorInput 指真实源），
# 经 IMPORTS TARGET 拉起 QuickMirror.Editor 模块。
set_source_files_properties(tests/editor/qml/Theme.qml PROPERTIES QT_QML_SINGLETON_TYPE TRUE)
qt_add_qml_module(quickmirror_editor_test
    URI Steer
    VERSION 1.0
    # 独立模块副本防资源名与主应用 Steer 模块冲突
    __QT_INTERNAL_DISAMBIGUATE_QMLDIR_RESOURCE
    OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/quickmirror_editor_test-qml/Steer"
    QML_FILES
        tests/editor/qml/Theme.qml
        Steer/piano/editor/EditorInput.qml
    IMPORTS
        TARGET quickmirror_editor
)
target_link_libraries(quickmirror_editor_test PRIVATE
    Qt6::Gui
    Qt6::Quick
    QuickMirror::Editor
)
# 视觉行切分断言（inlay-boundary / 软换行）依赖 JetBrains Mono 的精确度量：与
# Steer 同一份内嵌字体（同 qrc 前缀，TerminalFont.cpp 的路径），测试启动时注册。
# 此前只 setFontFamily("JetBrains Mono") 而不带字体，机器上装没装全凭运气——
# 没装就回落系统等宽，精确视觉行计数失准（ubuntu runner / Fedora 都没有）。
qt_add_resources(quickmirror_editor_test "terminal-fonts"
    PREFIX "/steer/fonts/jetbrains-mono"
    BASE "${STEER_TERMINAL_FONT_DIR}"
    FILES ${STEER_TERMINAL_FONT_FILES}
)
set_target_properties(quickmirror_editor_test PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME quickmirror_editor_test COMMAND quickmirror_editor_test)
set_tests_properties(quickmirror_editor_test PROPERTIES
    ENVIRONMENT "QT_QPA_PLATFORM=offscreen"
)

# ---- quickmirror_bench：EditorView 可见行布局/格式/装饰 CPU 基准（headless）----
# 口径同 terminal_bench（docs/quickidea-perf-baseline.md）：--gate 结构门禁
# 进 ctest；计时 report-only（p50/p95 纳秒）出 JSON，不做跨机毫秒阈值。
# 用法：./build/quickmirror_bench [--gate] [--json <path>] [--iterations N]
qt_add_executable(quickmirror_bench
    tests/editor/quickmirror_bench.cpp
)
target_link_libraries(quickmirror_bench PRIVATE
    Qt6::Gui
    Qt6::Quick
    QuickMirror::Editor
)
set_target_properties(quickmirror_bench PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
add_test(NAME quickmirror_bench_gate COMMAND quickmirror_bench --gate)
set_tests_properties(quickmirror_bench_gate PROPERTIES
    ENVIRONMENT "QT_QPA_PLATFORM=offscreen"
)

# ---- quickmirror_render_bench：完整帧渲染 / 输入→帧延迟基准（headless GL）----
# QQuickRenderControl + OpenGL 离屏真实场景图渲染（polish/sync/updatePaintNode/
# render/endFrame/glFinish），report-only 输出 p50/p75/p90/p95/p99/p99.9/max、
# 延迟分布桶、每帧事件数与 8.33/16.67ms 帧预算超支。需真实 GL 平台；macOS 程序内
# 默认 QT_QPA_PLATFORM=cocoa（不弹窗），其它平台沿用默认或手动指定；不进 ctest
# 硬阈值。用法：quickmirror_render_bench [--json path] [--iterations N] [--huge]
qt_add_executable(quickmirror_render_bench
    tests/editor/quickmirror_render_bench.cpp
)
target_link_libraries(quickmirror_render_bench PRIVATE
    Qt6::Gui
    Qt6::Quick
    QuickMirror::Editor
)
set_target_properties(quickmirror_render_bench PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- editor_shots：Composer 输入区 QuickMirror 编辑器验收截图台架（offscreen 不弹
# 窗，产物型不进 ctest）。render2_shots 同款独立 URI=Steer 模块副本（bench 页
# + Theme + EditorInput + QuickMirror.Editor 模块）。产物落 build/shots/editor/。
# 运行：script/editor-shots.sh（worktree 根执行，逐帧写 config 再调本台架）
qt_add_executable(editor_shots
    script/editor/editor_shots_main.cpp
)
# bench 页挂模块根下的 editor/（main 按 qrc:/qt/qml/Steer/editor/EditorShots.qml
# 装载）；set_source_files_properties 必须先于 qt_add_qml_module
set_source_files_properties(script/editor/EditorShots.qml PROPERTIES
    QT_RESOURCE_ALIAS "editor/EditorShots.qml"
)
qt_add_qml_module(editor_shots
    URI Steer
    VERSION 1.0
    # 同 URI 模块副本防资源名撞车（render2_shots 同款）
    __QT_INTERNAL_DISAMBIGUATE_QMLDIR_RESOURCE
    OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/editor_shots-qml/Steer"
    QML_FILES
        script/editor/EditorShots.qml
        Steer/Theme.qml
        Steer/piano/PianoTokens.qml
        Steer/piano/editor/EditorInput.qml
    IMPORTS
        TARGET quickmirror_editor
)
target_link_libraries(editor_shots PRIVATE
    Qt6::Quick
    Qt6::QuickControls2
)
set_target_properties(editor_shots PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

# ---- integrate_shots：Composer × EditorInput 集成验收截图台架（offscreen
# 不弹窗，产物型不进 ctest）。editor_shots 同款独立 URI=Steer 模块副本；页面
# 装真引擎的完整 Composer（工具条 G2 面 + suggest + 外点收起 + IME）。产物落
# build/shots/integrate/。运行：script/integrate-shots.sh
qt_add_executable(integrate_shots
    script/integrate/integrate_shots_main.cpp
)
# bench 页挂模块根下的 integrate/（main 按 qrc:/qt/qml/Steer/integrate/
# IntegrateShots.qml 装载）；set_source_files_properties 必须先于
# qt_add_qml_module
set_source_files_properties(script/integrate/IntegrateShots.qml PROPERTIES
    QT_RESOURCE_ALIAS "integrate/IntegrateShots.qml"
)
qt_add_qml_module(integrate_shots
    URI Steer
    VERSION 1.0
    # 同 URI 模块副本防资源名撞车（editor_shots 同款）
    __QT_INTERNAL_DISAMBIGUATE_QMLDIR_RESOURCE
    OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/integrate_shots-qml/Steer"
    SOURCES
        src/backend/host/GlyphTable.h
        src/backend/host/GlyphTable.cpp
        Steer/piano/suggest/SuggestSources.h
        Steer/piano/suggest/SuggestSources.cpp
        Steer/piano/ModelPickerLogic.h
        Steer/piano/ModelPickerLogic.cpp
        # Piano 会话数据面 + 进程装配层（Composer/ModelPicker/LoginCard 绑 PianoLink 与
        # PianoConversation；台架用 PianoReplay 给 Composer 一个回放会话）
        src/backend/piano/PianoWire.h
        src/backend/piano/PianoWire.cpp
        src/backend/piano/PianoDiff.h
        src/backend/piano/PianoDiff.cpp
        src/backend/piano/PianoEntryModel.h
        src/backend/piano/PianoEntryModel.cpp
        src/backend/piano/PianoTimeline.h
        src/backend/piano/PianoTimeline.cpp
        src/backend/piano/PianoToolCallModel.h
        src/backend/piano/PianoToolCallModel.cpp
        src/backend/piano/PianoInboxModel.h
        src/backend/piano/PianoInboxModel.cpp
        src/backend/piano/PianoCatalogModels.h
        src/backend/piano/PianoCatalogModels.cpp
        src/backend/piano/PianoConversation.h
        src/backend/piano/PianoConversation.cpp
        src/backend/piano/PianoAskController.h
        src/backend/piano/PianoAskController.cpp
        src/backend/piano/PianoAskResult.h
        src/backend/piano/PianoAskResult.cpp
        src/backend/piano/PianoReplay.h
        src/backend/piano/PianoReplay.cpp
        src/backend/piano/PianoSidecarTransport.h
        src/backend/piano/PianoSidecarTransport.cpp
        src/backend/piano/PianoLink.h
        src/backend/piano/PianoLink.cpp
        src/backend/host/SidecarRuntime.cpp
        src/backend/host/SidecarFraming.cpp
        src/backend/host/AppRegistry.cpp
        src/backend/host/EventBus.cpp
        src/backend/host/StateRoot.cpp
        src/backend/plugins/shell/SidecarDeclarations.cpp
        src/backend/plugins/shell/SidecarChannel.cpp
        src/backend/plugins/shell/SidecarProcess.cpp
        src/backend/plugins/shell/SidecarPlugin.cpp
        # Composer 的图片附件链（ImageAttachment 粘贴仲裁/归一化；ImageStrip 经
        # ImageViewerState/ImageCache 出缩略图）
        src/backend/piano/ImageAttachment.h
        src/backend/piano/ImageAttachment.cpp
        src/backend/piano/ImageCache.h
        src/backend/piano/ImageCache.cpp
        src/backend/piano/ImageViewerGeometry.h
        src/backend/piano/ImageViewerState.h
        src/backend/piano/ImageViewerState.cpp
        # Composer 的历史/graph 弹层内容与 @ 文件补全真源（Composer 子件依赖）
        Steer/piano/ForkGraphLayout.h
        Steer/piano/ForkGraphLayout.cpp
        src/backend/piano/WorkspaceFileIndex.h
        src/backend/piano/WorkspaceFileIndex.cpp
    QML_FILES
        script/integrate/IntegrateShots.qml
        Steer/Theme.qml
        Steer/Glyph.qml
        Steer/StyledMenu.qml
        Steer/StyledMenuItem.qml
        Steer/PopoverPlate.qml
        Steer/Popover.qml
        Steer/PopupAnchor.qml
        Steer/ActionButton.qml
        Steer/piano/PianoTokens.qml
        Steer/piano/ModelPicker.qml
        Steer/piano/Composer.qml
        Steer/piano/ImageStrip.qml
        Steer/piano/ImageViewer.qml
        Steer/PixelSpinner.qml
        Steer/piano/UsageBubble.qml
        Steer/piano/LoginCard.qml
        Steer/piano/HistoryPopup.qml
        Steer/piano/ForkGraphView.qml
        Steer/piano/suggest/SuggestTriggers.qml
        Steer/piano/suggest/SuggestWidget.qml
        Steer/piano/editor/EditorInput.qml
    IMPORTS
        TARGET quickmirror_editor
)
qt_add_resources(integrate_shots "glyph-table-data"
    PREFIX "/qt/qml/Steer/Steer"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/Steer"
    FILES ${CMAKE_CURRENT_SOURCE_DIR}/Steer/GlyphTable.json
)
target_include_directories(integrate_shots PRIVATE src/backend/host)
target_link_libraries(integrate_shots PRIVATE
    Qt6::Quick
    Qt6::QuickControls2
    Qt6::Concurrent
    steer-login-shell-env
)
target_include_directories(integrate_shots PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/src/backend"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/piano"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/host"
    "${CMAKE_CURRENT_SOURCE_DIR}/src/backend/plugins/shell"
    "${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano"
    "${CMAKE_CURRENT_SOURCE_DIR}/Steer/piano/suggest")
set_target_properties(integrate_shots PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
qt_add_resources(integrate_shots "geist-fonts"
    PREFIX "/steer/pi-app"
    BASE "${STEER_PI_APP_DIST}"
    FILES
        "${STEER_PI_APP_DIST}/geist-latin-wght-normal.woff2"
)

# ---- qmllint 专属目标（AGENTS.instructions.md §1.4）----
# 既有 .qmllint.ini + script/lint.sh 是唯一入口（含 qmldir/qmltypes 产物与台架
# QML 全量扩面、host 边界与 surface dispatch 守卫）；此处只暴露为构建目标，
# 不复制流程、不覆盖 .qmllint.ini。需先完成一次构建产出 build/Steer/qmldir。
add_custom_target(lint-qml
    COMMAND sh "${CMAKE_CURRENT_SOURCE_DIR}/script/lint.sh"
    WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
    USES_TERMINAL
    COMMENT "qmllint（script/lint.sh：QML 全量 + 台架扩面 + 边界守卫）"
)

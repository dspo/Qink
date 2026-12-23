cmake_minimum_required(VERSION 3.24)

project(thinkingjs_harness VERSION 0.1.0 LANGUAGES C CXX)

# ---- 顶层 / 子项目两种消费形态（library-friendly）----
# 顶层（cmake -S . -B build）：默认完整构建——CLI + 验收测试 + 业务 TS + 工具。
# 子项目（Steer.app 等宿主经 add_subdirectory / FetchContent 消费）：默认只构建
# 可消费的静态库 harness（+ harness_plugin_common，连同其 FetchContent 依赖）；
# CLI/测试/业务/工具全部关闭，不污染宿主的 all 目标与 ctest。
# 宿主可按需 -DHARNESS_BUILD_CLI=ON 等显式打开；库目标始终构建。
option(HARNESS_BUILD_CLI "构建 CLI runner（harness_cli，业务 JS 的宿主入口）"
       ${PROJECT_IS_TOP_LEVEL})
option(HARNESS_BUILD_TESTS "构建验收/回归测试并 enable_testing()"
       ${PROJECT_IS_TOP_LEVEL})
option(HARNESS_BUILD_BUSINESS "构建业务层 TS（business/src/*.ts → business/*.js）"
       ${PROJECT_IS_TOP_LEVEL})
option(HARNESS_BUILD_TOOLS "构建工具（harness_qbc_compile / harness_plugin_host）"
       ${PROJECT_IS_TOP_LEVEL})

# 选项组合的硬约束：测试/交付态都依赖 CLI、业务与工具，尽早失败，
# 避免 configure 中途引用不存在目标而给出含糊错误。
if(HARNESS_BUILD_CLI AND NOT HARNESS_BUILD_BUSINESS)
    message(FATAL_ERROR
        "HARNESS_BUILD_CLI=ON 需要 HARNESS_BUILD_BUSINESS=ON（CLI 运行 business/*.js）")
endif()
if(HARNESS_BUILD_TESTS AND NOT (HARNESS_BUILD_CLI AND HARNESS_BUILD_BUSINESS
                               AND HARNESS_BUILD_TOOLS))
    message(FATAL_ERROR
        "HARNESS_BUILD_TESTS=ON 需要 HARNESS_BUILD_CLI/BUSINESS/TOOLS 全为 ON"
        "（ctest 全链路驱动 CLI、字节码 helper 与插件宿主）")
endif()

include(GNUInstallDirs)

# ---- 工具链对齐 Steer.app（见 architecture.md §16.1；C++23，本工程与宿主同步）----
set(CMAKE_CXX_STANDARD 23)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_C_STANDARD 11)
include("${CMAKE_CURRENT_SOURCE_DIR}/../../cmake/SteerStrictWarnings.cmake")
# 部署目标与默认构建类型只在顶层设置：子项目不得改写宿主工具链缓存
# （Debug 静态库链进 Release 宿主会造成配置漂移）。
if(APPLE AND PROJECT_IS_TOP_LEVEL)
    # Qt6.8 下限；核心 headless，不依赖 Qt
    set(CMAKE_OSX_DEPLOYMENT_TARGET "12.0" CACHE STRING "Minimum macOS version")
endif()
if(PROJECT_IS_TOP_LEVEL AND NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Debug)
endif()

# ---- 编译加固 + Sanitizer（M8-b；modern-cpp skill Tier 2）----
# 只作用于本工程目标（harness_plugin_common / harness / 本工程可执行文件与测试），
# 第三方依赖（quickjs / libuv / simdjson / xxhash）不套，避免污染上游构建。
# 配方：
#   加固（默认 ON）：cmake -S . -B build -DHARNESS_HARDENING=ON
#   ASan+UBSan：    cmake -S . -B build-asan -DHARNESS_SANITIZERS=asan
#   TSan：          cmake -S . -B build-tsan -DHARNESS_SANITIZERS=tsan
#   UBSan：         cmake -S . -B build-ubsan -DHARNESS_SANITIZERS=ubsan
option(HARNESS_HARDENING
       "编译加固：FORTIFY_SOURCE=3 / stack-protector-strong / auto-var-init=zero / hardened libc++" ON)
set(HARNESS_SANITIZERS "OFF" CACHE STRING
    "Sanitizer 构建：OFF | asan（address+undefined）| ubsan | tsan")
set_property(CACHE HARNESS_SANITIZERS PROPERTY STRINGS OFF asan ubsan tsan)

string(TOLOWER "${HARNESS_SANITIZERS}" HARNESS_SANITIZERS_VALUE)
if(HARNESS_SANITIZERS_VALUE STREQUAL "asan")
    set(HARNESS_SANITIZER_FLAGS
        "-fsanitize=address,undefined" "-fno-sanitize-recover=all" "-fno-omit-frame-pointer" "-g")
elseif(HARNESS_SANITIZERS_VALUE STREQUAL "ubsan")
    set(HARNESS_SANITIZER_FLAGS
        "-fsanitize=undefined" "-fno-sanitize-recover=all" "-fno-omit-frame-pointer" "-g")
elseif(HARNESS_SANITIZERS_VALUE STREQUAL "tsan")
    set(HARNESS_SANITIZER_FLAGS "-fsanitize=thread" "-fno-omit-frame-pointer" "-g")
elseif(NOT HARNESS_SANITIZERS_VALUE STREQUAL "off" AND NOT HARNESS_SANITIZERS_VALUE STREQUAL "")
    message(FATAL_ERROR
        "HARNESS_SANITIZERS 只接受 OFF|asan|ubsan|tsan（got: ${HARNESS_SANITIZERS}）")
else()
    set(HARNESS_SANITIZER_FLAGS "")
endif()

set(HARNESS_HARDENING_FLAGS "")
if(HARNESS_HARDENING)
    include(CheckCXXCompilerFlag)
    check_cxx_compiler_flag("-fstack-protector-strong" HARNESS_HAS_STACK_PROTECTOR)
    check_cxx_compiler_flag("-ftrivial-auto-var-init=zero" HARNESS_HAS_AUTO_VAR_INIT)
    if(HARNESS_HAS_STACK_PROTECTOR)
        list(APPEND HARNESS_HARDENING_FLAGS "-fstack-protector-strong")
    endif()
    if(HARNESS_HAS_AUTO_VAR_INIT)
        list(APPEND HARNESS_HARDENING_FLAGS "-ftrivial-auto-var-init=zero")
    endif()
    # _FORTIFY_SOURCE=3（GCC 12+/Clang 16+）：需优化构建才真正生效（-O0 静默降级，
    # Apple libc 头基本 no-op），定义本身无副作用；保留以对齐 OpenSSF 加固基线。
    # ASan 驱动把 _FORTIFY_SOURCE 预置为 0（fortified libc 与插桩冲突，ASan 自身边界
    # 检查已覆盖），此时不再覆盖，避免 -Wmacro-redefined。
    if(HARNESS_SANITIZERS_VALUE STREQUAL "asan")
        message(STATUS "HARNESS_HARDENING: _FORTIFY_SOURCE skipped under ASan (driver predefines 0)")
    else()
        list(APPEND HARNESS_HARDENING_FLAGS "-D_FORTIFY_SOURCE=3")
    endif()
    # hardened libc++（Clang + libc++）：_FAST 档加容器边界检查，实测 ~0.3% 开销。
    if(CMAKE_CXX_COMPILER_ID MATCHES "Clang")
        check_cxx_source_compiles(
            "#include <version>\n#if !defined(_LIBCPP_VERSION)\n#error not libc++\n#endif\nint main() { return 0; }"
            HARNESS_USES_LIBCPP)
        if(HARNESS_USES_LIBCPP)
            list(APPEND HARNESS_HARDENING_FLAGS
                 "-D_LIBCPP_HARDENING_MODE=_LIBCPP_HARDENING_MODE_FAST")
        endif()
    endif()
endif()

# 本工程目标统一套用：加固/插桩编译 flags +（可执行文件）sanitizer 链接 flags。
function(harness_target_build_flags target)
    target_compile_options(${target} PRIVATE
        ${HARNESS_HARDENING_FLAGS} ${HARNESS_SANITIZER_FLAGS})
    steer_enable_strict_warnings(${target})
    get_target_property(_harness_target_type ${target} TYPE)
    if(_harness_target_type STREQUAL "EXECUTABLE" AND HARNESS_SANITIZER_FLAGS)
        target_link_options(${target} PRIVATE ${HARNESS_SANITIZER_FLAGS})
    endif()
endfunction()

# ---- 第三方依赖（四层取料第 2/3 层，Steer.app docs/dependency-management.md）----
# quickjs-ng：保持源码吸收（FetchContent，例外 D1）——vcpkg 端口滞后在
# 0.16.x，「没有合意版本」口径归第 3 层；回迁触发器：vcpkg ≥ 0.18 时迁。
# libuv/simdjson/xxhash/curl：vcpkg 清单模式（根 vcpkg.json 的
# builtin-baseline + overrides），本工程经 find_package(CONFIG) 消费。
# 独立形态契约：top-level 构建同样要求注入 vcpkg 工具链
# （-DCMAKE_TOOLCHAIN_FILE=$VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake），
# 否则下方四个 find_package 无法命中。
include(FetchContent)
set(FETCHCONTENT_QUIET OFF)

# 静态依赖：顶层固定 OFF（与既有交付一致；安装态依赖随本前缀一起装）。
# 子项目尊重宿主的 BUILD_SHARED_LIBS——harness 自身始终 STATIC，链接共享依赖也成立。
if(PROJECT_IS_TOP_LEVEL)
    set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
endif()
set(QJS_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(QJS_BUILD_TESTS OFF CACHE BOOL "" FORCE)
# 吸收态（子项目）关闭 quickjs 的 install（qjs/qjsc/头/Config 不喷进宿主前缀）；
# 顶层保留 ON 以支持独立 install/find_package 消费。
if(NOT PROJECT_IS_TOP_LEVEL)
    set(QJS_ENABLE_INSTALL OFF CACHE BOOL "" FORCE)
endif()

FetchContent_Declare(quickjs
    GIT_REPOSITORY https://github.com/quickjs-ng/quickjs
    GIT_TAG        v0.18.0
    GIT_SHALLOW    TRUE)
FetchContent_MakeAvailable(quickjs)
# qjs 的 PUBLIC include 对消费方按 SYSTEM（第三方头文件不污染严格警告门禁）。
if(TARGET qjs)
    get_target_property(_harness_qjs_inc qjs INTERFACE_INCLUDE_DIRECTORIES)
    if(_harness_qjs_inc)
        set_target_properties(qjs PROPERTIES
            INTERFACE_SYSTEM_INCLUDE_DIRECTORIES "${_harness_qjs_inc}")
    endif()
    unset(_harness_qjs_inc)
endif()

# ---- libuv/simdjson/xxhash：vcpkg 清单包（与 curl 同流程）----
find_package(libuv CONFIG REQUIRED)
find_package(simdjson CONFIG REQUIRED)
find_package(xxHash CONFIG REQUIRED)
# libuv 目标名防御式选择：端口按 triplet 形态导出 uv_a（静态）/uv（动态）
# 两个名字之一（vcpkg_installed usage 实查），用在场者
if(TARGET libuv::uv_a)
    set(HARNESS_LIBUV_TARGET libuv::uv_a)
elseif(TARGET libuv::uv)
    set(HARNESS_LIBUV_TARGET libuv::uv)
else()
    message(FATAL_ERROR
        "vcpkg 的 libuv 包既没导出 libuv::uv_a 也没导出 libuv::uv"
        "（端口导出面可能变更，核对 vcpkg_installed 的 usage 文件）")
endif()

# ---- libcurl：vcpkg 清单包（HTTPS 传输，M1 LLM SDK）----
find_package(CURL REQUIRED)

# ---- libharness：headless 核心静态库（不依赖 Qt，可链入 Steer，§16.2）----
# M7-a：插件 IPC 公共层（最小 JSON 模型 + 长度前缀帧）由可信核心与最小插件宿主共用；
# 宿主只链 qjs + 该公共层，不含任何 harness 原生能力（不可信进程零能力）。
# M7-b：sandbox.cpp 是宿主自缚的 rlimits/平台沙箱；核心只复用其报表类型。
add_library(harness_plugin_common STATIC
    src/harness/plugin/json_wire.cpp
    src/harness/plugin/ipc.cpp
    src/harness/plugin/sandbox.cpp)
target_include_directories(harness_plugin_common PUBLIC
    $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src>)
target_compile_features(harness_plugin_common PUBLIC cxx_std_23)
harness_target_build_flags(harness_plugin_common)

add_library(harness STATIC
    src/harness/boundary/system.cpp
    src/harness/worker.cpp
    src/harness/worker_pool.cpp
    src/harness/capabilities.cpp
    src/harness/engine.cpp
    src/harness/seam.cpp
    src/harness/exec_world_local.cpp
    src/harness/obs/obs.cpp
    src/harness/obs/obs_module.cpp
    src/harness/llm/stream_event.cpp
    src/harness/llm/sse_parser.cpp
    src/harness/llm/anthropic.cpp
    src/harness/llm/openai.cpp
    src/harness/llm/curl_loop.cpp
    src/harness/llm/llm_module.cpp
    src/harness/io/jsonl.cpp
    src/harness/io/jsonl_module.cpp
    src/harness/io/fs_ops.cpp
    src/harness/io/fs_module.cpp
    src/harness/io/granted_module.cpp
    src/harness/io/granted_store.cpp
    src/harness/edit/hashline.cpp
    src/harness/edit/hashline_apply.cpp
    src/harness/edit/snapshot_store.cpp
    src/harness/edit/edit_patch.cpp
    src/harness/edit/edit_module.cpp
    src/harness/process/process.cpp
    src/harness/process/spawn.cpp
    src/harness/process/process_module.cpp
    src/harness/codemode/codemode.cpp
    src/harness/codemode/codemode_module.cpp
    src/harness/net/net_module.cpp
    src/harness/crypto/crypto_module.cpp
    src/harness/json/json_module.cpp
    src/harness/plugin/plugin_manager.cpp
    src/harness/plugin/plugin_module.cpp)
target_include_directories(harness PUBLIC
    $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src>)
# quickjs 是第三方：其头目录对消费方按 SYSTEM，避免其 C 风格转换等噪声进入严格警告门禁。
target_include_directories(harness SYSTEM PUBLIC
    $<BUILD_INTERFACE:${quickjs_SOURCE_DIR}>)
# 安装态 include 由 install(TARGETS ... INCLUDES DESTINATION) 统一给出。
# 链接口径：
#   quickjs 仍是源码吸收（例外 D1），BUILD 树链 FetchContent 目标 qjs，
#   安装态链同前缀 qjsConfig.cmake 的同名目标——qjs 保留 BUILD/INSTALL 双面。
#   libuv/simdjson/xxHash/curl 是 vcpkg imported 目标，构建树与安装态同名
#   同存在（工具链文件保证搜索路径），不再需要 BUILD/INSTALL 生成器表达式
#   隔离；install(EXPORT) 引用 imported 目标是合法出口，消费方由
#   thinkingjsConfig.cmake 的 find_dependency 先行提供。公共头直接 include
#   quickjs.h / uv.h，qjs 与 libuv 目标自带所需头文件接口路径。
target_link_libraries(harness PUBLIC
    $<BUILD_INTERFACE:qjs>
    $<INSTALL_INTERFACE:qjs>
    ${HARNESS_LIBUV_TARGET}
    simdjson::simdjson
    xxHash::xxhash
    CURL::libcurl
    PRIVATE harness_plugin_common)
# engine:granted 凭证库（GrantedStore）的 SQLite 后端（io/granted_store.cpp）：
# vcpkg sqlite3 端口（unofficial-sqlite3::sqlite3，公共域）；STATIC 链传给 Steer。
find_package(unofficial-sqlite3 CONFIG REQUIRED)
target_link_libraries(harness PUBLIC unofficial::sqlite3::sqlite3)
# engine:crypto 的 Linux 后端（OpenSSL EVP，见 crypto/crypto_module.cpp）：macOS 走
# CommonCrypto 不需要。只链 Crypto（libcrypto）；静态库经 target 传递给 Steer。
# 独立安装态消费方（thinkingjsConfig.cmake 的 find_dependency 清单）在 Linux 上
# 需同步补 find_dependency(OpenSSL)——本期安装态消费只发生在 macOS，暂不动它。
if(UNIX AND NOT APPLE)
    find_package(OpenSSL REQUIRED COMPONENTS Crypto)
    target_link_libraries(harness PUBLIC OpenSSL::Crypto)
endif()
# std::expected（jsonl.h 接口）需 C++23；harness 及其消费者统一升级
target_compile_features(harness PUBLIC cxx_std_23)
harness_target_build_flags(harness)

# 统一消费名：add_subdirectory 与 find_package 两种形态都链 thinkingjs::harness。
# 若宿主已从安装态定义了同名导入目标（极少见），保持既有定义不覆盖。
if(NOT TARGET thinkingjs::harness)
    add_library(thinkingjs::harness ALIAS harness)
endif()
if(NOT TARGET thinkingjs::harness_plugin_common)
    add_library(thinkingjs::harness_plugin_common ALIAS harness_plugin_common)
endif()

# ---- CLI runner（后续即 Steer sidecar，§16.2）----
if(HARNESS_BUILD_CLI)
    add_executable(harness_cli cli/main.cpp)
    target_link_libraries(harness_cli PRIVATE harness)
    set_target_properties(harness_cli PROPERTIES OUTPUT_NAME harness)
    harness_target_build_flags(harness_cli)
endif()

# ---- 业务层 TS 构建接线（business/src/*.ts → QuickJS 可运行 ESM business/*.js）----
# 业务 JS 是 harness_cli / e2e 的运行时输入，属构建产物（gitignore）；源在 business/src/*.ts。
# 编译：bun run build（esbuild 逐文件 transform，不 bundle）：engine:* import 原样保留给
# 运行时模块加载器，./xxx.js 相对指示符与既有 business/*.js 布局一一对应（CLI/测试路径不变）。
# 增量用 stamp：依赖集合（TS 源、engine.d.ts、tsconfig、package.json）没变就不重跑。
# OUTPUT 直接声明全部产物文件：fresh clone 无需 configure 期预构建，ninja 首次构建即补齐
# （对齐 Steer.app 的 pi-app build-stamp / find_program(bun) 模式，见其 CMakeLists）。
# 子项目默认整段关闭：宿主既不需要 bun，也不应被业务产物的 all 目标拖慢。
if(HARNESS_BUILD_BUSINESS)
    find_program(HARNESS_BUN_EXECUTABLE bun)
    if(NOT HARNESS_BUN_EXECUTABLE)
        message(FATAL_ERROR
            "找不到 bun（业务层 TS 构建需要）。请先安装 bun（https://bun.sh），"
            "把它放进 PATH 后重新执行 cmake。")
    endif()
    # esbuild 随包安装（node_modules/.bin 由 bun run 解析）；未安装即要求先 bun install
    if(NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/node_modules/esbuild")
        message(FATAL_ERROR
            "业务层构建依赖未安装（找不到 esbuild）。"
            "请先在仓库根执行 bun install，然后重新执行 cmake。")
    endif()

    file(GLOB HARNESS_TS_SOURCES CONFIGURE_DEPENDS
        "${CMAKE_CURRENT_SOURCE_DIR}/business/src/*.ts"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/src/tools/*.ts"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/src/providers/*.ts"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/src/providers/opencode/*.ts")
    list(APPEND HARNESS_TS_SOURCES
        "${CMAKE_CURRENT_SOURCE_DIR}/business/engine.d.ts"
        "${CMAKE_CURRENT_SOURCE_DIR}/tsconfig.json"
        "${CMAKE_CURRENT_SOURCE_DIR}/package.json")

    set(HARNESS_BUSINESS_JS
        "${CMAKE_CURRENT_SOURCE_DIR}/business/agent.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/session.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/session_cli.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/tools.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/schema.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/truncate.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/hooks.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/agent_hooks.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/prompt.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/toolstate.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/scheduler.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/durable.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/control.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/sandbox.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/tools/fs.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/tools/bash.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/tools/codemode.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/tools/image.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/plugin-sdk.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/plugins.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/mcp.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/subagent.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/usage.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/resilience.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/stream-json.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/router.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/effort.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/compaction.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/tokenmeter.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/pruner.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/spill.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/warming.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/images.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/project_context.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/providers/anthropic.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/providers/openai.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/providers/wire.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/providers/inflight.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/providers/opencode/console.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/providers/opencode/auth_store.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/providers/opencode/route_auth.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/providers/opencode/catalog.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/providers/opencode/usage.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/providers/opencode/login.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/providers/opencode/registry.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/tools/spill.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/demo_agent.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/cancel_probe.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/control_probe.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/abort_probe.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/lifecycle_probe.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/prompt_probe.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/warming_probe.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/dispatch.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/dispatch_probe.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/pi-config.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/opencode_probe.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/set_model_probe.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/dispatch_abort_probe.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/interactive_probe.js"
        "${CMAKE_CURRENT_SOURCE_DIR}/business/interactive_edit_probe.js")
    set(HARNESS_BUSINESS_STAMP "${CMAKE_CURRENT_BINARY_DIR}/business-build.stamp")

    add_custom_command(
        OUTPUT "${HARNESS_BUSINESS_STAMP}" ${HARNESS_BUSINESS_JS}
        COMMAND "${HARNESS_BUN_EXECUTABLE}" run build
        COMMAND "${CMAKE_COMMAND}" -E touch "${HARNESS_BUSINESS_STAMP}"
        DEPENDS ${HARNESS_TS_SOURCES}
        WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
        COMMENT "业务层 TS 构建（bun run build：esbuild → business/*.js）"
        VERBATIM
    )
    # custom_command 的 OUTPUT 不能直接作目标依赖，按 CMake 惯例包一层 custom_target
    add_custom_target(business-build
        DEPENDS "${HARNESS_BUSINESS_STAMP}" ${HARNESS_BUSINESS_JS})
    if(HARNESS_BUILD_CLI)
        add_dependencies(harness_cli business-build)
    endif()
endif()

# ---- 交付态字节码：业务 .js → .qbc（QuickJS 字节码 + QBC1 容器头，§7.3 / §8.2）----
# 不用 qjsc -b：其 loader 会把依赖模块的字节码也拼进同一输出文件，无法按模块独立加载；
# 用自备 helper（tools/qbc_compile.cpp）逐模块 JS_WriteObject 原始字节码。
# helper 始终构建（bytecode ctest 需要），是否产出 .qbc 由 HARNESS_DELIVERY 决定。
# 工具目标（qbc helper / 插件宿主）按 HARNESS_BUILD_TOOLS 开关；子项目默认不构建。
if(HARNESS_BUILD_TOOLS)
    add_executable(harness_qbc_compile tools/qbc_compile.cpp)
    target_include_directories(harness_qbc_compile PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/src)
    target_include_directories(harness_qbc_compile SYSTEM PRIVATE
        ${quickjs_SOURCE_DIR})
    target_link_libraries(harness_qbc_compile PRIVATE qjs)
    target_compile_features(harness_qbc_compile PRIVATE cxx_std_23)
    set_target_properties(harness_qbc_compile PROPERTIES OUTPUT_NAME harness-qbc)
    harness_target_build_flags(harness_qbc_compile)

    # ---- M7-a 插件宿主（不可信 JS 子进程）：只链 qjs + IPC 公共层，无 harness 原生能力 ----
    add_executable(harness_plugin_host tools/plugin_host.cpp)
    target_include_directories(harness_plugin_host PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/src)
    target_include_directories(harness_plugin_host SYSTEM PRIVATE
        ${quickjs_SOURCE_DIR})
    target_link_libraries(harness_plugin_host PRIVATE qjs harness_plugin_common)
    target_compile_features(harness_plugin_host PRIVATE cxx_std_23)
    set_target_properties(harness_plugin_host PROPERTIES OUTPUT_NAME harness-plugin-host)
    harness_target_build_flags(harness_plugin_host)
endif()

option(HARNESS_DELIVERY "业务交付态：business/*.js 编译为 .qbc（加载走 JS_ReadObject）" OFF)
if(HARNESS_DELIVERY AND NOT (HARNESS_BUILD_BUSINESS AND HARNESS_BUILD_TOOLS))
    message(FATAL_ERROR
        "HARNESS_DELIVERY=ON 需要 HARNESS_BUILD_BUSINESS=ON 且 HARNESS_BUILD_TOOLS=ON"
        "（.qbc 由业务产物 + qbc helper 生成）")
endif()
if(HARNESS_DELIVERY)
    set(HARNESS_BUSINESS_QBC "")
    foreach(js_file IN LISTS HARNESS_BUSINESS_JS)
        # 内嵌 module_name = 相对仓库根的 .js 路径（与运行期归一结果一致，见 §8.2 约定）；
        # 产物与 .js 同目录，交付态 loader 优先读取同名 .qbc。
        string(REPLACE "${CMAKE_CURRENT_SOURCE_DIR}/" "" js_rel "${js_file}")
        string(REGEX REPLACE "\\.js$" ".qbc" qbc_file "${js_file}")
        add_custom_command(
            OUTPUT "${qbc_file}"
            COMMAND harness_qbc_compile -o "${qbc_file}" -n "${js_rel}" -m "${js_file}"
            DEPENDS "${js_file}" harness_qbc_compile
            # 相对导入（./session.js）按内嵌 module_name 的目录解析：须以仓库根为 cwd，
            # 才能同时产出“运行期可归一命中”的模块名与可读取的依赖源。
            WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
            COMMENT "编译交付态字节码 ${js_rel} → ${qbc_file}"
            VERBATIM)
        list(APPEND HARNESS_BUSINESS_QBC "${qbc_file}")
    endforeach()
    add_custom_target(business-bytecode DEPENDS ${HARNESS_BUSINESS_QBC})
    add_dependencies(business-bytecode business-build)
    # 交付构建默认同时产出 .qbc（等价 `--target business-bytecode`）
    if(HARNESS_BUILD_CLI)
        add_dependencies(harness_cli business-bytecode)
    endif()
endif()

if(HARNESS_BUILD_TESTS)
    # ---- P0 验收测试 ----
    add_executable(harness_tests tests/acceptance.cpp)
    target_link_libraries(harness_tests PRIVATE harness)
    harness_target_build_flags(harness_tests)

    # ---- M1 LLM 解析单测 ----
    add_executable(harness_llm_test tests/llm_test.cpp)
    target_link_libraries(harness_llm_test PRIVATE harness)
    harness_target_build_flags(harness_llm_test)

    # ---- M5-b OpenAI wire 解析单测（Chat Completions + Responses）----
    add_executable(harness_openai_test tests/openai_test.cpp)
    target_link_libraries(harness_openai_test PRIVATE harness)
    harness_target_build_flags(harness_openai_test)

    # ---- 通用 SSE 帧解析器单测（Feed/Flush 字段规则一致、半包/粘包、多行 data）----
    add_executable(harness_sse_parser_test tests/sse_parser_test.cpp)
    target_link_libraries(harness_sse_parser_test PRIVATE harness)
    harness_target_build_flags(harness_sse_parser_test)

    # ---- engine:llm 并发安全验收（多线程并发 SSE 解析；每线程 parser）----
    add_executable(harness_llm_concurrency_test tests/llm_concurrency_test.cpp)
    target_link_libraries(harness_llm_concurrency_test PRIVATE harness)
    harness_target_build_flags(harness_llm_concurrency_test)

    # ---- QuickJS class id per-runtime 注册表验收 ----
    add_executable(harness_runtime_classes_test tests/runtime_classes_test.cpp)
    target_link_libraries(harness_runtime_classes_test PRIVATE harness)
    harness_target_build_flags(harness_runtime_classes_test)

    # ---- M1 JSONL IO 原语单测 ----
    add_executable(harness_jsonl_test tests/jsonl_test.cpp)
    target_link_libraries(harness_jsonl_test PRIVATE harness)
    harness_target_build_flags(harness_jsonl_test)

    # ---- M2-b hashline Edit 机制单测 ----
    add_executable(harness_hashline_test tests/hashline_test.cpp)
    target_link_libraries(harness_hashline_test PRIVATE harness)
    harness_target_build_flags(harness_hashline_test)

    # ---- M2-c process（shell exec）机制单测 ----
    add_executable(harness_process_test tests/process_test.cpp)
    target_link_libraries(harness_process_test PRIVATE harness)
    harness_target_build_flags(harness_process_test)

    # ---- M15-a spawn（长活子进程）机制单测（C++ 原语 + JS 绑定自测）----
    add_executable(harness_spawn_test tests/spawn_test.cpp)
    target_link_libraries(harness_spawn_test PRIVATE harness)
    harness_target_build_flags(harness_spawn_test)

    # ---- M17 capability seam / ExecutionWorld provider 单测（注册表默认解析 + 绑定路由 + 热替换）----
    add_executable(harness_seam_test tests/seam_test.cpp)
    target_link_libraries(harness_seam_test PRIVATE harness)
    harness_target_build_flags(harness_seam_test)

    # ---- 会话级宿主授予文件（GrantedFile / engine:granted 独立能力面）headless 回归 ----
    add_executable(harness_granted_files_test tests/granted_files_test.cpp)
    target_link_libraries(harness_granted_files_test PRIVATE harness)
    harness_target_build_flags(harness_granted_files_test)

    # ---- M6-a 交付态字节码单测（构建期 helper 编 .qbc → 引擎加载执行）----
    add_executable(harness_bytecode_test tests/bytecode_test.cpp)
    target_link_libraries(harness_bytecode_test PRIVATE harness)
    harness_target_build_flags(harness_bytecode_test)

    # ---- M6-b Worker 线程池 / SessionID 亲和 / 跨线程 MPSC 单测 ----
    add_executable(harness_worker_pool_test tests/worker_pool_test.cpp)
    target_link_libraries(harness_worker_pool_test PRIVATE harness)
    harness_target_build_flags(harness_worker_pool_test)

    # ---- P0a 交互式会话 / EventSink 单测（sink 线程安全/契约、PostCommand FIFO、
    # RequestAbort 透传、teardown 竞态）----
    add_executable(harness_interactive_test tests/interactive_test.cpp)
    target_link_libraries(harness_interactive_test PRIVATE harness)
    harness_target_build_flags(harness_interactive_test)

    # ---- M6-c 双缓冲热更新 + Worker 回收单测 ----
    add_executable(harness_hotreload_test tests/hotreload_test.cpp)
    target_link_libraries(harness_hotreload_test PRIVATE harness)
    harness_target_build_flags(harness_hotreload_test)

    # ---- M7-a 第三方插件隔离单测（子进程 + 能力 RPC + manifest + 崩溃遏制）----
    add_executable(harness_plugin_test tests/plugin_test.cpp)
    target_link_libraries(harness_plugin_test PRIVATE harness)
    harness_target_build_flags(harness_plugin_test)
    # ctest 的 plugin 家族（plugin / plugin_sdk）运行期需要宿主二进制、字节码 helper 与 CLI：
    # 部分构建（只指定 harness_plugin_test）也把它们带出来，保证 ctest -R plugin 可直接跑。
    add_dependencies(harness_plugin_test harness_plugin_host harness_qbc_compile harness_cli)

    enable_testing()
    add_test(NAME acceptance COMMAND harness_tests)
    add_test(NAME llm_parse COMMAND harness_llm_test)
    add_test(NAME openai_wire COMMAND harness_openai_test)
    add_test(NAME sse_parser COMMAND harness_sse_parser_test)
    add_test(NAME llm_concurrency COMMAND harness_llm_concurrency_test)
    add_test(NAME runtime_classes COMMAND harness_runtime_classes_test)
    add_test(NAME jsonl COMMAND harness_jsonl_test)
    add_test(NAME hashline COMMAND harness_hashline_test)
    add_test(NAME process COMMAND harness_process_test)
    add_test(NAME spawn COMMAND harness_spawn_test)
    add_test(NAME spawn_js
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/spawn_selftest.js)
    add_test(NAME seam COMMAND harness_seam_test)
    add_test(NAME granted_files COMMAND harness_granted_files_test)
    add_test(NAME bytecode
             COMMAND harness_bytecode_test $<TARGET_FILE:harness_qbc_compile>)
    add_test(NAME worker_pool COMMAND harness_worker_pool_test)
    add_test(NAME hotreload COMMAND harness_hotreload_test)
    # P0a 交互式会话：sink 多线程并发 + PostCommand/RequestAbort 通道（含等待，给足超时）。
    add_test(NAME interactive COMMAND harness_interactive_test)
    set_tests_properties(interactive PROPERTIES TIMEOUT 120)
    # P0a control dispatcher 自测（命令路由 → 既有双队列/RunScope 复用；harness run 直驱）。
    # 凭证库授予同 opencode_selftest（login_api_key 落库面；一次性库，hermetic——
    # 跨平台：env 注入用 cmake -E env，清库用 FIXTURES_SETUP 夹具测试）。
    set(_thinking_dispatch_db "$<TARGET_FILE_DIR:harness_cli>/opencode-dispatch-selftest.db")
    add_test(NAME dispatcher_db_clean COMMAND ${CMAKE_COMMAND} -E rm -f "${_thinking_dispatch_db}")
    set_tests_properties(dispatcher_db_clean PROPERTIES FIXTURES_SETUP thinking_dispatch_db)
    add_test(NAME dispatcher
             COMMAND ${CMAKE_COMMAND} -E env
                     "HARNESS_GRANTED_STORE=opencode=${_thinking_dispatch_db}"
                     $<TARGET_FILE:harness_cli>
                     run ${CMAKE_CURRENT_SOURCE_DIR}/tests/dispatch_selftest.js)
    set_tests_properties(dispatcher PROPERTIES FIXTURES_REQUIRED thinking_dispatch_db)
    # issues-1222 #3 段一：images 通道（纯图可发 / invalid_images / 队列透传 / 无图路径
    # 逐字节不变）纯函数 + dispatcher 自测；独立于 dispatch_selftest（后者 §7 的
    # queryPiModels await 在无 zu 二进制环境不收敛，summary 行不达）。
    add_test(NAME images_dispatch
             COMMAND $<TARGET_FILE:harness_cli>
                     run ${CMAKE_CURRENT_SOURCE_DIR}/tests/images_dispatch_selftest.js)
    set_tests_properties(images_dispatch PROPERTIES TIMEOUT 60)
    # P3 泳道 K：pi-config 模型来源自测（hand-roll，语义 informed by Pi SDK；
    # 差分一致性另见 tests/pi_config_diff_test.mjs，bun 直跑不进 ctest）。
    add_test(NAME pi_config
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/pi_config_selftest.js)
    set_tests_properties(dispatcher PROPERTIES TIMEOUT 60)
    # OpenCode provider 业务层自测（纯业务，不触网；harness run 直驱）。
    # 凭证库授予：一次性 SQLite 路径由 ctest 传给 CLI（HARNESS_GRANTED_STORE）——业务
    # auth_store 经 engine:granted readStore/writeStore 走库面（写自动建库建表）。
    # 一次性库（夹具先 rm）：库内行跨运行残留会破坏「未登录先验」类断言（hermetic）。
    set(_thinking_selftest_db "$<TARGET_FILE_DIR:harness_cli>/opencode-selftest.db")
    add_test(NAME opencode_selftest_db_clean
             COMMAND ${CMAKE_COMMAND} -E rm -f "${_thinking_selftest_db}")
    set_tests_properties(opencode_selftest_db_clean PROPERTIES FIXTURES_SETUP thinking_selftest_db)
    add_test(NAME opencode_selftest
             COMMAND ${CMAKE_COMMAND} -E env
                     "HARNESS_GRANTED_STORE=opencode=${_thinking_selftest_db}"
                     $<TARGET_FILE:harness_cli>
                     run ${CMAKE_CURRENT_SOURCE_DIR}/tests/opencode_selftest.js)
    set_tests_properties(opencode_selftest PROPERTIES FIXTURES_REQUIRED thinking_selftest_db)
    # 热更新测试含 drain/回收等待，给足 CTest 超时（正常 < 15s）。
    set_tests_properties(hotreload PROPERTIES TIMEOUT 180)
    # 插件测试含子进程 spawn/崩溃回收等待（正常 < 20s）。
    add_test(NAME plugin
             COMMAND harness_plugin_test $<TARGET_FILE:harness_plugin_host>
                     $<TARGET_FILE:harness_qbc_compile>
                     ${CMAKE_CURRENT_SOURCE_DIR}/tests/plugins)
    set_tests_properties(plugin PROPERTIES TIMEOUT 180)

    # ---- M7-c 插件 SDK 自测（engine:plugin → loadPluginTools → dispatch；harness run 直驱）----
    add_test(NAME plugin_sdk
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/plugin_sdk_selftest.js
                     --config pluginManifest=${CMAKE_CURRENT_SOURCE_DIR}/tests/plugins/weather/plugin.json)
    set_tests_properties(plugin_sdk PROPERTIES TIMEOUT 120)

    # ---- M15-b MCP 客户端自测（JSON-RPC id 匹配/通知/畸形行/超时/断连/namespace/隔离；
    # 内存假传输，不 spawn、不发网络；harness run 直驱）----
    add_test(NAME mcp
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/mcp_selftest.js)
    set_tests_properties(mcp PROPERTIES TIMEOUT 60)

    # ---- M23 MCP 深度自测（resources list/read + 入站请求分派 + sampling 桥；内存假传输）----
    add_test(NAME mcp_depth
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/mcp_depth_selftest.js)
    set_tests_properties(mcp_depth PROPERTIES TIMEOUT 60)

    # ---- M8-a observability 自测（engine:obs：span 树/metrics/OTLP 导出；harness run 直驱）----
    add_test(NAME obs
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/obs_selftest.js)
    # 落盘路径固定到 build 目录：验证 exportTelemetry() 与会话结束自动导出均追加文档。
    set_tests_properties(obs PROPERTIES
        ENVIRONMENT "HARNESS_OTEL_FILE=${CMAKE_CURRENT_BINARY_DIR}/obs-telemetry.jsonl"
        TIMEOUT 60)

    # ---- M11 LLM 韧性纯函数自测（错误分类/退避/溢出探测；harness run 直驱）----
    add_test(NAME resilience
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/resilience_selftest.js)

    # ---- M15-c provider 路由/降级纯函数自测（虚拟模型/降级顺序/路由态 round-trip；harness run 直驱）----
    add_test(NAME router
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/router_selftest.js)
    set_tests_properties(router PROPERTIES TIMEOUT 60)

    # ---- M12 上下文管理纯函数自测（token 估算/阈值/切点/摘要序列化；harness run 直驱）----
    add_test(NAME compaction
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/compaction_selftest.js)

    # ---- M18 tokenMeter/toolResultPruner seam 自测（usage 权威/估算兜底/容量门/幂等/seam swap）----
    add_test(NAME meter_pruner
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/meter_pruner_selftest.js)

    # ---- M13-a 取消原语自测（AbortController + process exec 中断；harness run 直驱）----
    # 含 sleep 5 的中途取消（abort 后整组 SIGKILL，正常 < 2s），给足超时。
    add_test(NAME abort
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/abort_selftest.js)
    set_tests_properties(abort PROPERTIES TIMEOUT 60)

    # ---- M13-b 控制流纯函数/信号自测（steering 队列/doom 守卫/run scope/信号贯穿；harness run 直驱）----
    add_test(NAME control
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/control_selftest.js)
    set_tests_properties(control PROPERTIES TIMEOUT 60)

    # ---- runtime reminders <harness> 提醒通道自测（doom warning 语义/预算三线状态机/
    # harness_reminder 落盘回放/每轮上限；harness run 直驱）----
    add_test(NAME reminders
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/reminders_selftest.js)
    set_tests_properties(reminders PROPERTIES TIMEOUT 60)

    # ---- M14-a schema/truncation 纯函数自测（编译型 JSON Schema + 工具输出预算；harness run 直驱）----
    add_test(NAME schema
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/schema_selftest.js)
    add_test(NAME truncate
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/truncate_selftest.js)
    set_tests_properties(schema truncate PROPERTIES TIMEOUT 60)

    # ---- M14-b prompt 装配 / 工具装载 delta 纯函数自测（harness run 直驱）----
    add_test(NAME prompt
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/prompt_selftest.js)
    set_tests_properties(prompt PROPERTIES TIMEOUT 60)

    # ---- M16-a prompt-cache warming 纯函数自测（延迟/可重放/经济学/重放请求体；harness run 直驱）----
    add_test(NAME warming
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/warming_selftest.js)
    set_tests_properties(warming PROPERTIES TIMEOUT 60)

    # ---- M16-b subagent 委派自测（task 工具/工具池/子 loop/abort；内存假流无网络；harness run 直驱）----
    add_test(NAME subagent
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/subagent_selftest.js)
    set_tests_properties(subagent PROPERTIES TIMEOUT 60)

    # ---- M22 子代理变体自测（history-seeded / background / messaging / task_output /
    # task_stop / send_message；内存假流无网络；harness run 直驱）----
    add_test(NAME subagent_variants
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/subagent_variants_selftest.js)
    set_tests_properties(subagent_variants PROPERTIES TIMEOUT 60)

    # ---- M16-c 图像辅助自测（base64/头部探测/预算校验/readBytes/read-image；harness run 直驱）----
    add_test(NAME image
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/image_selftest.js)
    set_tests_properties(image PROPERTIES TIMEOUT 60)

    # ---- M16-d 持久化任务图自测（JSONL 事件折叠/依赖拓扑/滚动池/睡眠唤醒/durable resume；harness run 直驱）----
    add_test(NAME durable
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/durable_selftest.js)
    set_tests_properties(durable PROPERTIES TIMEOUT 60)

    # ---- M20 流式工具参数 JSON 容错自测（修复/严格解析/拒绝/空输入；harness run 直驱）----
    add_test(NAME stream_json
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/stream_json_selftest.js)
    set_tests_properties(stream_json PROPERTIES TIMEOUT 60)

    # ---- M19 spill/artifact store 自测（小输出不变/大输出落盘+locator/失败保留原文/
    # locator 解析/spill_read 往返/dispatch 集成；harness run 直驱）----
    add_test(NAME spill
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/spill_selftest.js)
    set_tests_properties(spill PROPERTIES TIMEOUT 60)

    # ---- M21 结构化输出自测（tool outputSchema/structuredContent 校验与 wire 隔离、
    # codemode 消费、OpenAI response_format/text.format 映射、Anthropic 诚实忽略；
    # harness run 直驱）----
    add_test(NAME structured
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/structured_selftest.js)
    set_tests_properties(structured PROPERTIES TIMEOUT 60)

    # ---- Anthropic extended thinking 回放纯函数自测（provider 方言开/关/无签名/多块）----
    add_test(NAME thinking
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/thinking_selftest.js)
    set_tests_properties(thinking PROPERTIES TIMEOUT 60)

    # ---- Provider wire 公共接线纯函数自测（resolve/endpoint/headers/body 分派/effort 映射）----
    add_test(NAME provider_wire
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/openai_wire_selftest.js)
    set_tests_properties(provider_wire PROPERTIES TIMEOUT 60)
    # issues-1222 #3：三种 wire 的 image 块映射（Chat image_url / Responses input_image /
    # Anthropic base64 source）+ 无图逐字节不变 + 纯图合法 + 预算门三 wire 同口径。
    add_test(NAME provider_wire_images
             COMMAND harness_cli run ${CMAKE_CURRENT_SOURCE_DIR}/tests/providers_images_selftest.js)
    set_tests_properties(provider_wire_images PROPERTIES TIMEOUT 60)

    # ---- 端到端（内嵌 mock Anthropic SSE，无需真实 key）----
    find_package(Python3 COMPONENTS Interpreter)
    if(Python3_Interpreter_FOUND)
        add_test(NAME e2e COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/e2e_test.py)
        # 用当前 build 目录的 CLI（默认 build/，交付构建为 build-delivery/）。交付构建额外
        # 要求 e2e 跑 .qbc 全链路对比（HARNESS_DELIVERY_E2E=1，强制断言字节码包存在）。
        set(HARNESS_E2E_ENV "HARNESS_BIN=$<TARGET_FILE:harness_cli>")
        if(HARNESS_DELIVERY)
            list(APPEND HARNESS_E2E_ENV "HARNESS_DELIVERY_E2E=1")
        endif()
        set_tests_properties(e2e PROPERTIES ENVIRONMENT "${HARNESS_E2E_ENV}")

        # engine:llm 传输/生命周期回归：cancel 延迟 / timeoutMs / 双 next / header 校验 /
        # 背压慢消费（mock HTTP 端点，无需真实 key）。
        add_test(NAME llm_transport
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/llm_transport_test.py)
        set_tests_properties(llm_transport PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # M9-b 前缀缓存回归：稳定布局（system/tools 恒定 + messages append-only）、
        # 断点位置、usage 核算与 obs 指标（mock Anthropic SSE，无需真实 key）。
        add_test(NAME cache_stability
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/cache_stability_test.py)
        set_tests_properties(cache_stability PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # M11 韧性回归：503 重试重发字节一致请求体（缓存前缀稳定）+ max_tokens 截断不执行工具。
        add_test(NAME resilience_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/resilience_test.py)
        set_tests_properties(resilience_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # M20 流式工具参数 JSON 修复端到端：可修复的截断参数 → 按修复值执行；不可修复垃圾 →
        # malformed 失败 tool_result（零副作用）+ 对话 well-formed；合法参数行为不变。
        add_test(NAME stream_json_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/stream_json_test.py)
        set_tests_properties(stream_json_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # M19 spill 端到端：大工具输出 → 持久化/wire tool_result 只含截断预览 + locator
        # （全文在上下文外）；spill_read 取回全文；内联前缀跨 turn 缓存稳定（mock Anthropic SSE）。
        add_test(NAME spill_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/spill_test.py)
        set_tests_properties(spill_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # OpenAI wire 接入 agent 业务端到端：Chat Completions / Responses 工具循环、
        # headers/endpoint、effort 映射、resume 历史回放（mock OpenAI SSE，无需真实 key）。
        add_test(NAME openai_agent_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/openai_agent_test.py)
        set_tests_properties(openai_agent_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # Anthropic extended thinking 回放端到端：thinking+signature 落盘/工具循环回传/resume/
        # 关闭 thinking 剥离（mock Anthropic SSE，无需真实 key）。
        add_test(NAME thinking_replay_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/thinking_replay_test.py)
        set_tests_properties(thinking_replay_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # M15-c provider 路由/降级回归：虚拟模型 → 物理 route、fatal/retryable 降级、
        # model_fallback + router-state 落盘、模型切换 sanctioned 缓存重置、降级有界、
        # overflow 不降级、无路由默认行为不变（mock Anthropic SSE，无需真实 key）。
        add_test(NAME router_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/router_test.py)
        set_tests_properties(router_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 180)

        # M12 上下文管理回归：阈值 compaction 落盘 + 重建上下文 + 摘要请求无 cache_control；
        # 溢出 compact-and-retry 一次收敛（mock Anthropic SSE，无需真实 key）。
        add_test(NAME compaction_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/compaction_test.py)
        set_tests_properties(compaction_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # M13-b 控制流回归：steering/follow-up 尾部追加 + 前缀缓存稳定、去硬轮数上限、
        # Bash 中途 abort、doom-loop 优雅停止（mock Anthropic SSE，无需真实 key）。
        add_test(NAME control_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/control_test.py)
        set_tests_properties(control_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 180)

        # P0a control dispatcher 端到端：宿主命令（engine:host → dispatch.js）steer/
        # follow_up 落 wire 尾部 + 前缀稳定、abort 命令快速取消（mock Anthropic SSE）。
        add_test(NAME dispatch_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/dispatch_test.py)
        set_tests_properties(dispatch_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 180)

        # P0b-2 可重入业务入口端到端：interactive=1（StartEntry 语义）下 idle→turn→
        # 运行态 steer/follow_up→abort→close 全链（mock Anthropic SSE；探针经
        # globalThis.__postCommand 与宿主 PostCommand 同路径注入）。
        add_test(NAME interactive_entry
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/interactive_entry_test.py)
        set_tests_properties(interactive_entry PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 180)

        # OpenCode（Go/Zen）provider 端到端：mock console/device flow + 公开目录 + usage +
        # Anthropic SSE（Bearer/x-opencode-session/user-agent）、auth.json RMW 保它键/未知字段/
        # 0600、缓存落盘、set_model restore、跨进程 resume + oauth refresh + 401 强制刷新。
        add_test(NAME opencode_login_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/opencode_login_test.py)
        set_tests_properties(opencode_login_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 180)

        # P3 泳道 K：set_model e2e（mock SSE，零网络；pi-config fixture → bootstrap →
        # 切换下一 run restore 生效 + route 级鉴权随切 + 事件面）。
        add_test(NAME set_model_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/set_model_test.py)
        set_tests_properties(set_model_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 180)

        # M14-b 上下文卫生回归：system 前缀字节稳定 + 运行时内容尾部注入 + append-only
        # 工具 delta（初始 tools 数组固定）+ system-prompt/assemble / request-error /
        # llm-stream hooks（mock Anthropic SSE，无需真实 key）。
        add_test(NAME prompt_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/prompt_test.py)
        set_tests_properties(prompt_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # M15-b MCP 端到端：stdio 独立 Python MCP server + HTTP（JSON/SSE）发现与调用、
        # 坏 server 隔离、超时 typed error、无 MCP 配置行为不变（mock Anthropic SSE）。
        add_test(NAME mcp_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/mcp_test.py)
        set_tests_properties(mcp_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 180)

        # M23 MCP 深度端到端：stdio server 暴露 resources + 发起 sampling/createMessage；
        # 资源工具读取（list/read）、sampling 桥接 engine:llm 并回包（mock Anthropic SSE）。
        add_test(NAME mcp_depth_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/mcp_depth_test.py)
        set_tests_properties(mcp_depth_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 180)

        # M16-a warming 端到端：探针触发一次重放（max_tokens=1 + system/tools/messages
        # 逐字节一致）、cache_warm usage entry/事件；缺省关闭与 budget-thinking 不暖。
        add_test(NAME warming_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/warming_test.py)
        set_tests_properties(warming_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # M16-b subagent 端到端：parent task → child loop → 最终文本回传；嵌套结果不进父
        # 上下文；父/子前缀缓存各自稳定；explore 只读池与非白名单拒绝（mock Anthropic SSE）。
        add_test(NAME subagent_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/subagent_test.py)
        set_tests_properties(subagent_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # M22 子代理变体端到端：background task 立即返回 id → 子异步完成 → 完成通知经
        # follow-up 队列再入父 loop；history-seeded（inherit_history）子请求共享父 messages
        # 前缀（mock Anthropic SSE）。
        add_test(NAME subagent_variants_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/subagent_variants_test.py)
        set_tests_properties(subagent_variants_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)

        # M16-c 多模态端到端：read-image → rich tool_result（text + image）→ Anthropic
        # image source；图像块随历史提交后前缀字节稳定；user message 图像块 wire 转换 +
        # resume 重放（mock Anthropic SSE）。
        add_test(NAME image_e2e
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/image_test.py)
        set_tests_properties(image_e2e PROPERTIES
            ENVIRONMENT "HARNESS_BIN=$<TARGET_FILE:harness_cli>"
            TIMEOUT 120)
    endif()

    # ---- 工具链 smoke ----
    add_executable(harness_smoke tests/smoke.cpp)
    target_include_directories(harness_smoke SYSTEM PRIVATE ${quickjs_SOURCE_DIR})
    target_link_libraries(harness_smoke PRIVATE qjs ${HARNESS_LIBUV_TARGET})
    harness_target_build_flags(harness_smoke)
endif()

# ---- 安装 / 导出：find_package(thinkingjs) → thinkingjs::harness ----
# 消费形态：
# 1) 构建树（首选）：宿主 add_subdirectory / FetchContent 本仓，依赖由本仓内联
#    FetchContent 构建，宿主直接 target_link_libraries(... thinkingjs::harness)。
# 2) 安装态（次要）：cmake --install 把 harness + 公共头 + 本包 Config 装进前缀；
#    harness 的传递依赖：quickjs 仍随本仓内联构建（同前缀产出 qjsConfig.cmake），
#    libuv/simdjson/xxHash/curl 为 vcpkg imported 目标（独立前缀），由
#    thinkingjsConfig.cmake 的 find_dependency 按各自包名解析。
#    注意：quickjs 的 install 规则由上游项目在 configure 期定义，cmake --install 需要
#    一次完整构建（含 quickjs 的 qjs/qjsc 等上游工具产物），不能只 build harness 后安装。
# 吸收态（子项目）install 守卫：thinking 自身 install 块整体只在顶层生效；quickjs
#    经开关在子项目关闭 install（见 FetchContent 段）。libuv/simdjson/xxHash/curl
#    是 imported 目标、无 install 规则，不会污染宿主前缀。
if(PROJECT_IS_TOP_LEVEL)
include(CMakePackageConfigHelpers)

install(TARGETS harness harness_plugin_common
        EXPORT thinkingjs-targets
        ARCHIVE DESTINATION ${CMAKE_INSTALL_LIBDIR}
        INCLUDES DESTINATION ${CMAKE_INSTALL_INCLUDEDIR})

# 公共头保持源码布局（include/harness/...），与 target 的 PUBLIC include 约定一致：
# 消费者写 #include "harness/harness.h"。
install(DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}/src/harness
        DESTINATION ${CMAKE_INSTALL_INCLUDEDIR}
        FILES_MATCHING PATTERN "*.h")

configure_package_config_file(
    ${CMAKE_CURRENT_SOURCE_DIR}/cmake/thinkingjsConfig.cmake.in
    ${CMAKE_CURRENT_BINARY_DIR}/thinkingjsConfig.cmake
    INSTALL_DESTINATION ${CMAKE_INSTALL_LIBDIR}/cmake/thinkingjs)
write_basic_package_version_file(
    ${CMAKE_CURRENT_BINARY_DIR}/thinkingjsConfigVersion.cmake
    VERSION ${PROJECT_VERSION}
    COMPATIBILITY SameMajorVersion)

install(FILES
        ${CMAKE_CURRENT_BINARY_DIR}/thinkingjsConfig.cmake
        ${CMAKE_CURRENT_BINARY_DIR}/thinkingjsConfigVersion.cmake
        DESTINATION ${CMAKE_INSTALL_LIBDIR}/cmake/thinkingjs)
install(EXPORT thinkingjs-targets
        NAMESPACE thinkingjs::
        DESTINATION ${CMAKE_INSTALL_LIBDIR}/cmake/thinkingjs)
endif()  # PROJECT_IS_TOP_LEVEL（吸收态不 install，见上方注释）

# ---- libghostty-vt：预编译产物包装成 imported target（clean-room 胶水）----
# 只做包装，不从源码构建（1.0.x 源码构建要 Zig 0.17.x，日常开发不碰 Zig，
# 见 docs/terminal-architecture.md §5.3）。版本/来源/路线（FetchContent，
# 四层取料第 3 层例外 D3，docs/dependency-management.md）/sha256 双锚/许可
# 见本目录 README.md；macOS 的 Headers 与 .a 从根 CMakeLists 解包出的
# xcframework slice 取（${ghostty_vt_SOURCE_DIR}）；Linux 的 .a 为 vendored
# （本目录 linux/lib/，D3 例外——上游不发 Linux 预编译，见 README）。

# xcframework 布局（实测 1.0.2）：zip 内顶层为 ghostty-vt.xcframework/，另含
# macos-arm64_x86_64（x86_64+arm64 universal 单片，lipo 实测）与两个 ios
# slice（不消费）。FetchContent 解包时剥除单层顶层目录（同本仓 tree-sitter
# 段行为，实测）：macos slice 直接落在 ${ghostty_vt_SOURCE_DIR} 下；防御式
# 双路径兼容不剥层的行为（老 CMake 变体）。
if(EXISTS "${ghostty_vt_SOURCE_DIR}/macos-arm64_x86_64/libghostty-vt.a")
    set(GHOSTTY_VT_MACOS_SLICE "${ghostty_vt_SOURCE_DIR}/macos-arm64_x86_64")
elseif(EXISTS "${ghostty_vt_SOURCE_DIR}/ghostty-vt.xcframework/macos-arm64_x86_64/libghostty-vt.a")
    set(GHOSTTY_VT_MACOS_SLICE "${ghostty_vt_SOURCE_DIR}/ghostty-vt.xcframework/macos-arm64_x86_64")
else()
    message(FATAL_ERROR
        "没找到 macos-arm64_x86_64 slice（${ghostty_vt_SOURCE_DIR} 下）。"
        "FetchContent 解包布局与预期不符（升级 xcframework 后 slice 目录名"
        "可能变，按 third_party/ghostty-vt/README.md 升级流程核对）。")
endif()

# GLOBAL：imported target 默认只在创建目录及以下可见，Steer 在父目录链接
add_library(ghostty-vt::ghostty-vt STATIC IMPORTED GLOBAL)

set_target_properties(ghostty-vt::ghostty-vt PROPERTIES
    INTERFACE_INCLUDE_DIRECTORIES "${GHOSTTY_VT_MACOS_SLICE}/Headers"
)

# 平台按 xcframework slice 隔离（macOS）；Windows 仍待 vendoring（届时补
# 分支），Linux 走 vendored linux/lib（见下）；缺树时 FATAL_ERROR 指路而不是
# 含糊的链接错误
if(APPLE)
    set_target_properties(ghostty-vt::ghostty-vt PROPERTIES
        IMPORTED_LOCATION "${GHOSTTY_VT_MACOS_SLICE}/libghostty-vt.a"
    )
elseif(WIN32)
    message(FATAL_ERROR
        "ghostty-vt 的 Windows 安装树尚未 vendoring。请按 README.md 的布局把"
        "上游预编译 ghostty-vt.dll 与导入库放入 third_party/ghostty-vt/"
        "windows/lib/，并在本文件补 WIN32 分支。")
elseif(UNIX)
    # 上游不发 Linux 预编译（发布物只有 Apple xcframework / Windows DLL / wasm
    # 与源码 tarball）：Linux slice 按上游 PACKAGING-LIBGHOSTTY.md 规范从源码
    # tarball 一次性构建后 vendoring（只取静态库，macOS 同构；构建参数与
    # sha256 台账见本目录 README.md）。
    set_target_properties(ghostty-vt::ghostty-vt PROPERTIES
        IMPORTED_LOCATION "${CMAKE_CURRENT_SOURCE_DIR}/linux/lib/libghostty-vt.a"
    )
else()
    message(FATAL_ERROR
        "不支持的平台 ${CMAKE_SYSTEM_NAME}：ghostty-vt vendoring 只覆盖 "
        "macOS / Windows / Linux。")
endif()

# ---- smoke：纯控制台校验 vendoring 完整性（不含 Qt、不开 GUI）----
# headers 版本宏与库运行时版本一致即 vendored 二进制与头文件没错配
add_executable(ghostty_vt_smoke smoke/smoke.cpp)
target_link_libraries(ghostty_vt_smoke PRIVATE ghostty-vt::ghostty-vt)
# 输出目录固定到构建根：子目录目标的默认输出随目录层级落位，
# README 验证命令按 ./build/ghostty_vt_smoke 约定
set_target_properties(ghostty_vt_smoke PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

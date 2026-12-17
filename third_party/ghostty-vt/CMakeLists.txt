# ---- libghostty-vt：预编译产物包装成 imported target（clean-room 胶水）----
# 目标版本：1.4.0（对齐 OpenCode Rune 终端；见 README.md 台账）。
# 三平台统一使用 vendored 安装树（上游该版本无官方预编译工件，D3 例外：
# 一律从 pin commit 的源码 tarball + Zig 0.17.x 构建入库）：
#   macos/{include,lib/libghostty-vt.a}          arm64 原生静态库
#   linux/{include,lib/libghostty-vt.a}          x86_64-linux-gnu 静态库
#   windows/{include,lib/ghostty-vt-static.lib}  x86_64-windows-gnu 静态库
# 日常开发不碰 Zig、不联网。缺树时给出明确配置错误与 README 指路。

if(APPLE)
    # vendored macOS 切片仅 arm64（Intel/universal 见 README.md 追加切片流程）。
    # CMAKE_OSX_ARCHITECTURES 未设置时按实际目标架构 CMAKE_SYSTEM_PROCESSOR
    # 判定，不因变量为空放行 x86_64；多架构/任意非 arm64 一律配置期硬报错。
    set(_steer_ghostty_vt_arch "${CMAKE_OSX_ARCHITECTURES}")
    if(NOT _steer_ghostty_vt_arch)
        set(_steer_ghostty_vt_arch "${CMAKE_SYSTEM_PROCESSOR}")
    endif()
    if(NOT _steer_ghostty_vt_arch STREQUAL "arm64")
        message(FATAL_ERROR
            "libghostty-vt 1.4.0 vendored macOS 切片仅 arm64（见 README.md）。"
            "当前目标架构=${_steer_ghostty_vt_arch}"
            "（CMAKE_OSX_ARCHITECTURES='${CMAKE_OSX_ARCHITECTURES}'，"
            "CMAKE_SYSTEM_PROCESSOR='${CMAKE_SYSTEM_PROCESSOR}'）；"
            "Intel/通用二进制请从同一 pin 的 tarball 构建 x86_64 切片并更新台账。")
    endif()
    set(_steer_ghostty_vt_platform "macos")
    set(_steer_ghostty_vt_lib "${CMAKE_CURRENT_SOURCE_DIR}/macos/lib/libghostty-vt.a")
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    set(_steer_ghostty_vt_platform "linux")
    set(_steer_ghostty_vt_lib "${CMAKE_CURRENT_SOURCE_DIR}/linux/lib/libghostty-vt.a")
    if(CMAKE_SYSTEM_PROCESSOR AND NOT CMAKE_SYSTEM_PROCESSOR MATCHES "^(x86_64|amd64)$")
        message(FATAL_ERROR
            "libghostty-vt 1.4.0 vendored Linux 切片仅 x86_64"
            "（CMAKE_SYSTEM_PROCESSOR=${CMAKE_SYSTEM_PROCESSOR}；见 README.md）。")
    endif()
elseif(WIN32)
    set(_steer_ghostty_vt_platform "windows")
    set(_steer_ghostty_vt_lib "${CMAKE_CURRENT_SOURCE_DIR}/windows/lib/ghostty-vt-static.lib")
else()
    set(_steer_ghostty_vt_platform "")
    set(_steer_ghostty_vt_lib "")
endif()

if(NOT _steer_ghostty_vt_platform
        OR NOT EXISTS "${_steer_ghostty_vt_lib}"
        OR NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/${_steer_ghostty_vt_platform}/include/ghostty/vt/terminal.h")
    message(FATAL_ERROR
        "没有找到 libghostty-vt 1.4.0 安装树（平台=${CMAKE_SYSTEM_NAME}/"
        "${CMAKE_SYSTEM_PROCESSOR}）。期望 third_party/ghostty-vt/{macos,linux,"
        "windows}/{include,lib}/ 已 vendored；来源/SHA256/Zig 构建命令见 "
        "third_party/ghostty-vt/README.md。")
endif()

# GLOBAL：imported target 默认只在创建目录及以下可见，Steer 在父目录链接
add_library(ghostty-vt::ghostty-vt STATIC IMPORTED GLOBAL)

set_target_properties(ghostty-vt::ghostty-vt PROPERTIES
    INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_CURRENT_SOURCE_DIR}/${_steer_ghostty_vt_platform}/include"
    IMPORTED_LOCATION "${_steer_ghostty_vt_lib}"
)

# ---- smoke：纯控制台校验 vendoring 完整性（不含 Qt、不开 GUI）----
add_executable(ghostty_vt_smoke smoke/smoke.cpp)
target_link_libraries(ghostty_vt_smoke PRIVATE ghostty-vt::ghostty-vt)
set_target_properties(ghostty_vt_smoke PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

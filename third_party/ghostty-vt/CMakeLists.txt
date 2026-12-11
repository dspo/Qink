# ---- vendored libghostty-vt：预编译产物包装成 imported target ----
# 只做 clean-room 包装，不从源码构建（1.0.x 源码构建要 Zig 0.17.x，日常开发
# 不碰 Zig，见 docs/terminal-architecture.md §5.3）。版本/来源/sha256/许可
# 与各平台目录约定见本目录 README.md。

# GLOBAL：imported target 默认只在创建目录及以下可见，Steer 在父目录链接
add_library(ghostty-vt::ghostty-vt STATIC IMPORTED GLOBAL)

set_target_properties(ghostty-vt::ghostty-vt PROPERTIES
    INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_CURRENT_SOURCE_DIR}/include"
)

# 平台安装树按目录隔离（macos/ / windows/ / linux/），新平台 vendoring 后
# 在此补分支；缺树时 FATAL_ERROR 指路而不是含糊的链接错误
if(APPLE)
    set_target_properties(ghostty-vt::ghostty-vt PROPERTIES
        IMPORTED_LOCATION "${CMAKE_CURRENT_SOURCE_DIR}/macos/lib/libghostty-vt.a"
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

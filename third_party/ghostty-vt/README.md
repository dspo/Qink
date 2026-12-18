# ghostty-vt（第三方，vendored 1.4.0 安装树）

libghostty-vt：VT 仿真是集成终端（Terminal Sheet）的第二层，选型与构建策略
见 `docs/terminal-architecture.md`（v2 起并入 `docs/terminal-*.md`）§2 / §5.3。
本目录是 clean-room 包装——不含上游源码，自写 CMake 胶水（imported target
+ smoke），不抄上游打包脚本。

**1.4.0 路线（D3 例外扩围）**：上游在 pin commit `83fb95624b0439ee660c2679b43b38c8b63769cd`
没有发布官方预编译工件（macOS xcframework / Windows DLL / Linux 都没有）。
因此三平台统一从上游 `tip.files.ghostty.org` 的 pin 源码 tarball + 固定
Zig 0.17.x 本地构建后把安装树 vendored 入库；日常开发不碰 Zig、不联网。
旧的根 CMakeLists `FetchContent`（vt-1.0.2 xcframework）已移除，仓库内不再
有 1.0.2 工件或 URL。

## 版本与来源（台账单一事实源）

| 项 | 值 |
|---|---|
| 版本 | libghostty-vt **1.4.0**（`build.zig.zon` `.version = "1.4.0"`；对齐 OpenCode Rune 终端） |
| 源码 pin | commit `83fb95624b0439ee660c2679b43b38c8b63769cd`（tarball 根目录名 `libghostty-vt-1.4.0-main+83fb956`） |
| 来源 | `https://tip.files.ghostty.org/83fb95624b0439ee660c2679b43b38c8b63769cd/libghostty-vt-source.tar.gz` |
| 来源 SHA256 | `ed57ae9b95581c88f2614e976c1d3f146c02d443a3c26139200eb9de6e645eb4` |
| 运行时 ABI 版本串 | `0.1.0-dev`（`build.zig` 的 `lib_version` 独立于应用版本；`ghostty_build_info(VERSION_STRING)` 返回；公共头不再有 `GHOSTTY_VT_VERSION` 宏） |
| 工具链 | Zig **0.17.1**（`minimum_zig_version = "0.17.0"`） |
| 许可 | Ghostty MIT（`LICENSE`）；内置依赖 `LICENSES/{simdutf,highway,wuffs,uucode}.txt` 与 terminfo `xterm-ghostty-terminfo.txt` |
| 接入 | 根 `CMakeLists.txt` 不再 FetchContent ghostty_vt；`add_subdirectory(third_party/ghostty-vt)` 定义 imported target `ghostty-vt::ghostty-vt`，`steer-terminal` PUBLIC 链接 |
| 验证 | `cmake --build build --target ghostty_vt_smoke && ./build/ghostty_vt_smoke`（明确断言 `VERSION_STRING == 0.1.0-dev`、major/minor/patch = 0/1/0，退出 0） |

## 构建命令（三平台同源 tarball）

脚本入口（仓库内可执行、可接 CI）：

```sh
script/ghostty-vt-build.sh verify   # 不碰 Zig/网络：校验三平台产物与台账 SHA/头一致
script/ghostty-vt-build.sh build    # 下载 pinned tarball（SHA 校验）+ Zig 0.17.x 重建三平台树并校验
# 离线已有解压源码时：GHOSTTY_VT_SRC_DIR=<解压根> script/ghostty-vt-build.sh build
```

手工等价步骤（解压 tarball 到临时目录，含 `zig-pkg/` 离线依赖，从源码根执行）：

```sh
# macOS（本机原生 arm64 切片）
zig build -Demit-lib-vt=true -Doptimize=ReleaseFast --prefix /tmp/ghostty-macos-out
# Linux x86_64
zig build -Demit-lib-vt=true -Doptimize=ReleaseFast -Dtarget=x86_64-linux-gnu --prefix /tmp/ghostty-linux-out
# Windows x86_64（gnu ABI 静态库）
zig build -Demit-lib-vt=true -Doptimize=ReleaseFast -Dtarget=x86_64-windows-gnu --prefix /tmp/ghostty-win-out
```

随后只把安装树的 `include/ghostty` 与静态库拷入本目录（Linux 不要 `.so`，
Windows 取 `lib/ghostty-vt-static.lib` 静态链接路线，不随包 DLL）；
构建于 2026-12-17，Zig 0.17.1。

## 入库产物与校验和

三平台公共头 `include/ghostty/` 与源码 tarball `include/ghostty` 一致，
互相对 `diff -r` 零差异（`terminal.h` sha256 `73d009eba803ba9296688dff5a862281013e662d01aa84b49ed3329940ba50d7`）。

| 平台树 | 产物 | 架构/ABI | 大小 | SHA256 |
|---|---|---|---|---|
| `macos/` | `include/` + `lib/libghostty-vt.a` | arm64-darwin 静态库（原生切片） | ≈12 MiB | `a28c11c6d2b9db5d87455c51f7f766bf03651ad3adba53cac13b097cc40f8b4c` |
| `linux/` | `include/` + `lib/libghostty-vt.a` | x86_64-linux-gnu 静态库 | ≈21 MiB | `e526aae169d4b6dce1c862be81a7e568776b13c98505c4a97e92cfa497ab6145` |
| `windows/` | `include/` + `lib/ghostty-vt-static.lib` | x86_64-windows-gnu 静态库 | ≈12 MiB | `a87bddccc06c877fe205e5fe4bfab22867e645dcc9f530dbd2a151af0c4972f6` |

**macOS 架构说明**：1.4.0 pin tarball 在 Apple Silicon 上构建得到 arm64 单切片
（旧 1.0.2 xcframework 曾为 universal）。Intel Mac / 通用二进制需用同一 tarball
追加 `-Dtarget=x86_64-macos` 构建并 `lipo` 合并（同时更新上表校验和）；
当前 CMake 在发现非 arm64 的 `CMAKE_OSX_ARCHITECTURES` 时 FATAL_ERROR 指路。

**Windows 说明**：CMake 已接 `WIN32` 分支消费 `windows/lib/ghostty-vt-static.lib`
（静态链接，无 DLL 随包义务）；本表产物在本机 macOS 用 Zig 交叉编出并入库，
真实 Windows 工具链（MSVC/MinGW）构建与 smoke 尚未在本机实测——首次 Windows
构建机验证时先跑 `ghostty_vt_smoke`，若链接/CRT 需调整在此追加台账。

## 本目录保留件

```
third_party/ghostty-vt/
    LICENSE                     Ghostty MIT 全文（随分发义务；安装路径不变）
    LICENSES/simdutf.txt        内置依赖 simdutf（Apache-2.0 OR MIT）
    LICENSES/highway.txt        内置依赖 Highway（Apache-2.0 OR BSD-3-Clause）
    LICENSES/wuffs.txt          内置依赖 Wuffs（MIT OR Apache-2.0）
    LICENSES/uucode.txt         内置依赖 uucode（MIT）
    LICENSES/xterm-ghostty-terminfo.txt  terminfo 源许可
    macos/{include,lib}/        1.4.0 macOS arm64 安装树
    linux/{include,lib}/        1.4.0 Linux x86_64 安装树
    windows/{include,lib}/      1.4.0 Windows x86_64 静态库安装树
    terminfo/                   xterm-ghostty terminfo 源（根 CMakeLists terminfo-src qrc 段消费，路径不变）
    smoke/smoke.cpp             纯控制台校验（headers/库运行时版本明确断言）
    CMakeLists.txt              三平台 imported target + smoke 目标（自写胶水）
    README.md                   本台账
```

## 平台支持状态

| 平台 | 状态 | 说明 |
|---|---|---|
| macOS | ✅ | vendored arm64 静态库，Steer 静态链接；Intel/universal 需按上文追加切片 |
| Linux | ✅ | vendored x86_64 静态库（tarball 源码构建，D3 例外）；不随包 `.so`，无 glibc 版本符号约束 |
| Windows | ⚠️ 产物已入库/待真机验证 | vendored x86_64-windows-gnu `ghostty-vt-static.lib`，CMake WIN32 分支已接；首次 Windows 构建机跑 smoke 确认 |

## 静态链接说明

- macOS：`libghostty-vt.a` 由 Zig 构建、内部 C++ 实现（SIMD 解析），符号表带
  C++ 运行时与 compiler-rt 引用；Steer 与 `ghostty_vt_smoke` 都是 C++ 目标，
  编译器驱动默认链 libc++ + clang runtime，实测零额外链接项（纯 C 消费方需
  显式 `c++`）。
- Linux：`libghostty-vt.a` x86_64 静态库；C++ 消费方由 GCC/Clang 驱动默认
  链接 `libstdc++`/`libc`；不发布共享库。
- Windows：静态链接 `ghostty-vt-static.lib`；具体系统库由 Zig 归档的默认库
  需求与 CMake 默认链接项处理，待 Windows 构建机验证。

## 升级流程

1. 运行 `script/ghostty-vt-build.sh build`（或手工下载 pin tarball 并核对
   SHA256，见上）；脚本会校验 `.minimum_zig_version` 对应的 Zig 0.17.x、
   重建三平台树并比对台账；离线时传 `GHOSTTY_VT_SRC_DIR`；
2. 若版本/commit/产物校验和变化，更新本 README 的版本/commit/sha256/
   运行时版本串/产物校验和与日期，再跑 `script/ghostty-vt-build.sh verify`；
3. 若运行时 ABI 版本串变化，同步 `smoke/smoke.cpp` 的 `kExpectedVersion`
   常量并核对 major/minor/patch；
4. 构建 `ghostty_vt_smoke` 并运行（退出 0，三平台均验证）；
5. **重测 esctest 基线**（见下文）并按 `script/conformance.mjs` 重跑
   `make conformance`，差异逐项 triage；
6. **重探默认词边界**（1.0.x→1.4.0 曾扩展 opencode 表）：`item_test` 组 4e
   对裸库默认 17 件与 Steer 扩展 20 件做逐码点断言，红了就黑盒重探并同步
   `TerminalSession.cpp`/`VtCore.cpp` 基线段与注释。
7. **重新核对 checkpoint extras 全集**：`GhosttyTerminal.cpp` 逐字段打开
   `GhosttyFormatterTerminalExtra`/`GhosttyFormatterScreenExtra` 并带布局
   `static_assert`；若断言失败或头文件新增 formatter extra 字段/选项，必须
   核对 `formatTerminalInternal`/`formatVt` 的 checkpoint 完整性并补
   `terminal_core_test` 回归。

## esctest 基线测量（1.4.0 已执行）

Ghostty 源码 `test/esctest/`（pin commit 同上）+ esctest2；macOS 上把
`main.zig` 的 `std.c.T.IOCSWINSZ` 替换为 `@bitCast(@as(u32, 0x80087467))`
（跑完还原）。Zig 0.17.1 `-Doptimize=ReleaseFast` 实测：391 passed / 42 known
bugs / 134 failed（567）。在 1.0.2 的 114 项内核基线之外新增 20 项
DECBI/DECDC/DECFI/DECIC（1.4.0 内核未实现，`ESC 6`/`ESC 9`、`CSI Ps ' }`/
`CSI Ps ' ~`）；Steer 嵌入式终端实测失败集合与该 134 项逐项一致（ours=0）。
基线文件：`src/backend/terminal/conformance/esctest-baseline.txt`。

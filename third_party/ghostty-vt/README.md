# ghostty-vt（vendored）

libghostty-vt 的预编译 vendoring 安装树：VT 仿真是集成终端（Terminal Sheet）
的第二层，选型与构建策略见 `docs/terminal-architecture.md` §2 / §5.3。本目录
是 clean-room 包装——不含上游源码，只有预编译二进制 + 头文件 + 自写 CMake
接线；smoke 与 CMake 均为本仓库自写，不抄上游打包脚本。

## 版本与来源

| 项 | 值 |
|---|---|
| 版本 | vt-1.0.2（锁 1.0.x；上游承诺 semver + SONAME，minor/patch 升级无需重链） |
| 来源 | `https://release.files.ghostty.org/libghostty-vt/1.0.2/ghostty-vt-1.0.2.xcframework.zip` |
| SHA256 | `15477209ce86ad1c944f217e925c84acf796ecc51aba7a935aaa1a7769890bd6` |
| 接入 | 根 CMakeLists `add_subdirectory(third_party/ghostty-vt)`，imported target `ghostty-vt::ghostty-vt` |
| 验证 | `cmake --build build --target ghostty_vt_smoke && ./build/ghostty_vt_smoke`（构建根输出）退出 0 |

## 目录布局（platform-aware）

```
third_party/ghostty-vt/
    include/ghostty/vt.h        公共头（xcframework 各 slice 的 Headers 一致）
    include/ghostty/vt/*.h
    macos/lib/libghostty-vt.a   universal 静态库（x86_64 + arm64）原样入库
    linux/lib/libghostty-vt.a   x86_64 静态库（上游源码 tarball 本地构建，见下文）
    LICENSE                     ghostty MIT 全文（取自 GitHub vt-1.0.2 tag 根 LICENSE）
    LICENSES/simdutf.txt        内置依赖 simdutf：Apache-2.0 OR MIT 双许可全文
    LICENSES/highway.txt        内置依赖 Highway：Apache-2.0 OR BSD-3-Clause 双许可全文
    smoke/smoke.cpp             纯控制台校验（headers 宏 vs 库运行时版本）
    CMakeLists.txt              imported target + smoke 目标（自写）
```

xcframework 的 `Info.plist`、`module.modulemap` 与 iOS slice 不进仓库：
modulemap 供 Swift module 消费，本项目走 C++ include；iOS 不在支持矩阵。

## 平台 vendoring 状态

| 平台 | 状态 | 说明 |
|---|---|---|
| macOS | ✅ | `macos/lib/libghostty-vt.a` 静态链接进 Steer（上游 macOS 无预编译 dylib） |
| Windows | ⬜ | 上游预编译 `ghostty-vt.dll`（gnu ABI）+ 导入库，MSVC 经导入库链接上游 CI 已验证；届时放 `windows/lib/` 并补 CMake `WIN32` 分支 |
| Linux | ✅ | 上游**不发** Linux 预编译；从上游源码 tarball 按 `PACKAGING-LIBGHOSTTY.md` 规范一次性构建出 `libghostty-vt.a` 静态链接（见下节） |

Windows 平台 configure 时在本目录 CMakeLists.txt 直接 `FATAL_ERROR` 指路，
不留到链接期报含糊错误。

## Linux vendoring（源码 tarball 本地构建）

上游发布物只覆盖 Apple（xcframework）/ Windows（DLL）/ wasm 与源码包，没有
Linux 预编译。Linux slice 由上游为打包者发布的源码 tarball + 依赖 tarball
一次性构建后入库，只取静态库（macOS 同构：零运行期 so 部署、不带 glibc 版本
符号约束，宿主与 flatpak runtime 各自链接各自的 glibc）。构建时点（2026-12-10）：

| 项 | 值 |
|---|---|
| 工具链 | Zig 0.17.1（`build.zig.zon` `minimum_zig_version = 0.17.0`，minor.patch 须 ≥） |
| 构建 | `zig build --prefix /usr --system <deps目录> -Doptimize=ReleaseFast -Dcpu=baseline`（`ZIG_GLOBAL_CACHE_DIR` 为全新空目录，离线 `--system` 依赖，照上游 `PACKAGING-LIBGHOSTTY.md`） |
| 入库产物 | 仅 `linux/lib/libghostty-vt.a`（x86_64； ReleaseFast 与 xcframework 同档） |
| 头文件核验 | 构建树 `include/ghostty` 与本目录 `include/` `diff -r` 零差异 |

来源 SHA256（下载数据不可信，逐一校验后才入库）：

```
libghostty-vt-1.0.2.tar.gz      1dcafa8a3357f3a6bbf4f2696e61de611400c5469518716793dfffd35f008b3e
libghostty-vt-1.0.2-deps.tar.gz c56156dbea82fdf71f13bf0d704cdf4393b6a04208d7f9691e0d7f60c7f9ca4d
linux/lib/libghostty-vt.a       549f4bba2df9c521ac8b1305bfb528dbd0008cd06c9f5d9a43e2f123e21afe97
```

## 静态链接说明（macOS）

`libghostty-vt.a` 由 Zig 构建、内部 C++ 实现（SIMD 解析），符号表带 C++
运行时与 compiler-rt 引用。本项目两个消费方（Steer、ghostty_vt_smoke）都是
C++ 目标，编译器驱动默认链 libc++ + clang runtime，实测零额外链接项。
（若未来出现纯 C 消费方，需显式 `target_link_libraries(... c++)`。）

## 静态链接说明（Linux）

Linux 构建的 `libghostty-vt.a` 符号表零 C++ 运行时引用（`nm -u` 仅 libc /
libm / libgcc builtins，如 `__extenddftf2`），GCC 驱动默认全给，纯 C 消费方
也只需 `target_link_libraries(... m)` 级别的常规项。

## 升级流程

1. 下载新版 xcframework zip（macOS）与源码/依赖 tarball（Linux）到临时目录，
   `shasum -a 256` 与上游发布页比对（下载数据不可信，校验不过就停）；
2. 替换 `include/` 与对应平台目录（macOS 原样入库；Linux 按上文构建节重出
   `.a`），更新本 README 的版本 / SHA256 行；
3. 构建 `ghostty_vt_smoke` 并运行，确认 headers 与 library 版本一致（退出 0）；
4. 1.0.x 内升级零源码改动；major 升级按 PR 评审走。

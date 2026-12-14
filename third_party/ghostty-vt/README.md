# ghostty-vt（第三方，FetchContent 路线）

libghostty-vt：VT 仿真是集成终端（Terminal Sheet）的第二层，选型与构建策略
见 `docs/terminal-architecture.md` §2 / §5.3。本目录是 clean-room 包装——
不含上游源码，自写 CMake 胶水（imported target + smoke），不抄上游打包脚本。

预编译二进制与头文件不再入库（四层取料第 3 层，例外 D3，
docs/dependency-management.md）：根 CMakeLists 按 URL+SHA256 从上游官方
release 拉取 xcframework 解包消费，本目录只留许可随包义务件（LICENSE、
LICENSES/）、qrc 用的 terminfo/、smoke/ 与本台账。Linux 例外——上游
不发 Linux 预编译，其 slice 按下文「Linux vendoring」从源码 tarball
一次构建后入库（D3 同款例外口径）。

## 版本与来源

| 项 | 值 |
|---|---|
| 版本 | vt-1.0.2（锁 1.0.x；上游承诺 semver + SONAME，minor/patch 升级无需重链） |
| 来源 | `https://release.files.ghostty.org/libghostty-vt/1.0.2/ghostty-vt-1.0.2.xcframework.zip` |
| SHA256 | `15477209ce86ad1c944f217e925c84acf796ecc51aba7a935aaa1a7769890bd6` |
| 双锚 | FetchContent `URL_HASH`（根 CMakeLists）与上行同值；手工校验命令：`curl -sL <来源> \| shasum -a 256`（2026-12 本机下载实算与台账一致）。不符即停，对照上游发布页核实，不得猜 |
| 接入 | 根 CMakeLists FetchContent(ghostty_vt) + `add_subdirectory(third_party/ghostty-vt)`，imported target `ghostty-vt::ghostty-vt` |
| 验证 | `cmake --build build --target ghostty_vt_smoke && ./build/ghostty_vt_smoke`（构建根输出）退出 0 |

## 解包布局与消费（xcframework 实测 1.0.2）

zip 内顶层为 `ghostty-vt.xcframework/`，含三个 slice；FetchContent 解包时
剔除单层顶层目录（实测，同本仓 tree-sitter 段），slice 直接落在
`${ghostty_vt_SOURCE_DIR}` 下：

```
${ghostty_vt_SOURCE_DIR}/
    macos-arm64_x86_64/           macos universal 单片（x86_64 + arm64 实测 lipo 确认）
        Headers/ghostty/…         公共头（与 vendored 时代 include/ 树逐字节一致）
        libghostty-vt.a
        Info.plist / module.modulemap
    ios-arm64/                    不消费（iOS 不在支持矩阵）
    ios-arm64-simulator/          不消费
    Info.plist
```

胶水只消费 `macos-arm64_x86_64/` 的 Headers 与 .a（防御式兼容不剥层的解包
行为，见胶水内双路径解析）；modulemap 供 Swift module 消费，本项目走
C++ include，不消费。

## 本目录保留件

```
third_party/ghostty-vt/
    LICENSE                     ghostty MIT 全文（取自 GitHub vt-1.0.2 tag 根 LICENSE；随分发义务，安装规则路径不变）
    linux/lib/libghostty-vt.a   x86_64 静态库（上游源码 tarball 本地构建，D3 例外——
                                上游不发 Linux 预编译，见下文）
    LICENSES/simdutf.txt        内置依赖 simdutf：Apache-2.0 OR MIT 双许可全文
    LICENSES/highway.txt        内置依赖 Highway：Apache-2.0 OR BSD-3-Clause 双许可全文
    terminfo/                   xterm-ghostty terminfo 源（根 CMakeLists terminfo-src qrc 段消费，路径不变）
    smoke/smoke.cpp             纯控制台校验（headers 宏 vs 库运行时版本）——正是头/库一致性断言
    CMakeLists.txt              imported target + smoke 目标（自写，指 xcframework slice）
    README.md                   本台账
```

## 平台支持状态

| 平台 | 状态 | 说明 |
|---|---|---|
| macOS | ✅ | xcframework macos universal 单片静态链接进 Steer（FetchContent 拉上游官方 release；上游 macOS 无预编译 dylib） |
| Windows | ⬜ | 上游预编译 `ghostty-vt.dll`（gnu ABI）+ 导入库；届时接入并在胶水补 `WIN32` 分支 |
| Linux | ✅ | 上游**不发** Linux 预编译；从上游源码 tarball 按 `PACKAGING-LIBGHOSTTY.md` 规范一次性构建出 `libghostty-vt.a` vendored 静态链接（D3 例外，见下节） |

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
| 头文件核验 | 构建树 `include/ghostty` 与 xcframework macos slice 的 `Headers/` `diff -r` 零差异（C 接口平台无关，Linux 消费同源） |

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
2. macOS：根 CMakeLists 的 FetchContent(ghostty_vt) URL/URL_HASH 与本 README
   版本/来源台账同 PR 同步改（双锚）；核对解包后 slice 目录名（升级可能变）
   与 Headers 布局，胶水的 `GHOSTTY_VT_MACOS_SLICE` 探测按实测更新。
   Linux：按下文 Linux vendoring 节从源码 tarball 重出 `.a` 入库，更新该节
   SHA256 台账（上游仅此路线，无预编译可拉）；
3. 构建 `ghostty_vt_smoke` 并运行，确认 headers 与 library 版本一致（退出 0）；
4. **重探默认词边界**（1.0.x 也要做）：上游只承诺 ABI/semver，不承诺内建
   词边界表不变，而 TerminalSession 的取词边界表以「ASCII 基线 == 内建
   默认 17 件」为承重前提（传入集合是替换而非追加，缺 0x0020 即双击整行）。
   跑 `item_test` 组 4e（逐码点对照裸库默认的内容断言）即自动核验；红了
   就黑盒重探默认集合（逐码点喂 "aaCbb" 对 a 取词），同步改
   TerminalSession.cpp 的 kWordBoundaryCodepoints 基线段与注释；
5. 1.0.x 内升级零源码改动；major 升级按 PR 评审走。

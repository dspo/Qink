# 依赖与工具链管理（四层取料）

本文是 Steer.app 原生侧（根 CMake 工程）的依赖政策与台账。
web 侧（bun workspaces）不在此管辖，见根 package.json / bun.lock。

## 政策：四层取料

按依赖性质分四层，每层有自己的钉版与升级纪律：

| 层 | 取料路线 | 覆盖范围 | 钉法 |
|---|---|---|---|
| 1 | Qt 官方开源二进制（aqt / install-qt-action） | Qt 6.12.0（Core/Gui/Quick/Qml/QuickControls2/ShaderTools/WebEngine/WebChannel） | 版本号双锚：`script/setup-qt.sh` 的 `QT_VERSION` 与 `.github/workflows/ci.yml` install-qt-action `version`（互指同源，升级同 PR 同步改） |
| 2 | vcpkg 清单模式（manifest mode） | OpenSSL / cmark-gfm / zlib / zstd | `vcpkg.json`：`builtin-baseline` 钉 registry 快照 commit + `overrides` 钉包版本（cmark-gfm 0.29.0.13；OpenSSL 随 baseline，不 override） |
| 3 | FetchContent 兜底（URL+SHA256 钉上游发布工件） | vcpkg 没有合意版本的包：quickjs-ng、tree-sitter 族 | URL 指上游官方发布工件 + SHA256 双锚纪律（见下）；SOURCE_SUBDIR 指不存在目录 = 只解包不执行（tree-sitter 族先例） |
| 4 | vendor / 资产 | 字体（JetBrains Mono / Geist / KaTeX）、vendor JS（mermaid / happy-dom）、ghostty-vt（D3 例外） | 各目录 README 台账，范围外不动；ghostty-vt 1.4.0 上游无官方预编译工件，三平台源码构建 vendored（见 D3） |

### 平台口径

- Qt：三平台统一官方二进制（macOS 不再用 brew qt；Linux 不用发行版仓库的旧 Qt）。
  Windows 的 Qt 官方二进制是 /MD 运行时，因此 Windows preset 钉
  `VCPKG_TARGET_TRIPLET=x64-windows-static-md`（静态第三方库但 MD 兼容 CRT，
  与 Qt 同运行时混链才成立）。osx / linux 默认 triplet 已是静态，不写死。
- OpenSSL：vcpkg 清单显式依赖（`find_package(OpenSSL)`，Ed25519 验签）；
  Apache-2.0，无许可证红线。cmark-gfm 为 StreamDown 解析内核（BSD-2-Clause）。

### vcpkg checkout 的安放与解析（机器级）

checkout 放**主仓根平级 `<主仓名>.vcpkg`**（与 `<主仓名>.worktrees/` 同款拓扑惯例）：
任意 worktree / tag 临时树解析到同一份、免疫 `git clean -xdf` 与 worktree 回收、
随 clone 挪家。不进仓库（684MB + buildtrees 构建垃圾；多 worktree 下仓库内放置
需要跨树寻址）；不放 `~/.vcpkg`——那是 vcpkg 自己的用户级状态目录（telemetry
config 等），混居有误删与版本演进风险。

解析顺序（setup-vcpkg.sh / script/bundle/pipeline.ts / 根 CMakeLists 三处同一规则）：

1. `$VCPKG_ROOT` 环境变量（CI / 自定义安装；**设了但无效 = 硬报错，不静默回落**，
   否则掩盖「用户以为在用自己那份」的配置错误）；
2. 主仓根平级 `<主仓名>.vcpkg`（setup-vcpkg.sh 的规范安装位，git-common-dir
   锚定主仓根）。

有效性谓词 = `scripts/buildsystems/vcpkg.cmake`（clone 自带）+ `vcpkg` 可执行
（bootstrap 产物，排除裸 clone）；规范位另有 HEAD ≡ builtin-baseline 对齐校验
（漂移即指路重跑 setup-vcpkg.sh，把 install 深处的密码式报错提前成人话）。
用户侧零配置：configure 前无需 export 任何变量。

#### 系统前置：源码构建端口的宿主依赖（Fedora 的 Perl 拆包）

清单里的 OpenSSL 端口从源码构建，其 `Configure` 与 `util/dofile.pl` 依赖一批
**Perl 核心模块**（`IPC::Cmd`、`Text::Template`、`Digest::SHA`、`File::Copy`、
`FindBin`…）。Ubuntu 的 `perl` 包整包自带，CI 腿零感知；Fedora 把核心模块拆成
独立子包、默认只装最小 `perl-interpreter`，表现为 vcpkg install 时
`Perl cannot find IPC::Cmd` / `Can't locate File/Copy.pm`。二进制缓存命中时不会
触发（不重编），clean 掉 `build/vcpkg_installed` 或 baseline 前进后首次重编才
需要。两种修法见 `docs/linux-dev-env.md`「Fedora 的 Perl 拆包」。

同类宿主前置（各发行版名称不同，按 CI 的 apt 包名对照）：
`make`、`pkg-config`、编译器；WebEngine(Chromium) 的运行时：NSS/NSPR、ALSA、
X11 扩展（xcomposite/xdamage/xrandr/xtst/xkbcommon）、GBM。

### 二进制缓存（CI 的慢包提速）

vcpkg 清单 install 的大头是 OpenSSL 的首次源码构建（15–30 分钟）。两腿
都用 **files 后端 + `actions/cache`**：

- job 级 `VCPKG_BINARY_SOURCES: "clear;files,${{ github.workspace }}/vcpkg-binary-cache,read-write"`；
- 一个 `actions/cache@v6` 步骤挂 `vcpkg-binary-cache`，key 含
  `${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('vcpkg.json') }}`——
  baseline 与 overrides 都在该文件，清单不变即命中。

**不要用 `x-gha` 后端**：vcpkg 在其后续版本里已移除该后端（本仓 pin 的
baseline `3a05e73` 直接报 `The 'x-gha' binary caching backend has been
removed`）。需要共享缓存时可换 NuGet feed（vcpkg 文档的下一步建议），但对本
工程两包清单规模，files + `actions/cache` 已足够且不引外部服务。缓存缺失属非致命：
vcpkg 回退源码构建，CI 只是变慢不会变红。

### 构建类型（无 CMAKE_BUILD_TYPE 时的口径）

preset 不设 `CMAKE_BUILD_TYPE`，与改造前 `cmake -B build -G Ninja` 的开发口径
一致（全工程未优化）。相应地 vcpkg 解析 **debug** 变体静态库，与未优化的
自身代码同档；分发走
`script/bundle-mac`，它在 `script/bundle/pipeline.ts` 里显式传
`-DCMAKE_BUILD_TYPE=Release`，届时自动取 release 变体。要调优化档就改一处，
两边（自身代码与 vcpkg 包）同时对齐，不会出现混合配置。

### 升级注意：既有 build/ 必须删除重建

工具链注入是 configure 期的一次性事实，CMake 不支持在既有 cache 上切换
`CMAKE_TOOLCHAIN_FILE`。本改造之前遗留的 `build/`（或 `build-bundle/`）直接
`cmake --build` 会在重跑 configure 时撞上 vcpkg 门禁并得到指路信息，此时
`rm -rf build/` 后按 preset 重配即可。

## 台账（依赖 → 路线 → 钉版）

| 依赖 | 版本 | 路线 | 钉法位置 | 许可 |
|---|---|---|---|---|
| Qt6（Quick/WebEngine/...） | 6.12.0（含 qtwebengine/qtwebchannel/qtshadertools/qtpositioning/qttasktree） | 第 1 层 | setup-qt.sh + ci.yml 双锚 | LGPL v3（动态链接） |
| OpenSSL | 随 baseline | 第 2 层 | vcpkg.json 显式声明（Ed25519 验签） | Apache-2.0 |
| cmark-gfm | 0.29.0.13（随 baseline） | 第 2 层 | vcpkg.json（StreamDown 解析内核，BSD-2-Clause；vcpkg port 已存在） | BSD-2-Clause（GitHub cmark-gfm；分发随附许可证文本） |
| zlib | 随 baseline | 第 2 层 | vcpkg.json（`find_package(ZLIB)`，schema 2 zip raw deflate 解压；Windows/macOS 走 vcpkg `ZLIB::ZLIB`，Linux CI 需 `zlib1g-dev`，flatpak 的 `org.kde.Sdk` 自带 zlib 开发头/库） | zlib License |
| zstd | 1.6.0（随 baseline） | 第 2 层（flatpak 无 vcpkg 时第 3 层兜底，例外 D5） | vcpkg.json + CMake `find_package(zstd CONFIG)`；兜底 FetchContent 1.6.0（`third_party/zstd/README.md` 双锚 SHA256） | BSD-3-Clause（Facebook/Meta zstd） |
| quickjs-ng | v0.18.0 | 第 3 层例外 D1 | 根 CMakeLists FetchContent（mermaid 全语法服务消费） | MIT |
| tree-sitter core | v0.27.2 | 第 3 层例外 D2 | 根 CMakeLists FetchContent | MIT |
| tree-sitter 语法库 ×10 | 见根 CMakeLists 白名单注释 | 第 3 层例外 D2 | 根 CMakeLists FetchContent | MIT（逐仓实证） |
| QuickMirror（本仓自研） | 随主仓（原隔离 spike，完成后搬回） | 本仓代码（libs/quickmirror），非第三方依赖 | 随主仓源码；README/LICENSE/NOTICE 同目录 | 随主仓 Apache-2.0；其中 `src/core/` 的 rope/ChangeSet/Selection/扩展机制/history 移植自 CodeMirror 6（MIT，Marijn Haverbeke），`src/core/NOTICE` 保留出处，NOTICE 随分发 |
| QuickIdea（in-tree 子应用） | 0.1.0（随主仓） | 树内子应用（随主仓源码；后端复用外部 `openidea-server` 依赖，见下） | 落点：`subapps/quickidea.ts` + `src/backend/quickidea/` + `Steer/quickidea/`；manifest `id: "quickidea"`；原生 QML Sheet + C++ 后端；不另引 QSettings | 随主仓（QuickMirror 共享底座另列；sidecar 许可见下） |
| OpenIDEA `openidea-server`（外部依赖） | `0.1.62-nightly.20261219`（commit `521e991cbaa7539e617fc8765d4eb698074d2d43`） | 外部依赖：upstream release 固定版本预构建制品（不入 Git；third_party/openidea-server 只留说明/CHECKSUMS/PREBUILT/忽略规则；`script/bundle-mac` 随包打入 `Contents/Resources/quickidea/`） | CMake opt-in `quickidea-sidecar` 目标（默认 OFF、不阻断 Steer）与打包/CI/本地统一调用 `script/quickidea/build-sidecar.sh`：本地缓存 `CHECKSUMS` + 许可 pin 通过则免下载复用，缺失/过期/校验失败则下载 `PREBUILT` 固定版本制品并双校验压缩包/二进制 sha256，再按 commit 拉取许可文本；不提供 cargo/源码构建入口 | Apache-2.0（`build-sidecar.sh` / `package-sidecar.sh` 产出二进制 + `licenses/` 完整分发目录，打包随二进制进包，仓库不存许可文本） |
| QuickTeX（in-tree） | KaTeX 0.19.1 移植 | 树内实现（src/backend/quicktex，例外 D4） | 随主仓源码；README/LICENSE 同目录；上游版本钉 pi-app 的 katex | MIT（KaTeX 版权声明保留，见 LICENSE） |
| ghostty-vt | vt-1.4.0（pin 83fb9562…，ABI `0.1.0-dev`） | 第 3 层例外 D3（三平台 vendored 安装树） | third_party/ghostty-vt/README.md + 胶水 CMakeLists | MIT + 内置件 LICENSES/（simdutf/highway/wuffs/uucode/terminfo） |

### SHA256 双锚纪律（第 3 层通用）

URL 必须指上游官方发布工件（发布页 / 官网直下，不用第三方镜像）；SHA256 有
两处锚点——FetchContent 的 `URL_HASH` 与对应台账（third_party/*/README.md）。
两处必须同值；手工校验时以下载实算为准，与上游发布页披露值比对。**实算不符
立即停下核对上游发布页，不得猜、不得改 hash 迁就。**

## 定案例外（为什么不在第 2 层）

### D1：quickjs-ng 保持源码吸收（FetchContent v0.18.0）

vcpkg 端口停留在 0.16.2（滞后两个 minor），不满足「与现工程同版或更新」的
合意口径，按政策归第 3 层。根 CMakeLists 走 FetchContent 源码吸收 v0.18.0
（`QJS_ENABLE_INSTALL OFF`），mermaid 全语法服务直链库目标 qjs。
**回迁触发器：vcpkg 端口 ≥ 0.18 时迁第 2 层**（vcpkg.json overrides + 删
FetchContent_Declare）。

### D2：tree-sitter 族整体保持 FetchContent（零改动）

核心 0.27.2 + 10 语法库的既有形态是：上游不发布带 CMake 的消费包，端口形态
为「不提供 highlights.scm 查询 + 走上游 CMake」，与我们的 ABI 白名单形态
（直编仓库内已生成的 parser.c/scanner.c、查询随 qrc 进包）不合——迁 vcpkg
要么丢查询要么改 ABI，成本>收益。既有 URL+SHA256 钉法本就满足第 3 层纪律，
保持现状。

### D3：ghostty-vt 1.4.0 三平台源码构建 vendored（对齐 OpenCode Rune 终端）

上游在 pin commit `83fb95624b0439ee660c2679b43b38c8b63769cd` 没有官方
预编译工件（1.4.0 的 macOS xcframework / Windows DLL / Linux 静态库均不
发布），因此原 1.0.2 FetchContent 路线（及 `URL_HASH`）已移除，D3 例外
扩围：从上游 `tip.files.ghostty.org/<pin>/libghostty-vt-source.tar.gz`
（SHA256 `ed57ae9b95581c88f2614e976c1d3f146c02d443a3c26139200eb9de6e645eb4`）
用固定 Zig 0.17.1 一次构建三平台安装树并 vendored 入库：

- `third_party/ghostty-vt/macos/{include,lib/libghostty-vt.a}`（arm64）
- `third_party/ghostty-vt/linux/{include,lib/libghostty-vt.a}`（x86_64）
- `third_party/ghostty-vt/windows/{include,lib/ghostty-vt-static.lib}`（x86_64 gnu ABI）

根 `CMakeLists.txt` 不再 FetchContent ghostty_vt；`third_party/ghostty-vt/CMakeLists.txt`
按平台选树定义 imported target `ghostty-vt::ghostty-vt`，`ghostty_vt_smoke`
明确断言运行时 `ghostty_build_info(VERSION_STRING) == "0.1.0-dev"`（1.4.0 的
ABI 版本串独立于应用版本）与 major/minor/patch。来源/commit/构建命令/产物
SHA256/架构说明与升级流程见 `third_party/ghostty-vt/README.md`；许可证
（MIT + LICENSES/）随包分发义务不变（LICENSE、LICENSES/ 随分发，qrc 的
terminfo 路径不变）。

bump 复核清单：除 `third_party/ghostty-vt/README.md` 升级流程外，必须核对
`GhosttyTerminal::formatVt` 的 checkpoint extras 全集（`GhosttyTerminal.cpp`
的 formatter 布局 `static_assert` 失败/头文件新增 extra 字段即触发）并跑
`terminal_core_test` 的 checkpoint 回归。

### OpenIDEA sidecar（QuickIdea 外部依赖）

- 定位：QuickIdea 是 Steer 的原生子应用，后端复用外部 `openidea-server` 依赖
  （不重新内置 OpenIDEA 应用；仓内不提供二进制与许可）：
  `third_party/openidea-server/` 仅保留 README、`CHECKSUMS`、`PREBUILT` 与 `.gitignore`，
  制品/许可/源码缓存全部 ignored。
- 构建链：根 `CMakeLists.txt` 提供 opt-in 的 `quickidea-sidecar` 目标
  （`STEER_BUILD_QUICKIDEA_SIDECAR` 默认 OFF，不挂 ALL、Steer 不依赖，脚本失败不阻断
  Steer）；显式 `make quickidea-sidecar` 或 CI/发版 macOS 腿调用
  `script/quickidea/build-sidecar.sh`。所有默认流程（本地/CI/发版）复用或下载 `PREBUILT`
  固定版本预构建制品：本地已有且 `CHECKSUMS` 二进制 sha256 + `.licenses-pin` pin 通过则
  免下载复用，否则下载官方 release 压缩包并校验压缩包 sha256 + 二进制 sha256，按
  `OPENIDEA_COMMIT` 拉取上游许可文本；不提供 cargo/源码构建入口。
- 校验：预构建下载双校验压缩包 sha256 与 `CHECKSUMS` 二进制 sha256；落盘先写 `.tmp`
  再原子替换；`package-sidecar.sh` 默认拒绝不一致输入，升级需显式 `--update-checksums`
  更新 `CHECKSUMS`/`PREBUILT` 并重跑真 sidecar 验收。
- 分发目录不变式：`build-sidecar.sh` 下载/校验通过即
  `third_party/openidea-server/<os>-<arch>/` = 二进制 + `licenses/`（上游
  `LICENSE`/`NOTICE`/`THIRD_PARTY_LICENSES.md` 存在者）+ `.licenses-pin`（登记许可来源
  pin 与实际落盘清单，是缓存复用完整性判据的事实源）。缓存缺失/版本过期/checksum
  错误/许可不完整时重新下载固定版本预构建制品并校验；不带许可文本的二进制不放行。
- 打包/分发：`script/bundle-mac` 把 sidecar 当随包组件——Build 阶段调用构建源里的
  `script/quickidea/build-sidecar.sh` 确保就位（本地缓存校验通过则免下载复用，否则下载
  `PREBUILT` 固定版本预构建制品；旧 tag 无该脚本则按组件不在场跳过），Deploy 阶段把
  二进制 + `licenses/` 整体放进 `Contents/Resources/quickidea/`（运行时唯一认可的放置
  位），登记进 bundle 自包含审计与 ad-hoc 签名，入口尾部再兜底一次（仅工作区模式；tag
  模式由管线内放置校验保证）；下载/校验/缺许可即打包失败，履行 Apache-2.0 §4。平台
  验收范围 macOS arm64；Linux/Windows 盲写编译，缺省给出明确不可用提示，可经
  `STEER_QUICKIDEA_SIDECAR` 指定外部二进制。

### D4：QuickTeX——KaTeX 解析路径的树内 C++ 实现（取代 vendored katex-qml.js）

原生公式管线原先靠 vendored 的 `katex-qml.js`（npm `katex@0.19.1` 压缩包
原样 + CommonJS 垫片）在 QML 的 V4 引擎里执行。现由树内 C++ 库 QuickTeX
（`src/backend/quicktex`）承担同一调用面：移植 KaTeX 0.19.1 的
「TeX → MathML」路径（分词、解析、宏展开、MathML 构建），输出与上游逐字节
一致，由差分金测（ctest `quicktex`）把关；HTML 布局器不在移植范围。

- 上游是 MIT：QuickTeX 属衍生作品，许可文本与版权声明保留在
  `src/backend/quicktex/LICENSE`，随源码与分发走。
- 上游版本锚在 pi-app 的 `katex@0.19.1`：数据表与金测语料由
  `script/quicktex/gen-tables.ts` / `gen-golden.ts` 对其源码求值生成，
  不手抄。bump 上游 = 改 pi-app 依赖 → 重跑两个生成器 → 金测调平。
- KaTeX 字体（OFL-1.1）与 `vendor/fontMetrics.json`（字体度量数据，MIT）
  不是 JS 依赖，QML 布局仍用，原样保留；pi-app 页面内的 `katex` 属 Web
  子应用依赖，不在此例外的范围。

### D5：zstd 的 flatpak FetchContent 兜底（同版 1.6.0）

zstd 在 vcpkg baseline 已有合意版本（1.6.0），按政策归第 2 层并在 `vcpkg.json`
显式声明；macOS / Linux CI 与 Windows 走 vcpkg 的 `zstd::libzstd`。flatpak 构建
沙箱不跑 vcpkg 清单且无网络，管线以 `-DSTEER_ZSTD_FORCE_FETCHCONTENT=ON` 固定走
FetchContent（deps-fetch 在宿主拉取并校验后离线 staging 进沙箱），拉取**同版
1.6.0** 官方发布工件（静态库），不依赖 KDE Sdk 的 zstd 版本；SHA256 与
`third_party/zstd/README.md` 双锚一致（`2ba599ae…`）。它仅用于客户端多帧
tar.zst 单帧解压；不随包新增动态库（静态链接进 Steer / 测试）。

## 例行刷新 SOP

### vcpkg baseline 前进（月度或需要某端口更新时）

1. `git ls-remote https://github.com/microsoft/vcpkg HEAD` 取新 commit；
2. `vcpkg.json` 的 `builtin-baseline` 改为新值，`script/setup-vcpkg.sh` 重跑
   （fetch + checkout 幂等）；
3. overrides 按需提升（见下）；OpenSSL 等未 override 包自动随 baseline；
4. 干净 configure + 全量 ctest 过绿后提交（同时核对 macOS/Linux 两侧端口
   在新 baseline 可构建）。

### overrides 提升

overrides 的语义是「钉住不动」，提升 = 显式改版本号并过回归；不写 overrides
的包（OpenSSL）跟随 baseline 漂浮，属预期行为。首轮 cmark-gfm override 与
原工程版本一致（0.29.0.13），后续提升按「喜新厌旧、最新稳定版」政策逐包推进，
一次一包过 ctest。

### Qt 6.12.x 小步跟升

> 当前钉 Qt 6.12.0：6.12.1 官方二进制把 WebEngine 拆到 extensions 渠道但该渠道
> 尚无 6.12.1 目录（aqt/desktop 基础包不含 qtwebengine），装上后 configure 会缺
> `Qt6WebEngineQuick`。升级前先确认目标版本官方二进制提供 `qtwebengine` 等模块。

1. `script/setup-qt.sh` 的 `QT_VERSION` 与 `ci.yml` install-qt-action
   `version`/`cache-key-prefix` 同 PR 同步改（双锚纪律）；
2. `CMakeLists.txt` 的 `find_package(Qt6 6.12 ...)` 下限与
   `qt_standard_project_setup(REQUIRES 6.12)` 不动（6.12.x 满足）；
3. 本机 `sh script/setup-qt.sh` 重装后全量构建 + ctest。

## 历史决策存档

- 2026-12（QuickIdea sidecar 随包）：`openidea-server` 从「分发者手动放入」改为
  `script/bundle-mac` 随包组件——管线调用 `build-sidecar.sh` 确保就位并把二进制 +
  `licenses/` 整体打进 `Contents/Resources/quickidea/`，纳入自包含审计与签名；脚本
  成功退出即保证分发目录完整（许可证随缓存一并落盘/补齐）。二进制与许可仍不入仓。
- 2026-12（QuickIdea 子应用）：新增 QuickIdea 原生 QML Sheet 子应用，复用树内
  QuickMirror；后端复用外部依赖 OpenIDEA `openidea-server`（Apache-2.0，
  CMake opt-in 目标 + 固定版本预构建制品按 CHECKSUMS 校验复用/重新下载，不入仓不内嵌）。不复用已移除的 OpenIDEA WebUI 整窗集成（见
  docs/openidea-removal.md）与旧胶水/资产。
- 2026-12（公式解析 C++ 化）：原生公式管线的 vendored `katex-qml.js` 由树内
  C++ 库 QuickTeX 取代（D4）；`Steer/` 下不再有独立 JS 模块。
- 2026-12（编辑器换装）：Composer 输入区编辑引擎换为本仓自研的 QuickMirror
  （`libs/quickmirror/`，原隔离 spike 搬回本仓；Apache-2.0，复用既有 tree-sitter 核心与 cpp grammar）；
  原 Scintilla 引擎及其 FetchContent/胶水/许可随包链路整体移除，新增
  `quickmirror-LICENSE` + `quickmirror-NOTICE` 随包分发。
- 2026-12：引入 vcpkg 清单模式 + CMakePresets + setup 脚本；
  ghostty-vt 迁第 3 层；OpenSSL / cmark-gfm 走第 2 层（vcpkg）；
  quickjs-ng 与 tree-sitter 族走根 CMakeLists FetchContent。
- 2026-12（vcpkg sibling MR）：checkout 安放位从 `~/.steer-tools/vcpkg`
  迁主仓根平级 `<主仓名>.vcpkg`（拓扑约定而非全局常量）；三处消费方
  （setup 脚本 / bundle 管线 / 根 CMakeLists）统一解析顺序 env → 规范位，
  用户侧零 export。此前形态：安装位硬编码 `$HOME/.steer-tools/vcpkg`，
  pipeline 硬门槛要求手工 export VCPKG_ROOT，CMakePresets 的
  toolchainFile 依赖 `$env{VCPKG_ROOT}` 展开（env 缺失即 configure 失败）。

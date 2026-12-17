# Terminal reference：libghostty-vt 升级、构建与测试

> 现有策略（`docs/terminal-architecture.md`（v1 历史参考） §5.3）：CI 从签名源码 tarball + 离线 deps 构建、vendored 按平台安装树、`third_party/ghostty-vt/`、`find_package(ghostty-vt)`、`steer-terminal` PUBLIC 链接；**日常开发不碰 Zig**。保持。

## 1. libghostty-vt 1.0.2 → 1.4.0（对齐 OpenCode client）

- 目标版本：OpenCode client 用 `1.4.0` @ `83fb95624b0439ee660c2679b43b38c8b63769cd`（`GHOSTTY_VERSION="1.4.0-main+83fb956"`）；Steer 现有 vendored 为 1.0.x（1.0.2）。选 upstream 1.4.0 稳定 tag（或对应 release tarball），更新 `third_party/ghostty-vt/README.md` 的版本/sha256/构建参数台账与 `LICENSES/`（MIT + third-party notices：simdutf/Highway 等，照现有做法）。
- 过程（沿用 v1 流程）：
  1. CI/本地脚本从签名 tarball 取 ghostty 源码 + 离线 zig deps → pinned Zig（`0.17.x`，1.4.0 的 build 要求以 tarball 的 build.zig.zon 为准）→ 构建 `libghostty-vt.a` / Windows dll+import lib；macOS `@rpath`；
  2. vendored 装入 `third_party/ghostty-vt/<platform>/`（头文件 + 库 + CMake package config）；
  3. `find_package(ghostty-vt 1.4 REQUIRED)`；
  4. 重生成 esctest2/ucs-detect 基线（见 §4）。
- **头/API 变化要重新对齐**（`GhosttyFfi`）：
  - `GhosttyTerminal` 构造/选项（如 `max_scrollback`、新增/改名 `OPT_*`：`OPT_RENDER_HOLD`、`OPT_DEVICE_ATTRIBUTES`、`OPT_XT_CHECKSUM_REPORT`/extension、`OPT_RESIZE_WINDOW`、`OPT_PWD_CHANGED`、`OPT_COLOR_SCHEME`、`OPT_CLIPBOARD_WRITE/READ`、`OPT_DESKTOP_NOTIFICATION`、`OPT_PROGRESS_REPORT`、`OPT_SEMANTIC_PROMPT` 等）；
  - render-state API（`GhosttyRenderState`、`ghostty_render_state_update/get`、row iterator/cell/style/colors/cursor/selection/scrollbar/hyperlink）；
  - selection gesture API、search API（`ghostty_search_*`）、`ghostty_terminal_compress`（增量 LZ4 + `compression_activity`）、formatter（PLAIN/VT/HTML）；
  - key/mouse encoder API（`ghostty_key_encoder_*` / `ghostty_mouse_encoder_*` / `set_from_terminal`）。
### 1.1 依赖管理对照（OpenCode vs Steer 政策）

**OpenCode 不做 vendor**（repo 不存 libghostty-vt 源码/二进制）：
- 客户端 `crates/terminal/build.rs` + `build_support.rs`：pin commit `83fb95624b…`（`1.4.0-main+83fb956`）；从 `tip.files.ghostty.org/<commit>/libghostty-vt-source.tar.gz`（SHA256 固定）下载源码；若无 `GHOSTTY_VT_LIB`/暖缓存（`~/.cache/seer/ghostty-vt/<key>/`）/`GHOSTTY_SOURCE_DIR`，则**下载 Zig 0.17.0**（含社区镜像、zig package HTTPS fallback、重试/超时）在构建期编出 `libghostty-vt.a`/Windows 静态库（wasm32 另编 `wasm32-freestanding`，`-Dsimd=false`）。
- 守护进程 `packages/process-daemon`：`ghostty-revision` 文件另 pin `ab0b9da…`；`build.rs` `git fetch --depth=1 ghostty-org/ghostty <rev>` 到 `OUT_DIR`（校验 `ffi.rs` 绑定注释里的 rev 一致、`include/ghostty` 无 diff），用 PATH 里的 `zig build -Demit-lib-vt=true …` 现场编；CI 用 `setup-zig` + `prefetch-ghostty` action 预取 checkout + `zig build --fetch=all` 并 actions/cache；Nix 用 `mkGhosttyVtZigCache` 预取 Zig package cache。
- 代价：**每台开发机/CI 冷构建要联网 + Zig**；两处不同 pin、双工具链（客户端自下 0.17.0，daemon CI 另装）；`build.rs`/`build_support.rs` 近 30KB 的下载/重试/镜像兜底逻辑；`tip.files.ghostty.org` / `ziglang.org` 成为构建期外部依赖。

**Steer 现有政策更优，应沿用**（`docs/dependency-management.md` 四层取料）：
- **第 3 层 FetchContent + 上游官方 release 工件 + SHA256 双锚**：macOS 用 `ghostty-vt-<ver>.xcframework.zip`（根 CMakeLists `URL_HASH` 与 `third_party/ghostty-vt/README.md` 台账同值）；**日常开发不碰 Zig/不联网**（除首次 FetchContent 缓存）。
- **Linux 例外 D3**：上游不发 Linux 预编译 → CI 按上游 `PACKAGING-LIBGHOSTTY.md`，用 pinned Zig（现 0.17.1）+ 离线 deps tarball（`--system`）从源码 tarball 一次性构建 `libghostty-vt.a` 入库（`third_party/ghostty-vt/linux/lib/`），头文件与 macOS slice `diff -r` 零差异；`ghostty_vt_smoke` 验头/库版本一致。
- **Windows**：现为 `FATAL_ERROR`（未支持）。1.4.0 时按同政策补：优先上游预编译 `ghostty-vt.dll`（gnu ABI）+ import lib（`release.files.ghostty.org`，URL+SHA256 第 3 层）；若该版本无预编译工件，则同 Linux 例外：CI 源码构建 `ghostty-vt-static.lib` 入库（台账+smoke）。MSVC 经 import lib 链接（上游 CI 验证过）。
- **版本选择（升级 Phase 0 前先 spike 确认）**：OpenCode pin 的是 main 快照 `1.4.0-main+83fb956`（非 tag release）。Steer 二选一：
  (a) 若上游已有 1.4.0 正式 release 工件 → 走 (a) 官方 release（mac FetchContent xcframework；Linux/无预编译平台按 D3 源码构建）；
  (b) 若必须精确对齐 OpenCode 行为 → 以 commit `83fb956…` 的源码 tarball（同源 `tip.files.ghostty.org`，记录 SHA256）为唯一源码真相，三平台统一 CI 源码构建入库（D3 例外扩围，台账写明 commit/sha256/理由）。偏好 (a)；行为差异用 esctest 基线 + 回归 triage。
- **不复制 OpenCode 的双 pin/双工具链**：C++ 单栈只维护一份版本、一个 Zig 版本、一份头文件（源码 tarball `include/ghostty` 为准，与各平台工件 diff 对齐）、一本台账。
- **可吸收的 CI 改进**（若启用源码构建频繁化）：CI cache `zig-cache` 与 `ZIG_GLOBAL_CACHE_DIR/p`（key = zig version + ghostty commit），并把源码构建脚本化（`script/`）纳入仓库；离线依赖 tarball 优先。
- **不采用的选项**：vcpkg/Conan 无 libghostty-vt 官方 port（自建 port 需绑 Zig/自定义构建，收益低）；git submodule ghostty 源码（仓库大 + 需 Zig）；不引入 Nix 作为主路径。
- 许可义务沿用现有：`LICENSE`、`LICENSES/simdutf.txt`、`LICENSES/highway.txt`、terminfo 出处、smoke/台账/升级 SOP（升级后重探词边界表）。

- 风险：1.4.0 行为变化影响现有 esctest/像素测试 → 先做 spike 升级封装 + 重生成基线，逐项 triage（记录到 `docs/evidence/conformance.json` 新版）。

## 2. CMake / 工程接线

- 新代码全部加入现有 `steer-terminal` target（`src/backend/terminal/**`），无新外部依赖（`std::thread/mutex/condition_variable`、Qt Core/Gui/Quick 现有、ghostty-vt 已有）。
- `CMakeLists.txt` 增加源文件列表（或 GLOB 目录，按仓库现有习惯；`src/backend/terminal/authority`、`session`、`ui` 三个子目录）。
- 不新增可执行/库（无 Rust、无 sidecar）；测试可执行沿用 `pty_test`/`render_test` 等，新增测试目标或并入 `ctest` 终端注册组。
- `third_party/ghostty-vt` 的 CMake `steer-terminal` PUBLIC 链接保持；Windows gnu ABI dll + import lib；Linux 静态 `.a`；macOS dylib 进 bundle Frameworks。
- `check-host-boundary.sh`：新文件路径不在 host；不 include host 私有头（只允许白名单 `LoginShellEnv.h`）。
- 打包/签名/公证无新增产物（ghostty 库随包，行同现状）。

## 3. 测试体系（保留 + 改造 + 新增）

### 3.1 现有终端测试（`make terminal-tests` / `ctest`）
| 测试 | 状态 | 改造要点 |
|---|---|---|
| `pty_test` | 保留 | 驱动 `Pty`（现在归 authority 之下）；loopback echo/resize/terminate |
| `ptysize_test` | 保留 | macOS ctty/SIGWINCH 相位（zsh `ps -o tty=`、20 连发 `stty size`）；winsize 首开归零；现在经 authority+PTY 验证 |
| `env_test` | 保留 | `TermProfile`（xterm-ghostty terminfo、回退）、登录 shell env、`WSLENV`（新增） |
| `title_test` / `osc_wiring_test` | 保留/改造 | 标题源改为 authority（`ProcessInfo.title`/`ForegroundProcessChanged`/`cwd` 三源合成）；OSC 7/0/2、进度、通知、bell 接线（视图 `OPT_*`） |
| `session_test` | 改造拆分 | ① **authority 测试**：create/attach/Replay/checkpoint（含 reset 后重放）/roles（controller/observer/takeover/controller_changed）/canonical size/`Resized` checkpoint/exit 保留/remove 幂等/查询应答（DA/XTWINOPS/checksum/DECCOLM 单次、无重复）/`replyToPty`；② **view session 测试**：Connection/Pane/Sizing 状态机、Held、100ms 防抖、publish handoff（READ/UNREAD/WANTED、SHOWN_AGAIN/SHOW_WAIT）、RenderHold 超时、compress 3s/20ms 步进、find/marks/selection/scroll ops；旧第 9 条（dirty=FALSE 输出也建帧）落在 view VT/session 层；用 `spawnStream` 等价 fixture 喂录制 VT 字节（无 PTY、确定性） |
| `input_test` | 改造/扩展 | 迁 `input.rs::map_key_event` 表（F13–F25/keypad/AltGr/Option/consumed mods）；新增 Shift+click Extend、Shift+arrows Nudge、Shift+Enter、KillLine、Find 键位、Shift+滚轮旁路、alt-screen 滚轮箭头 |
| `item_test` | 保留/扩展 | 启动防线、⌘V 图片转发、spawn 失败透传；新增：ensure 复用 authority（隐藏不重启）、`shown` 焦点切换、context menu 触发条件 |
| `experience_test` / `render_test` | 保留/扩展 | 见 §3.2 |
| `conformance_test` | 保留/重生成 | `make conformance`/`conformance-gate`：esctest2 + ucs-detect 跑「**authority（查询应答）+ 真实 PTY**」；基线按 1.4.0 重生成；`known-ours` 机制保留 |
| 真窗自检 TERMINAL_SHEET (`STEER_SELFTEST_TERMINAL_SHEET=1`) | 保留/扩展 | 现有：注册/lifecycle/入口/restore never 滤除/不驱逐/graceful close/forceHook/software 后备；新增：authority 生命周期（隐藏不 remove、关闭 remove）、双 VT 查询去重（`\e[c` 一次）、CSI 8t canonical resize、find/链接/粘贴保护/右键菜单探针 |

### 3.2 渲染像素测试（`render_test` 双 DPR 腿）
- 快照来源改为测试 seam：`TerminalSession::spawnStream(config, restore, wake)` 等价（喂录制 ANSI 字节流），无需 PTY/authority；保持确定性。
- 回归并新增断言：
  - 原有：ASCII/CJK/emoji 宽字符、选区、光标、滚动、网格折算（`cols·cellW ≤ 可视宽 < (cols+1)·cellW`）、fullscreen TUI 夹具（改经 authority+PTY）、隐藏不建帧、双 DPR；
  - 新增：RowCache 4 级命中/失效（同 gen 不重建；hash 变仅重建行；滚动 slot delta；style/theme 全失效）；矢量 box-drawing/block/下划线（6 种 UnderlineKind）；光标 4 shape + 未聚焦空心 + idle 停止闪烁；find 高亮双强度；marks 圆点颜色/位置；hover link 下划线（颜色=cell fg、1px 贴底、跨软换行分段）；preedit 背景+下划线+caret；暗/亮主题切换后重绘。
- 像素腿保持 cocoa 真窗/离屏 FBO 读回、GL 上下文、DPR 强制 re-exec 逻辑（现有）。

### 3.3 新增纯逻辑单测（offscreen，无 Qt 渲染）
- **links 解析**：URL 括号平衡/尾标点/`file://`/`www`；文件引用各格式（`a.rs:12:5`、`a.rs:12`、`\` 路径、`File "x", line 9`、裸路径）；跨软换行拼接 & CJK 邻接；`ascii_1to1` 快路径；`cell_is_plain_stop`；`span()` runs；`shell_folder`（OSC7 host 校验、% 解码、相对路径拼接）；`osc8_needs_confirm`、`is_http_with_credentials`、`is_raw_unc_href` 策略；`HoverSpanCache` 命中/失效/零扫描。
- **paste guard**：`judge()` 真值表（4×bracketed）、`without_last_break`、预览 8 行×120 字符截断、`ESC[201~` 检测。
- **find**：core search 命中/步进/FindView 字段；wrap 行处理；输出更新后的命中刷新。
- **selection**：`SelectionOp`（Word 边界 = opencode 表 ∪ CJK 表、Line、Range 矩形、Extend 反向、Nudge 跨行、All/Clear）；`selected_text/html`。
- **marks**：OSC 133 分块状态机、exit 缺省、耗时计算、RowId/keying、keep_rows、`ScrollOp::Prompt`。
- **shell integration**：`Shell::of`、`launch()` 各壳 argv（见 shell-integration ref）、`script_file`、`wslenv`、`settings` marks 读取。
- **主题映射**：`theme_from_pal` 暗/亮、selection alpha、ansi 基板；`RowStyleSig` 变化触发重建。

### 3.4 性能 / 稳定性
- **确定性 CPU/结构基准（硬门禁）**：`terminal_bench`（headless/offscreen，不开窗不启 PTY）——`make perf-terminal` 或
  `cmake --build build --target terminal_bench && ./build/terminal_bench --gate --json /tmp/terminal-bench.json`；
  ctest 注册 `terminal_bench_gate`（96 checks）。计时项（24×80 / 24×200 / 50×200 / 60×200 4K@2x warm、dense 4K full
  redraw、TUI/emoji 重绘、cold atlas shaping、snapshot 提取、hover span/cache、节点单行/全行/overlay 同步）**report-only**，
  不同机器/负载不作为 CI 毫秒阈值；结构项硬门禁默认底色零背景实例、背景/字形分流、overlay 不进主网格、overlay-only
  不触发主网格几何重建、行带单行局部重建、冷字形增量补丁、RowCache Tier0/Tier2 滚动坐标、hover 缓存命中。
  数据口径与 P0/P1/P2 前后对比见 `docs/terminal-perf.md`。
- **GPU 渲染基准（report-only / nightly 趋势）**：`make perf-terminal-render`（`render_test --bench --dpr 2 --json
  build/render-bench.json`）复用 QQuickRenderControl+GL 离屏 FBO（cocoa 隐藏窗不弹窗），测 idle / 单行输出 /
  overlay hover / overlay preedit / 800×480 与 4K@DPR2 全屏重绘完整帧（`glFinish`）p50/p95，附 `TerminalItem::FrameProfile`。
- **端到端 PTY 基准（report-only / nightly 趋势）**：`make perf-terminal-e2e`（`terminal_e2e_bench --json
  build/e2e-bench.json`，offscreen）——真实 PTY/shell：startup（atlas 冷/热预热 + spawn→首帧）、`yes`/大文件 `cat`
  吞吐与 CPU/RSS、`fullscreen_tui.sh` SIGWINCH 重绘、后台洪泛下输入→PTY 回显→帧就绪 p50/p95。计时对硬件/系统负载
  敏感，不进 ctest 硬阈值；证据归档 `docs/evidence/{terminal-bench,render-bench,e2e-bench}.json`。
- 大输出（`yes`、`cat` 大文件）压测：authority 批处理（8KB/1ms）与 view worker 合并（2ms/256KB）、CPU 占用、UI 输入不被饿死（现有 experience_test 精神）；`RenderHold`（`?2026`）单测（超时 1s 出帧）。
- RowCache 命中率/帧建耗时（含 4K DPR2），隐藏页零开销；`compress` 后内存回落（若有 RSS 观测）。
- authority 连接/断开/退出无泄漏（valgrind/ASAN 可选）；线程退出 join 断言。
- `conformance-gate` 保留 P0 门禁。

## 4. 交付顺序（对应主文档 §7）

- Phase 0：vendored 1.4.0 + `GhosttyFfi` 重写/头对齐 + esctest 基线（先不改产品逻辑，保持现有测试绿或记录差异）；
- Phase 1–2：authority/session/双 VT + 上述单测（可在 Qt 像素测试之前完成）；
- Phase 3：Qt 渲染/交互 + 像素/输入测试；
- Phase 4：shell integration、marks、a11y、自检扩组、文档归档。

设计文档已归档于 `docs/terminal-architecture-v2.md` 与 `docs/terminal-ref-*.md`、`docs/terminal-ui-parity-gaps.md`；旧 `docs/terminal-architecture.md` 已标注为 v1 历史参考并指向新文档；`docs/evidence/conformance.json` 为 1.4.0 实测结果。
# 终端渲染性能基准与 P0 优化记录

> 口径：**确定性 CPU/结构指标进 ctest 硬门禁**（`terminal_bench --gate` / `terminal_bench_gate`）；
> **GPU 渲染与端到端压测对硬件/系统负载敏感，初期只做 report-only / nightly 趋势**，不设 CI 毫秒阈值。
> 数据来自 MacBook Pro（Apple M2 Max / 64 GB / macOS 27.2.1 / Apple clang 21.0.0 / Qt 6.12），
> `QT_QPA_PLATFORM=offscreen`；计时为 report-only p50，跨运行抖动约 ±5–10%。

## 1. 两层基准与门禁策略

### 1.1 确定性层：`terminal_bench`（硬门禁）

不启动 PTY、不开窗口；合成 `TerminalSnapshot` + 真实 `GlyphAtlas`/内嵌 JetBrains Mono +
`buildTerminalFrame` + `TerminalFrameNode` 几何同步（CPU 展开/上传前路径）。

```sh
cmake --build build --target terminal_bench
QT_QPA_PLATFORM=offscreen ./build/terminal_bench --gate --json /tmp/terminal-bench.json
# 或
make perf-terminal
ctest --test-dir build -R terminal_bench_gate --output-on-failure
```

- **硬门禁（`--gate`，ctest `terminal_bench_gate`）**：
  - P0-1：默认底色屏幕 `bgInstances == 0`（`bg_quad_area_ratio == 0`）；背景/字形分流不变量；
    选区/非默认背景/装饰仍进背景趟；纯文本全屏重绘零背景实例，TUI 夹具背景趟有真实负载。
  - P0-2：bar 光标、hover 下划线、marks、preedit 只进 overlay 数组；block 光标混色走独立
    `cursorTintInstances`；`gridSignature` 在 block 闪烁 / hover / marks / preedit 下不变。
  - 节点级：`TerminalFrameNode::stats()` 证明 hover-only / block 闪烁同步 240 次时 `gridBuilds`
    恒为 1（仅首帧），只增加 `overlayBuilds`；主网格内容变化才 `gridBuilds++`；同帧重复同步零重建。
  - RowCache 稳态 Tier0 全命中零重建；全屏新快照走 Miss/rebuild 路径；hover span/cache 命中。
- **计时项（report-only）**：`--iterations N` 控制采样；JSON 输出每个场景 `timing{p50_ns,p95_ns,mean_ns}`、
  `instances{bg,glyph,cursor_tint,overlay_bg,overlay_glyph,total,grid_instances,overlay_instances,total_vertices,bg_quad_area_ratio,frame_bytes}`、
  `row_cache` 与 `structure` 指标。不同机器/后台负载下毫秒级阈值必抖，因此不作为 CI 失败条件，
  只做本地/夜间趋势对比。

JSON 主要键：`structure`（`base_ascii`/`block_cursor_on`/`block_cursor_off`/`hover_overlay`/
`marks_overlay`/`preedit_overlay`/`selection_bg`/`node_rebuild`）、各 `frame_build_*` warm/redraw 场景、
`links_span_ascii_80`/`links_hover_cache_ascii_80`、`node_set_frame_{grid_full,overlay_only,hover_only,noop}`。

### 1.2 GPU / 端到端层（report-only / nightly 趋势）

- `render_test --dpr 1` / `--dpr 2`（cocoa 隐藏窗 + QQuickRenderControl/GL FBO）继续作为**像素正确性硬门禁**，
  不是性能基准；本轮 P0 改动双腿均 `ALL PASS`。
- GPU 上传/渲染耗时、`yes` / 大文件 `cat` / `fullscreen_tui.sh` 吞吐、进程 CPU/RSS、输入→回显→帧就绪 p95
  对 GPU/系统噪声敏感，初期只做本地/nightly 趋势报告（同口径 JSON 留存证据），不设 CI 毫秒硬阈值。
- 当前结构门禁已兜底最关键的 GPU 侧行为：overlay-only 更新（光标闪烁、hover、marks、preedit）
  不再重建/重传主网格顶点缓冲。

## 2. P0 前后实测

证据 JSON：`docs/evidence/terminal-bench-p0-before.json`（P0 前旧渲染数据流，首版 bench 只输出
`instances.total`）与 `docs/evidence/terminal-bench-p0-after.json`（P0 后完整结构指标；`--iterations 60`）。

### 2.1 计时（p50，report-only）

| 场景 | P0 前 | P0 后 | 说明 |
|---|---:|---:|---|
| `frame_build_ascii_24x80_warm` | 14.00 µs | 15.13 µs | 双流组装 + 内容指纹固定开销（+8%） |
| `frame_build_ascii_50x200_warm` | 25.33 µs | 27.75 µs | +9.5%；相对几何展开/上传收益可接受 |
| `frame_build_cjk_50x200_warm` | 24.67 µs | 26.71 µs | +8.3% |
| `frame_build_ascii_50x200_full_redraw` | 3.085 ms | 3.139 ms | +1.8%（噪声量级） |
| `frame_build_tui_50x200_full_redraw` | — | 2.024 ms | 新增满屏 TUI 夹具：bg=116 / glyph=1848 / overlay=1 |
| `links_span_ascii_80` | 3.125 µs | 3.125 µs | 链接识别未改 |
| `links_hover_cache_ascii_80` | 708 ns | 667 ns | 11999 hits / 1 miss |
| `node_set_frame_grid_full`（120×40） | — | 60.8 µs | 主网格重建一次：9600 glyph 顶点展开 |
| `node_set_frame_overlay_only` | — | 167 ns | block 闪烁切换：仅重建混色层，gridBuilds 不动 |
| `node_set_frame_hover_only` | — | 250 ns | hover 下划线切换：仅重建 overlay 实体层 |
| `node_set_frame_noop` | — | 42 ns | 同帧重复同步：指纹相等直接跳过 |

P0 前每次视觉变化（含 500ms 光标闪烁、hover、preedit）都会整帧重建背景+字形两节点几何；
现在 overlay-only 同步约 0.17–0.25 µs，对比主网格几何展开 60.8 µs 降约 **240–360×**。

### 2.2 结构指标（50×200 warm ASCII，DPR 2）

| 指标 | P0 前（旧数据流） | P0 后（分流 + overlay 独立） |
|---|---:|---:|
| 合并实例总数 | 1976 | bg 0 / glyph 1975 / overlay 1 |
| 背景节点实例 / 顶点 | 1976 / 11856 | 0 / 0 |
| 字形节点实例 / 顶点 | 1976 / 11856 | 1975 / 11850 |
| overlay 节点顶点 | 0（混在主网格里） | 6（1 条 bar quad） |
| 总顶点展开/上传量 | 23712（1,138,176 B） | 11856（569,088 B，**-50.0%**） |
| 默认底色背景 overdraw | ~100%（逐格重铺默认底） | 0.0% |

- 24×80 warm ASCII：旧 961×12 = 11532 顶点 → 新 961×6 = 5766 顶点（-50%），bg 0。
- 50×200 warm CJK：旧 1849×12 = 22188 顶点 → 新 1849×6 = 11094 顶点（-50%），bg 0。
- 50×200 满屏 TUI 重绘：bg=116（背景 quad 面积比 1.69%，旧路径铺满整屏）、glyph=1848、overlay=1，
  总顶点 11790 vs 旧 1965×12=23580（-50%）。
- 结构序列（80×24 默认屏）：hover 只增 1 个 overlay 实体；marks 只增 9 个 overlay 实体；preedit 只增
  2 个 overlay 字形 + 5 个 overlay 实体；block 闪烁只在 `cursorTint 1↔0` 间切换；所有场景 `gridSignature`
  不变、主网格实例不变。

## 3. P0 实现摘要

- **P0-1 背景/字形分流**：`TerminalFrameData` 拆为 `bgInstances` / `glyphInstances`；默认底色格不再产出
  背景 quad（仅由整幅 backdrop 铺底），纯背景/装饰实例不再进入字形趟；`CachedRow` 分别缓存两组实例；
  `TerminalFrameNode` 分别构建背景/字形几何，移除同一实例双节点重复展开/上传。
- **P0-2 overlay 独立节点**：新增 `cursorTintInstances` / `overlayBgInstances` / `overlayGlyphInstances`
  与 `gridSignature` / `overlaySignature`；`TerminalFrameNode` 六节点提交顺序
  `backdrop → bg → cursorTint → glyph → overlayBg → overlayGlyph`。block 光标 42% 混色从逐 cell
  主网格底色改为独立半透明小层（`TerminalTintMaterial` + `shaders/terminal_tint.frag`，背景之上字形之下，
  数值等价），因此 block 光标移动/闪烁也不再改动主网格，RowCache 不再旁路光标所在行。bar/underline/hollow
  光标、hover 下划线、marks、preedit 全部走独立 overlay 几何。
- **未改语义**：2D 深度关闭、hover 下划线与 DPR 逻辑像素、mouse tracking hover 反馈、非 ASCII 前缀 UTF-8
  链接列映射、选区/块光标混色、preedit、find、marks、OSC 8 等既有回归口径保持；`render_test --dpr 1/2`
  双腿、`terminal_ui_test`、终端 sheet 自检（正常/software）全绿。

## 4. 回归与复跑

```sh
# 构建 + 结构门禁
QT_ROOT_DIR=/opt/homebrew cmake --preset macos
cmake --build build --target terminal_bench terminal_ui_test render_test Steer
QT_QPA_PLATFORM=offscreen ./build/terminal_bench --gate --json /tmp/terminal-bench.json
QT_QPA_PLATFORM=offscreen ./build/terminal_ui_test
QT_QPA_PLATFORM=cocoa ./build/render_test --dpr 1
QT_QPA_PLATFORM=cocoa ./build/render_test --dpr 2
QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_TERMINAL_SHEET=1 ./build/Steer.app/Contents/MacOS/Steer
QT_QPA_PLATFORM=offscreen QT_QUICK_BACKEND=software STEER_SELFTEST=1 STEER_SELFTEST_TERMINAL_SHEET=1 ./build/Steer.app/Contents/MacOS/Steer
```

性能改动本身不改变交互语义；目视验收可重建应用后打开终端运行 `top`/`opencode` 等全屏 TUI，观察光标闪烁、
鼠标划过 URL 下划线、IME 组合与选区高亮；旧版构建残留进程不会自动热替换，需重启新构建的 `Steer.app`。

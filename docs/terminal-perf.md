# 终端渲染性能基准与优化记录（P0 / P1 / P2）

> 口径：**确定性 CPU/结构指标进 ctest 硬门禁**（`terminal_bench --gate` / `terminal_bench_gate`）；
> **GPU 帧时间与端到端 PTY 压测只做 report-only / nightly 趋势**（`render_test --bench` /
> `terminal_e2e_bench`），对硬件与系统负载敏感，不设 CI 毫秒阈值。
> 数据来自 MacBook Pro（Apple M2 Max / 64 GB / macOS 27.2.1 / Apple clang 21.0.0 / Qt 6.12），
> `QT_QPA_PLATFORM=offscreen`（GPU 基准用 cocoa 隐藏窗 + OpenGL 离屏 FBO）；计时为 p50，
> 跨运行抖动约 ±5–15%。

## 1. 三层基准

### 1.1 确定性层：`terminal_bench`（硬门禁）

不启动 PTY、不开窗口；合成 `TerminalSnapshot` + 真实 `GlyphAtlas`/内嵌字体 +
`buildTerminalFrame` + `TerminalFrameNode` 几何同步（CPU 展开/上传前路径）。

```sh
cmake --build build --target terminal_bench
QT_QPA_PLATFORM=offscreen ./build/terminal_bench --gate --json /tmp/terminal-bench.json
# 或
make perf-terminal
ctest --test-dir build -R terminal_bench_gate --output-on-failure
```

- **硬门禁（`--gate`，ctest `terminal_bench_gate`，当前 96 checks）**：
  - P0-1：默认底色屏幕 `bgInstances == 0` / `bg_quad_area_ratio == 0`；背景/字形分流；
    选区/非默认背景/装饰仍进背景趟；纯文本全屏重绘零背景实例，TUI 夹具背景趟有负载。
  - P0-2：bar 光标、hover 下划线、marks、preedit 只进 overlay 数组；block 光标混色走
    `cursorTintInstances`；`gridSignature` 在 block 闪烁 / hover / marks / preedit 下不变。
  - P1 行带：24 行切 3 个行带；单行变更只改所在带签名与几何，全行 hash 变更才覆盖全部带；
    节点 `bandRebuilds` 精确断言（3 → 4 → 7），overlay 不重复重建。
  - P1 atlas：首帧整幅快照、冷字形增量补丁路径由像素测试断言（`atlasPatchCount > 0`）。
  - P2：`HoverSpanCache` 同链接横向移动命中、plain-stop 零 miss；`updateHover` 同链接移动
    不触发刷新；RowCache Tier2 滚动复用实例 y 平移后与无缓存帧逐字段一致。
  - RowCache 稳态 Tier0 零重建、全屏新快照走 Miss/rebuild、hover 缓存稳态命中。
- **计时项（report-only）**：`--iterations N` 控制采样；JSON（`version: 2`）含每个场景的
  `timing{p50_ns,p95_ns,mean_ns}`、`instances{bg,glyph,cursor_tint,overlay_bg,overlay_glyph,
  total,grid_instances,overlay_instances,total_vertices,bg_quad_area_ratio,frame_bytes,grid_bands}`、
  `row_cache{...bytes}`、`structure{...}`、`memory{rss_bytes}`。
- 场景覆盖：24×80 / 24×200 / 50×200 / 60×200（4K@2x 等效）warm；满格 ASCII 60×200 4K full redraw；
  TUI 50×200 full redraw；emoji/ZWJ 24×80 warm+full redraw；冷 atlas shaping；
  snapshot 提取（VtCore feed+buildSnapshot）；长行/中文前缀 hover span & cache、plain-stop 拒绝；
  节点整帧/单行/全行/overlay-only/hover-only/noop 同步。

### 1.2 GPU 层：`render_test --bench`（report-only / nightly）

复用现有 `render_test` 的 `GlHarness`（`QQuickRenderControl` + OpenGL 离屏 FBO，cocoa 隐藏窗，
不弹窗）。`--bench` 跳过测试用例，循环 `polishItems → beginFrame → sync → render → endFrame →
glFinish` 测完整帧（CPU 建帧/几何同步 + GPU 提交/片元完成）。

```sh
QT_QPA_PLATFORM=cocoa ./build/render_test --dpr 2 --bench --bench-iterations 15 \
    --json /tmp/render-bench.json
# 或
make perf-terminal-render   # 写 build/render-bench.json
```

场景：`idle`、`single_line_output`（PTY cat 逐行回显）、`overlay_hover_switch`、
`overlay_preedit_toggle`、`full_redraw_800x480`、`full_redraw_4k_dpr2`（1920×1080 逻辑 × DPR2
= 3840×2160 设备像素，238×60 网格，全格 SGR 背景+前景）。JSON 含每个场景 `profile`
（末帧 `TerminalItem::FrameProfile`）与 `frame` 实例/行带统计；`failed` 仅表示夹具未就绪，
不是性能阈值。

### 1.3 端到端 PTY 层：`terminal_e2e_bench`（report-only / nightly）

真实 PTY + `/bin/sh` 夹具，headless GUI 线程消费快照并走 `buildTerminalFrame` +
`TerminalRowCache`（与 TerminalItem 同源建帧路径，不含 GPU 上屏）。每场景独立 ownerKey，
临时目录隔离 cwd。

```sh
QT_QPA_PLATFORM=offscreen ./build/terminal_e2e_bench --iterations 5 --duration-ms 1500 \
    --json /tmp/e2e-bench.json
# 或
make perf-terminal-e2e   # 写 build/e2e-bench.json
```

场景：`startup`（spawn → shell 首帧；分列 `atlas_warm_cold_ns` / `atlas_warm_cached_ns`）、
`throughput_yes`（`yes` 持续输出，MB/s、fps、CPU%、RSS、建帧耗时）、`throughput_cat`（4MB 文件
cat）、`fullscreen_tui`（`exec sh fixtures/fullscreen_tui.sh` + 每 16ms 直接向 PTY 子进程发
SIGWINCH 触发真实满屏重绘，绕开 100ms PaneSizing debounce/resize；记录 `sigwinch_sent`）、
`input_latency_under_flood`（后台约 2000 行/s 输出 + 前台 cat；写标记 → PTY 回显 → 快照 →
建帧就绪 p50/p95，不用 rawOutput tap 避免观测本身改变路径）。

## 2. 优化交付

### 2.1 P0（提交 ff0f2a9e）
- 背景/字形分流：`bgInstances` / `glyphInstances`；默认底色格不再产背景 quad（整幅 backdrop
  铺底），纯背景/装饰不进字形趟，同一实例不再双节点展开/上传（总顶点 -50%，默认底 overdraw
  100% → 0）。
- overlay 独立节点：`cursorTintInstances` / `overlayBgInstances` / `overlayGlyphInstances`；
  六节点提交序 `backdrop → bg → cursorTint → glyph → overlayBg → overlayGlyph`；block 光标
  42% 混色改独立半透明层（`terminal_tint.frag`），光标闪烁/hover/marks/preedit 不重建主网格。

### 2.2 P1：按行带局部几何（本轮）
- `TerminalFrameData::kGridBandRows = 8`：主网格实例仍按行连续存放于 `bgInstances` /
  `glyphInstances`，`gridBands` 记录每带区间与内容指纹；`gridSignature` 由基础样式 hash +
  各带 hash（行身份/内容 hash；find 高亮混入最后一带）汇总。
- `TerminalFrameNode` 为每个行带维护独立 bg/glyph `QSGGeometryNode`（各自材质实例），按带
  比对签名，只重建签名变化的带；行数变化时重建带节点集合。overlay 仍独立于主网格。
- RowCache `CachedRow` 记录 `builtRow`；Tier2/3 换槽位复用时按行差平移实例 y（修复滚动
  复用坐标错位），同槽位 Tier0/Tier1 保持直接追加热路径。

### 2.3 P1：GlyphAtlas 预热、缓存与增量纹理上传（本轮）
- `warmCommonGlyphs()`：启动预热 ASCII 可打印字符（常规体）+ box-drawing U+2500..257F；
  首次冷启动成本主要是 Qt/CoreText 字体引擎初始化（约 60ms，独立计时），预热字形本身约
  数 ms；进程内缓存预热快照（同字体/DPR 的后续 sheet 直接拷贝槽位，约 0.1–0.2ms）。
- `GlyphAtlas::Stats`：冷字形 miss / shaping+光栅化墙钟累计，供 FrameProfile 与 cold-atlas
  基准使用。`rasterize()` 直接裁剪绘制进 atlas 槽位，省去每字形临时 QImage + 二次 drawImage。
- **增量纹理上传**：`TerminalItem` 首帧/重配/扩容/脏区过多时下发整幅 `QImage`；其余版本变化
  调 `takeDirtyRegions()` 裁剪脏子图，经 `TerminalFrameNode` 在
  `TerminalGlyphShader::updateSampledImage` 里用公共 `QRhiResourceUpdateBatch::uploadTexture`
  上传子区域（不触碰 GuiPrivate，不整幅 `createTextureFromImage`）。像素测试用冷 CJK preedit
  历（“中a”）验证补丁真实落到 GPU 纹理且首帧后 `atlasFullSnapshot == false`。
- `TerminalItem::rebuildFrame` 仍先释放上帧 atlas 位图引用，避免 QImage 写时复制。
- **ASCII 零分配快路径**：`GlyphAtlas::asciiGlyph(c,bold,italic)` 按 `[bold][italic][char]` 槽位表直接返回（首次触碰回填，configure/evict 清表）；`TerminalRenderer` 对单字符可打印 ASCII 免 `cellString`/`QString`/哈希查找，ASCII 空格直接 `noGlyph`。4K dense 满屏字形门禁 `glyph == cols*rows`（12000）。

### 2.4 GUI 线程建帧剖析与帧预算（本轮）
- `TerminalItem::FrameProfile`（`frameProfile()`）：`totalNs` / `snapshotNs` / `buildNs` /
  `atlasRasterNs` / `atlasMisses` / `rowCacheRebuilds` / `budgetNs` / `overBudget` /
  `atlasFullSnapshot` / `atlasPatchCount` / `frames` / `overBudgetFrames`；
  `kFrameBudgetNs = 4ms`（GUI 建帧预算），超预算时计入 `overBudgetFrames`，并在
  `STEER_TERMINAL_TRACE=1` 时打印诊断日志（当前未限流，仅诊断用）。
- 渲染基准/端到端 JSON 均带 `profile`，可直接看建帧、冷 shaping、行缓存重建占比。

### 2.5 P1：VtCore/RenderExtract snapshot 抽取快路径（本轮）
- `RenderExtract::extractRow`：对无 grapheme/styling/hyperlink 的纯文本行，用 `ghostty_row_get_multi` 一次取行标志 + `GHOSTTY_RENDER_STATE_ROW_DATA_CELLS_RAW`（`GhosttyCellsView` 整行 view）+ 每格一次 `ghostty_cell_get_multi`（codepoint/wide/content_tag），免去逐格多次 FFI 颜色/样式/簇缓冲查询；遇 styled/grapheme/hyperlink/bg-color-tag 格子自动清 scratch 回退原通用抽取，语义/哈希/选区 span 与原路径一致。
- 基准 80×24 滚动单行 snapshot 提取 457 µs → **343 µs（-25%）**；常规划分（feed 0.54 µs + build 343 µs）。

### 2.6 P2：hover 热路径与 RowCache 滚动修正（本轮）
- `HoverSpanCache`：key 改为逻辑行链（cols/rowCount/firstRow + 128-bit 行 hash），零堆分配；
  同一链接内横向移动命中已缓存 run；移除每次查询复制 `Slot/vector` 的 `m_lastSlot`。
- `TerminalItem::updateHover`：非 OSC8 的 plain-stop 格先做 `cellIsPlainStop` 廉价拒绝（不构造
  key/不扫逻辑行）；`changed` 去掉 `m_hoverCol/m_hoverRow`，同一链接内移动不触发 `refresh()`；
  只有 runs/follow 变化才刷帧。`TerminalLinks` 相关回归（非 ASCII 前缀/中文前缀列映射等）保持。

## 3. 实测结果

证据文件：`docs/evidence/terminal-bench-p0-before.json`（P0 前旧数据流）、
`docs/evidence/terminal-bench-p0-after.json`（P0 后旧版 bench）、
`docs/evidence/terminal-bench.json`（本轮 P1/P2 后完整 v2）、
`docs/evidence/render-bench.json`、`docs/evidence/e2e-bench.json`。

### 3.1 `terminal_bench`（report-only p50；96 checks 全绿）

| 场景 | p50 | 备注 |
|---|---:|---|
| warm ASCII 24×80 | 23.2 µs | bg=0 / glyph=960 / overlay=1 |
| warm ASCII 50×200 | 41.0 µs | bg=0 / glyph=1975，7 行带 |
| warm ASCII 24×200 | 23.0 µs | |
| warm ASCII 60×200（4K@2x 等效） | 49.6 µs | 8 行带 |
| warm dense ASCII 60×200（12000 字形） | 142.1 µs | bg=0 |
| warm CJK 50×200 | 41.7 µs | bg=0 / glyph=1848 |
| warm emoji/ZWJ 24×80 | 14.3 µs | 216 字形（宽字符簇） |
| full redraw ASCII 50×200 | 1.31 ms | 行缓存全 miss（ASCII 快路径后由 3.15 ms 降） |
| full redraw TUI 50×200 | 2.04 ms | bg=116 / glyph=1848 |
| full redraw emoji 24×80 | 217 µs | |
| full redraw dense 4K 60×200 | 3.10 ms | ASCII 快路径后由 8.39 ms 降至预算内（首测 2.75 ms） |
| hover cache ASCII 80 / 长行 200 / 中文前缀 | 0.33 µs | 稳态 hit；同链接移动不 miss |
| hover span ASCII 80 / 长行 200 / 中文前缀 | 3.1 / 1.0 / 22.4 µs | UTF-8 逻辑行拼接较慢 |
| plain-stop reject | 42 ns | |
| snapshot 提取（VtCore feed+buildSnapshot 80×24） | 343 µs | worker 路径（feed 0.54 µs + build 343 µs；纯文本快路径 -25%） |
| cold atlas shaping（dense 80×24，80 miss） | 1.32 ms | raster 0.75 ms（57.0% 占比；绝对冷建帧已降） |
| 节点单行变更同步（120×40，5 带） | 12.3 µs | 仅重建 1 个行带（bandRebuilds 244） |
| 节点全行变更同步（120×40，5 带） | 61.8 µs | 重建全部 5 带（bandRebuilds 1200） |
| 节点 overlay-only / hover-only | 0.29 / 0.29 µs | gridBuilds 恒为 1 |
| 节点 noop | 0.08 µs | |
| 进程峰值 RSS（基准结束） | 89 MB | `ru_maxrss`，`memory.rss_bytes` |

P0 前后记录（历史证据）：50×200 默认屏总顶点展开/上传 23712 → 11856（-50%），默认底色
背景 quad overdraw 100% → 0%；overlay-only 从整帧重建降到 0.17–0.25 µs。本轮追加后，
单行变更节点同步比全行变更快约 **5.1×**，overlay-only 仍保持亚微秒。

### 3.2 GPU 渲染基准（`render_test --bench --dpr 2`，1600×960 / 3840×2160 离屏）

| 场景 | p50 | p95 | 说明 |
|---|---:|---:|---|
| idle | 0.68 ms | 0.76 ms | 干净场景图无重建，读回/提交噪声 |
| single_line_output | 0.88 ms | 2.07 ms | PTY 单行 → 建帧 + sync + GPU |
| overlay_hover_switch | 0.48 ms | 2.39 ms | 两个链接间切换，overlay-only |
| overlay_preedit_toggle | 0.70 ms | 0.82 ms | preedit 实体+字形 overlay |
| full_redraw_800x480 | 1.14 ms | 2.75 ms | 2548 字形 + 2548 背景实例 |
| full_redraw_4k_dpr2 | 3.22 ms | 12.4 ms | 3840×2160，238×60，14280 字形+背景实例 |

GPU p50 均为个位数毫秒（4K@DPR2 2.5ms）；p95 受 PTY 批量投递/系统调度/离屏 GL 抖动影响大，
按约定仅作趋势观察，不作为门禁。

### 3.3 端到端 PTY 基准（`terminal_e2e_bench`）

| 指标 | 结果 |
|---|---:|
| atlas 预热冷启动 / 进程内 warm cache | 60.6 ms / 0.15 ms |
| spawn → shell 首帧 p50 / p95 | 7.94 ms / 8.60 ms |
| `yes` 吞吐 / 帧率 / 建帧 p50 / CPU / 进程峰值 RSS | 106.1 MB/s / 32.7 fps / 0.56 ms / 246% / 122 MB |
| `cat` 4MB 文件 / 建帧 p50 / CPU / 进程峰值 RSS | 3.23 MB in 41.1 MB/s（8 帧，走合并）/ 0.80 ms / 188% / 129 MB |
| `fullscreen_tui.sh`（91 次 SIGWINCH 重绘） | **91 帧 / 60.6 fps** / 建帧 p50 **46.7 µs** / CPU 14% / 峰值 RSS 129 MB |
| 后台洪泛下输入：PTY 回显 p50 / p95 | 2.50 ms / 3.89 ms |
| 后台洪泛下输入：帧就绪 p50 / p95 | 2.58 ms / 4.05 ms |

> 端到端为 report-only，且受并发构建/后台负载影响明显：ASCII 快路径空载复测时 `yes` 建帧 p50 曾降至 **0.53 ms**（约 2.4× 加速）、回显/帧就绪 p50 约 2.3–2.8 ms；上表为写入证据文件的最新一次运行（有并发负载）。

### 3.4 评估结论（是否把 shaping/字素分析移出 GUI 线程）

- 典型交互路径建帧远低于 4ms 预算：24×80 warm ~22 µs、50×200 warm ~41 µs、4K@2x 60×200
  warm ~50 µs；光标/hover/marks/preedit 只重建 overlay 几何（节点同步 0.29 µs）。
- ASCII 零分配快路径后，4K dense 全屏缓存 miss 重建由 8.39 ms 降至 **2.75–3.10 ms（~2.7–3.0×）**，
  已回到 4ms 预算内；ASCII 50×200 全屏重绘 3.15 ms → 1.31 ms；cold atlas dense 2.04 ms → 1.32 ms
  （绝对 shaping/raster 约 0.75 ms，占比变为 57%，但整帧仍远低于预算）。e2e 同代码空载 `yes` 建帧
  1.30 ms → 0.53 ms。当前仍无需迁出 shaping；剩余缺口是横向对照、真机 Metal input-to-photon 与长稳压测。
- VtCore snapshot 提取 0.46 ms/次在 worker 线程完成，不是 GUI 建帧瓶颈。
- 结论：当前不需要把 shaping/字形光栅化迁出 GUI 线程；已保留 `FrameProfile` 预算与冷 shaping
  占比观测，后续若 4K 全屏 TUI 持续 >60fps 成为硬需求，优先做行缓存命中优化/并行 shaping
  预热，再评估跨线程字形缓存。hover 热路径优化后链接内移动不刷帧、缓存查询 0.33 µs；
  RowCache Tier2 滚动复用实例 y 已修正（结构门禁 `cached_equals_fresh`）。

## 4. 复跑与验收

```sh
QT_ROOT_DIR=/opt/homebrew cmake --preset macos
cmake --build build --target terminal_bench render_test terminal_e2e_bench terminal_ui_test Steer
make perf-terminal           # 结构门禁 96 checks + JSON 计时
make perf-terminal-render    # GPU report-only（cocoa 隐藏窗）
make perf-terminal-e2e       # 端到端 report-only（真实 PTY/shell）
QT_QPA_PLATFORM=offscreen ./build/terminal_ui_test
QT_QPA_PLATFORM=cocoa ./build/render_test --dpr 1
QT_QPA_PLATFORM=cocoa ./build/render_test --dpr 2
QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_TERMINAL_SHEET=1 ./build/Steer.app/Contents/MacOS/Steer
QT_QPA_PLATFORM=offscreen QT_QUICK_BACKEND=software STEER_SELFTEST=1 STEER_SELFTEST_TERMINAL_SHEET=1 ./build/Steer.app/Contents/MacOS/Steer
```

性能改动不改变交互语义；目视验收在合并后重建应用并重启（旧进程不热替换），打开终端运行
`top`/`opencode` 等全屏 TUI 观察光标闪烁、选区、鼠标划过链接下划线、IME 组合与快速滚动。

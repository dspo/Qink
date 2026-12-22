# QuickIdea / QuickMirror 性能基线（2026-12-22）

> 口径：**确定性正确性/结构检查进 ctest 硬门禁**（`quickmirror_bench_gate`）；
> **计时全部 report-only 出 JSON**（跨机器/负载敏感，不做 CI 毫秒阈值）。
> 本页记录优化前基线与后续每个优化 MR 的对比方法。状态：已确认（基线代码
> `30522c93`，MacBook Pro M2 Max / 64 GB / macOS 27.2.1 / Qt 6.12.1，2026-12-22
> 实测）。本次运行原始 JSON 存档：
> `docs/evidence/quickmirror-bench-baseline.json`、
> `docs/evidence/quickmirror-render-bench-baseline.json`、
> `docs/evidence/quickidea-bench-baseline.json`。

## 0. 基线设施

| 设施 | 位置 | 状态 / 限制 |
| --- | --- | --- |
| 完整帧渲染 / 输入→帧延迟基准：p50/p75/p90/p95/p99/p99.9/max、延迟分布桶（0–1/1–2/2–4/4–8/8–16/16–33/33–100/100ms+）、每帧合并事件数、8.33ms（120fps）/16.67ms（60fps）帧预算超支、渲染非空像素校验 | `tests/editor/quickmirror_render_bench.cpp` | ✅ `QQuickRenderControl + OpenGL` 离屏真实场景图管线（含 `glFinish`）与真实 `QKeyEvent`/`QWheelEvent`；不含真机显示器 vsync/OS 输入/应用内常驻遥测 |
| 编辑器 workload：多光标输入 1k/10k（`--huge` 或 `STEER_BENCH_HUGE=1` 追加 100k）、单行 4000 字符、10k 行普通/高亮 marks/本地语法移动、wheel 滚动、键入 | `tests/editor/quickmirror_render_bench.cpp` | ✅ 多光标每帧 3 事件（键入 `hello world` + Backspace×2）；删除语义为简化版 |
| CPU 切片基准：setText、键入、marks、滚动、`flushSyntax`、`text()` 拷贝、marks 应用、`rope_ops_100k`、`display_map_20k`；`--gate` 13 项确定性断言（ctest） | `tests/editor/quickmirror_bench.cpp` | ✅；frame 阶段经 `debugVisibleFormats()` + `debugDecorationRects()` 回读，含 QVariant 开销 |
| QuickIdea 控制层基准：真实 `QuickIdeaController` + fake sidecar 的每键同步成本；`completion_filter_10k`（setItems + 前缀过滤）；`markdown_parse_250k` | `tests/quickidea/quickidea_bench.cpp` | ✅；同步循环内不泵事件循环，不含 sidecar 异步/自动保存等定时器 |
| 基线保存/对比：`script/perf-compare.py <base.json> <cand.json>` 输出 scenario×phase 的 p50/p95 与 Δ%；`.perf-runs/` 存档；`make perf-quickidea-compare BASE=… CAND=…` | `script/perf-compare.py`、`Makefile` | ✅ report-only；新增/缺失场景如实标注 |
| 尚未覆盖 | — | ⚠️ 真机显示器 vsync/OS 输入/应用内常驻延迟直方图与 telemetry（delta）；应用内帧日志；按刷新率帧时长遥测（missed refresh/work%/draw 桶）；硬件计数（instructions/cycles/allocations 等）；DisplayMap tab/fold 映射与逐 chunk 高亮基准；Markdown QML 整帧预览渲染；补全模糊 ranking 多查询矩阵；单测级性能对比工具（由 ctest gate + JSON 基准替代） |

## 1. 工具与运行方式

- **`quickmirror_bench`**：headless CPU 切片基准 + `--gate` 结构门禁
  （`ctest -R quickmirror_bench_gate`）。
- **`quickmirror_render_bench`**：完整帧渲染与输入→帧延迟基准（默认
  `QT_SCALE_FACTOR=1`、1200×800；macOS 程序内默认 `QT_QPA_PLATFORM=cocoa`，
  不弹窗；`--huge`/`STEER_BENCH_HUGE=1` 追加 100k 多光标场景）。
- **`quickidea_bench`**：`QuickIdeaController` + fake sidecar 每键同步成本及
  completion/markdown 微基准。
- **`script/perf-compare.py`**：跨运行基线对比。

```sh
# CPU 切片 + 控制器基准（offscreen）
make perf-quickidea
# 完整帧渲染 / 输入→帧延迟（离屏 GL，不弹窗）
make perf-quickidea-render
# 确定性门禁
ctest --test-dir build -R quickmirror_bench_gate --output-on-failure

# 基线保存与对比
mkdir -p .perf-runs
cp build/quickmirror-bench.json .perf-runs/before.quickmirror.json
cp build/quickmirror-render-bench.json .perf-runs/before.render.json
# ... 修改后重跑 make perf-quickidea perf-quickidea-render ...
python3 script/perf-compare.py .perf-runs/before.render.json build/quickmirror-render-bench.json
# 或：make perf-quickidea-compare BASE=.perf-runs/before.render.json CAND=build/quickmirror-render-bench.json
```

## 2. 口径与限制

- `quickmirror_render_bench` 是 headless 完整帧渲染：QQuickRenderControl +
  OpenGL 离屏纹理，每帧 polish → beginFrame → sync（`updatePaintNode`）→
  render → endFrame → `glFinish`（含 GPU 提交与完成）；输入经真实
  `QKeyEvent`/`QWheelEvent` 投递到 `EditorView`。`input_to_frame` 是
  dispatch→`glFinish` 的完整管线延迟，不是显示器上屏延迟；`budget_*` 是
  合成帧预算超支统计，不代表真实掉帧。
- `quickmirror_render_bench` 视口 1200×800、`QT_SCALE_FACTOR=1`；offscreen
  系统字体回退 `Monospace`（无 JetBrains Mono），字形度量与真实应用略有差异。
  不包含 sidecar 异步、IME、自动保存/高亮定时器、QML 绑定。
- 多光标场景简化：每行一个光标，每帧 3 个输入事件（键入 `hello world` + 两次
  Backspace），events_per_frame=3；`--huge` 的 100k 场景默认不跑。
- `quickmirror_bench` 的 `frame` 阶段经 `debugVisibleFormats()` +
  `debugDecorationRects()` 回读，含 QVariant/QVariantMap 组装开销（因此 mark
  场景数值高于 render bench 完整帧的实际帧时间）；CPU 切片用于定位与回归，
  对外“跟手”指标以 `quickmirror_render_bench` 的 `input_to_frame` 为准。
- 合成文档：`int value_NNNNNN = N + N;`，10k 行 ≈ 318 KB，100k 行 ≈ 3.4 MB；
  marks 每行 6 条 `Foreground`（10k 行 6 万、100k 行 60 万），模拟 sidecar
  `doc_highlights` 落成 `MarkDecoration` 的量级；fake sidecar 仅返回 2 条 span。
- 计时为单机 report-only；p50/p95 为样本线性插值分位（样本少，仅供同机对比）。
  进程 RSS：quickmirror 324MB / render 309MB / quickidea 558MB（随场景累积，不
  作门禁）。

## 3. 基线数据（基线代码 `30522c93`）

### 3.1 完整帧渲染 / 输入→帧延迟（`quickmirror_render_bench`）

| 场景 | 输入事件 | 输入→帧 p50 / p95 / p99 / max (ms) | 延迟分档 | >8.33ms / >16.67ms |
| --- | ---: | --- | --- | --- |
| `render_typing_10k_plain` | 6 | 2.01 / 2.46 / 2.56 / 2.59 | 1–2ms×2, 2–4ms×4（0–4ms excellent） | 0/6, 0/6 |
| `render_move_10k_plain` | 6 | 1.27 / 1.48 / 1.48 / 1.49 | 1–2ms×6（excellent） | 0/6, 0/6 |
| `render_move_10k_highlighted_marks`（60k marks） | 4 | 14.21 / 14.42 / 14.44 / 14.45 | 8–16ms×4（60fps 档） | 4/4, 0/4 |
| `render_move_10k_highlighted_syntax`（本地 tree-sitter） | 4 | 2.56 / 2.72 / 2.74 / 2.74 | 2–4ms×4（excellent） | 0/4, 0/4 |
| `render_scroll_10k_marks_60k`（wheel） | 4 | 14.91 / 15.19 / 15.22 / 15.23 | 8–16ms×4（60fps 档） | 4/4, 0/4 |
| `render_multi_cursor_input_1k`（3 事件/帧） | 12 | 83.81 / 107.50 / 110.42 / 111.15 | 33–100ms×10, 100ms+×2 | 12/12, 12/12 |
| `render_multi_cursor_input_10k`（3 事件/帧） | 6 | 1416.60 / 1710.89 / 1722.97 / 1725.99 | 100ms+×6（sluggish） | 6/6, 6/6 |
| `open_long_line_1000`（4000 字符；无输入事件） | — | setText 1.49 / 1.58；首帧 3.40 / 3.57 | — | — |

### 3.2 CPU 切片（`quickmirror_bench`）

| 场景 | 阶段 | p50 (ms) | p95 (ms) |
| --- | --- | ---: | ---: |
| `set_text_10k` / `set_text_100k` | set_text | 150.38 / 1505.22 | 150.92 / 1521.70 |
| `typing_10k_plain` / `typing_100k_plain` | total | 0.93 / 0.90 | 1.15 / 1.01 |
| `typing_10k_marks_60k` | frame / total | 24.65 / 25.28 | 25.28 / 25.90 |
| `typing_100k_marks_600k` | frame / total | 205.31 / 208.63 | 206.77 / 210.17 |
| `scroll_10k_marks_60k` | frame / total | 21.66 / 21.91 | 23.26 / 23.53 |
| `flush_syntax_100k` | flush_syntax | 450.12 | 459.05 |
| `text_copy_100k` | copy | 7.34 | 7.52 |
| `marks_apply_10k_60k` | apply | 7.52 | 7.65 |
| `rope_ops_100k` | insert / lineAt×100 / slice1k | 0.02 / 0.03 / 0.00 | 0.04 / 0.04 / 0.00 |
| `display_map_20k` | measure_range / queries×1000 | 210.52 / 12.59 | 212.07 / 12.68 |

### 3.3 QuickIdeaController 与配套（`quickidea_bench`）

| 场景 | 阶段 | p50 (ms) | p95 (ms) |
| --- | --- | ---: | ---: |
| `quickidea_typing_10k` | edit / frame / total | 7.88 / 0.89 / 8.88 | 8.26 / 1.11 / 9.17 |
| `quickidea_typing_100k` | edit / frame / total | 78.27 / 0.94 / 79.22 | 79.63 / 1.01 / 80.54 |
| `completion_filter_10k` | set_items / filter | 24.69 / 0.76 | 24.98 / 0.80 |
| `markdown_parse_250k` | parse_markdown | 22.05 | 22.55 |

## 4. 基线解读

1. **裸 EditorView 的完整帧路径在常规场景下已落在 0–4ms 优秀档**：普通键入
   `input→frame` 2.01ms p50（2.46ms p95，0/6 超 8.33ms），上下移动 1.27ms
   （1.48ms p95）；完整帧（含 QSGTextNode 几何/GPU 提交/glFinish）无 120Hz
   超支。普通渲染不是首要瓶颈。
2. **高亮 marks 全表扫描在真实帧里同样是 120Hz 杀手**：10k 行 + 6 万 marks
   移动帧 14.21ms、滚动 14.91ms（8–16ms 60fps 档，100% 超 8.33ms）；而本地
   tree-sitter 高亮路径只有 2.56ms（2–4ms 优秀档）。QuickIdea 采用 sidecar
   全文件 Foreground marks 注入，必须做行索引/仅可见范围，否则达不到 120Hz。
3. **多光标输入是当前最大的跟手缺陷**：1k 光标 `input→frame` 83.81ms p50 /
   107.50ms p95（12/12 超预算，33–100ms×10 + 100ms+×2），10k 光标 1416.60ms p50 /
   1710.89ms p95（100ms+ 全超）。多光标 1k/10k/100k 规模是首要修复项。
4. **QuickIdea 控制层每键同步成本大于 EditorView 完整帧本身**：10k 行 8.88ms
   （60fps 档）、100k 行 79.22ms（33–100ms 档），而完整帧普通键入仅 ~2ms；
   `text()` 全文拷贝单次 7.34ms 且每键多次调用。这是“打字发涩”的主因。
5. **打开/切换、语法增量、DisplayMap 测量是停顿尖峰**：`setText` 100k 1.505s
   （10k 150ms）；`flushSyntax` 单次 450ms（即使语法高亮已关仍跑）；20k 行
   DisplayMap 全量 measure 210ms；`marks_apply` 6 万 marks 7.52ms。
6. `completion_filter_10k` 过滤本身 0.76ms 可接受，但 `setItems` 24.69ms 应
   移出每键路径；Markdown 250KB 解析 22.05ms 应节流/后台化；Text rope 操作
   很快（replace 0.02ms、100 次 lineAt 0.03ms），不是瓶颈。

## 5. 验收目标与未覆盖项

后续优化 MR 用 `script/perf-compare.py` 输出 before/after 同机对比表，并保持
`quickmirror_bench_gate` 全绿。目标：

- `render_typing_10k_plain` / `render_move_10k_plain`：`input_to_frame` p95 ≤
  8.33ms（当前已满足：2.46 / 1.48ms），不得回退。
- `render_move_10k_highlighted_marks`、`render_scroll_10k_marks_60k`：p95 ≤
  8.33ms（当前 14.42 / 15.19ms）。
- `render_multi_cursor_input_1k` p95 ≤ 8.33ms、10k ≤ 16.67ms（当前 107.50 /
  1710.89ms）。
- `quickidea_typing_100k` total p95 ≤ 8.33ms（当前 80.54ms），10k ≤ 4ms（当前
  9.17ms）。
- `set_text_100k` ≤ 100ms（当前 1505ms）；`flush_syntax_100k` 不再阻塞 GUI
  （当前 450ms）；`display_map_20k` 全量 measure 不得在主线程整段执行（当前
  210ms）；`marks_apply_10k_60k` ≤ 1ms；`completion set_items` 移出热路径。

**尚未覆盖的基线项（如实记录）**：

- 真实显示器 vsync / OS 输入队列 / 应用内常驻延迟直方图 dump 与 telemetry delta
  （当前 render bench 为 headless 完整帧 + 合成真实 Qt 事件，不含上屏与真实
  IME/sidecar 异步）。
- 应用内帧日志 + 版本 histogram 对比。
- 真机帧时长遥测（按刷新率 missed_refreshes/work_pct/draw_ms 桶）。
- 硬件计数（instructions/cycles/allocs/cache misses 等）。
- display_map 的 tab/fold 映射、highlighted chunks 逐项基准；Markdown QML 整帧
  预览渲染；completion 模糊 ranking 多查询矩阵；单测级性能对比工具（技术栈
  无直接等价，N/A）。

## 6. MR1 进展（同机改前/改后，2026-12-22）

> 范围：QuickIdea 控制层每键热路径去整篇文本拷贝与重复信号。
> 实现：`EditorView` 新增 O(log N)/行级查询 API（`documentLength` /
> `lineColAt` / `lineTextAt` / `wordPrefixAt` / `offsetForPosition`，均走 rope）
> 与 `adoptTransaction` 真值门控信号；QuickIdea 控制层 `doc.text` 改为低频点
> 懒物化、每键不再 `view->text()`；`updateCursorText` 改为状态缓存去重 +
> `lineColAt` 不再扫描全文；`syncCompletionContext` 及 Completion/Hover/
> EditorAssist/Navigation/Insight 改用轻量 `DocumentContext`（docId/path/
> cursor/内容版本 + 按需查询回调），不再持有/比较整篇 QString；语法定时器
> 改为内容/文档变化触发（光标/选区移动不重启）；`openDocumentsChanged` /
> `activeDocumentChanged` 逐键只在 dirty/版本等真实变化时发出。

### 6.1 命令与验收

```sh
# 改前 / 改后同命令、同机
QT_QPA_PLATFORM=offscreen ./build/quickidea_bench --json .perf-runs/before.quickidea.json
QT_QPA_PLATFORM=offscreen ./build/quickidea_bench --json .perf-runs/after.quickidea.json
python3 script/perf-compare.py .perf-runs/before.quickidea.json .perf-runs/after.quickidea.json
QT_QPA_PLATFORM=offscreen ./build/quickmirror_bench --json .perf-runs/before.quickmirror.json
QT_QPA_PLATFORM=offscreen ./build/quickmirror_bench --json .perf-runs/after.quickmirror.json
./build/quickmirror_render_bench --iterations 8 --json .perf-runs/before.render8.json
./build/quickmirror_render_bench --iterations 8 --json .perf-runs/after.render8.json
python3 script/perf-compare.py .perf-runs/before.render8.json .perf-runs/after.render8.json
```

### 6.2 `quickidea_bench`（每键同步成本）

| 场景 | 阶段 | 改前 p50 / p95 (ms) | 改后 p50 / p95 (ms) | Δp50 / Δp95 |
| --- | --- | ---: | ---: | ---: |
| `quickidea_typing_10k` | edit | 7.745 / 7.905 | 0.199 / 0.334 | -97.4% / -95.8% |
| `quickidea_typing_10k` | frame | 0.867 / 0.977 | 0.815 / 0.851 | -6.0% / -12.9% |
| `quickidea_typing_10k` | total | 8.659 / 8.807 | 1.017 / 1.173 | -88.3% / -86.7% |
| `quickidea_typing_100k` | edit | 77.615 / 87.916 | 0.243 / 0.260 | -99.7% / -99.7% |
| `quickidea_typing_100k` | frame | 0.940 / 1.008 | 0.865 / 0.887 | -8.0% / -12.0% |
| `quickidea_typing_100k` | total | 78.550 / 88.889 | 1.115 / 1.134 | -98.6% / -98.7% |

- 验收：`quickidea_typing_10k` total p95 **1.173ms ≤ 4ms**；
  `quickidea_typing_100k` total p95 **1.134ms ≤ 8.33ms**（edit p95 87.916 →
  0.260ms）。每键不再调用 `EditorView::text()` 整篇拷贝，edit 阶段与
  10k/100k 文档规模基本脱钩。

### 6.3 `quickmirror_render_bench`（完整帧 / 输入→帧；`--iterations 8` 同机）

| 场景 | 阶段 | 改前 p50 / p95 (ms) | 改后 p50 / p95 (ms) | 超 8.33ms（改前→改后） |
| --- | --- | ---: | ---: | --- |
| `render_typing_10k_plain` | frame | 1.974 / 2.760 | 2.072 / 2.400 | — |
| `render_typing_10k_plain` | input_to_frame | 2.230 / 3.041 | 2.327 / 2.758 | 0/8 → 0/8 |
| `render_move_10k_plain` | frame | 1.400 / 2.248 | 1.358 / 1.973 | — |
| `render_move_10k_plain` | input_to_frame | 1.491 / 2.351 | 1.449 / 2.105 | 0/8 → 0/8 |

- 普通键入/移动 p95 均不回退（键入 p95 3.041 → 2.758ms；移动 p95 2.351 →
  2.105ms），仍在 0–4ms 档、0/8 超 8.33ms。

### 6.4 回归与门禁

- `quickmirror_bench --gate` 13/13 通过；同机 `typing_10k_plain` /
  `typing_100k_plain` total p50/p95 为 0.864/0.987 → 0.882/0.981ms、
  0.942/1.009 → 0.953/1.046ms（噪声范围内）；marks/flush_syntax/set_text
  等路径本轮未改，留待 MR2/MR3。
- `ctest --test-dir build -R "quickmirror_editor_test|quickmirror_bench_gate|
  quickidea_editor_layout|quickidea_server|quickidea_navigation"` 5/5 通过
  （含新增 `EditorView` 查询 API 与条件信号单测）。
- QuickIdea selftest（`STEER_SELFTEST=1 STEER_SELFTEST_QUICKIDEA=1
  QT_QPA_PLATFORM=offscreen ./build/Steer.app/Contents/MacOS/Steer`）全绿，
  覆盖真实 sidecar 端到端与 fake server 失败/重命名/冲突路径。
- C++ 与 QML 门禁：`script/lint-cpp.sh`、`script/check-cpp-boundaries.py`、
  `script/check-thinking-boundary.sh`、`script/check-host-boundary.sh`、
  `script/lint.sh`、`script/check-qml-js-hygiene.py` 全部通过。

## 7. MR2 进展（同机改前/改后，2026-12-22）

> 范围：marks 行/区间索引、每行格式缓存、`updatePaintNode` 脏标记、增量布局失效与测量复用。
> 实现：`EditorView` 增 `MarkLineIndex`（分块最大 to + 块级线段树，单 source 零拷贝/多 source 指针缓存，保留 source 优先级与稳定顺序）、`LineRenderCache`（每行 `QTextLayout*` + `FormatRange` 缓存与签名，定向失效）、`m_paintDirty`（文本/装饰/背景/光标节点分脏，光标独立节点更新）、`remapLineCachesForTransaction`（按 ChangeSet 行编辑区间增量失效与行号重映射）、`m_measureLayout` 复用与 `DisplayMap::invalidateLineRange`；新增 `debugCacheStats()` 探针与 60+ 项结构/正确性测试；未改 MR3/MR4/MR5 范围。

### 7.1 命令

```sh
# 改前 / 改后同命令、同机
QT_QPA_PLATFORM=offscreen ./build/quickmirror_bench --json .perf-runs/mr2-final.quickmirror.json
./build/quickmirror_render_bench --iterations 6 --json .perf-runs/mr2-final.render6.json
QT_QPA_PLATFORM=offscreen ./build/quickidea_bench --json .perf-runs/mr2-final.quickidea.json
python3 script/perf-compare.py .perf-runs/mr2-before.render6.json .perf-runs/mr2-final.render6.json
```

### 7.2 完整帧 / 输入→帧（`quickmirror_render_bench --iterations 6` 同机）

| 场景 | 阶段 | 改前 p50 / p95 (ms) | 改后 p50 / p95 (ms) | 超 8.33ms |
| --- | --- | ---: | ---: | --- |
| `render_typing_10k_plain` | frame | 1.893 / 3.242 | 1.185 / 1.576 | — |
| | input_to_frame | 2.106 / 3.575 | **1.359 / 1.864** | 0/6 → 0/6 |
| `render_move_10k_plain` | input_to_frame | 1.272 / 1.389 | **0.822 / 0.979** | 0/6 → 0/6 |
| `render_move_10k_highlighted_marks`（60k marks） | frame | 14.108 / 14.282 | 1.052 / 1.239 | — |
| | input_to_frame | 14.245 / 14.387 | **1.113 / 1.343** | 4/4 → 0/4 |
| `render_move_10k_highlighted_syntax` | input_to_frame | 2.722 / 3.441 | **0.754 / 0.958** | 0/4 → 0/4 |
| `render_scroll_10k_marks_60k` | frame | 15.190 / 15.274 | 2.804 / 3.062 | — |
| | input_to_frame | 15.265 / 15.369 | **2.876 / 3.153** | 4/4 → 0/4 |

- 验收：`render_move_10k_highlighted_marks` input→frame p95 14.387 → **1.343ms ≤ 8.33ms**；`render_scroll_10k_marks_60k` 15.369 → **3.153ms ≤ 8.33ms**；plain 键入/移动 p95 均大幅下降（0/6 超 8.33ms）。
- 多光标 `render_multi_cursor_input_1k/10k` input→frame p95 +1.3% / +1.2%（83.5/108.2 → 84.6/109.7ms；1419.6/1716.5 → 1427.8/1737.9ms），在噪声量级且属 MR4 范围，如实记录；未恶化普通编辑路径。

### 7.3 CPU 切片（`quickmirror_bench`）

| 场景/阶段 | 改前 p50 / p95 (ms) | 改后 p50 / p95 (ms) | Δp50 / Δp95 |
| --- | ---: | ---: | ---: |
| `typing_10k_marks_60k` frame | 24.945 / 25.493 | 1.708 / 1.775 | -93.2% / -93.0% |
| `typing_100k_marks_600k` frame | 206.170 / 208.682 | 1.692 / 1.712 | -99.2% / -99.2% |
| `scroll_10k_marks_60k` frame | 21.833 / 23.135 | 1.187 / 1.296 | -94.6% / -94.4% |
| `marks_apply_10k_60k` apply | 7.499 / 7.723 | 0.301 / 0.417 | -96.0% / -94.6% |
| `typing_10k_plain` total | 0.887 / 0.971 | 0.292 / 0.321 | -67.0% / -67.0% |
| `typing_100k_plain` total | 0.958 / 1.077 | 0.317 / 0.353 | -66.9% / -67.3% |
| `set_text_100k` | 1504.785 / 1504.828 | 1494.705 / 1500.158 | -0.7% / -0.3%（MR3） |
| `flush_syntax_100k` | 454.824 / 468.049 | 444.543 / 455.889 | -2.3% / -2.6%（MR3） |

- 验收：`typing_100k_marks_600k` frame p50/p95 **1.692 / 1.712ms ≤ 2ms**；`marks_apply_10k_60k` **0.301 / 0.417ms ≤ 1ms**；`typing_10k_marks_60k` 1.708/1.775ms。

### 7.4 QuickIdea 控制层（`quickidea_bench`）

| 场景/阶段 | 改前 p50 / p95 (ms) | 改后 p50 / p95 (ms) |
| --- | ---: | ---: |
| `quickidea_typing_10k` total | 1.019 / 1.153 | 0.417 / 0.434 |
| `quickidea_typing_100k` total | 1.098 / 1.254 | 0.469 / 0.475 |

- MR1 后已脱钩全文拷贝；MR2 的格式/布局/脏位缓存进一步降低每键完整帧成本，无回归。

### 7.5 回归与门禁

- `quickmirror_editor_test`：全量 PASS（新增 marks 行索引/跨行/优先级/多 source/四样式/清空/更新、格式缓存失效、inlay/widget 局部布局/测量、增量布局单行/换行/删行/多段/undo/redo、折叠、共享视图、多光标、DisplayMap 局部失效、`debugCacheStats` 结构断言）。
- `quickmirror_bench --gate`：13/13；`ctest -R "quickmirror_editor_test|quickmirror_bench_gate|quickidea_editor_layout|quickidea_server|quickidea_navigation"`：5/5。
- `script/lint-cpp.sh`（clang-format + clang-tidy）、`script/check-cpp-boundaries.py`、`script/check-thinking-boundary.sh`、`script/check-host-boundary.sh`、`script/check-qml-js-hygiene.py`、`script/lint.sh` 全部通过（`lint.sh` 在 rebase 到最新 main 后补齐同版 `Steer.qmltypes/qmldir` 复验）。

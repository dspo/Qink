# Terminal reference：Qt 表现层渲染详设（QSG 渲染器 / 快照消费 / overlay）

> 保留现有件：`TerminalItem`（QQuickItem，ItemHasContents/IME/焦点/DPR/padding/启动防线/FrameProfile）、`TerminalRenderer`（QSGMaterial 3 类 + qsb shader：backdrop / 主背景与行带 / block 光标混色 / 主字形与行带 / overlay 实体 / overlay 字形；子节点按行带数量动态展开）、`GlyphAtlas`（QTextLayout/QRawFont/HarfBuzz + QImage + LRU + 预热/脏子图/Stats）、`TerminalFont`（内嵌 JetBrains Mono）。
> 改动核心：**帧数据源从现有 `TerminalSession`(ghostty render state) 改为新的 `TerminalSession`(开放快照 `TerminalSnapshot`)**；按 opencode `features/terminal-surface/src/grid/*` 的语义补齐行缓存、矢量绘制、overlay、光标与滚动条等（UI 差距清单 P0/P1）。

## 1. 两相帧管线（保持现有纪律）

```
wake（worker 线程 → Qt queued）/ 闪烁定时器 / resize / DPR / theme / IME / selection / scroll / find
  → refresh()  [GUI]   （!isVisible() 直接返回；回到可见：ItemVisibleHasChanged 无条件补一帧）
  → polish()/updatePolish() [GUI]
       · 取 session->snapshot()（generation 变化才取；读走即允许 worker 发布下一张）
       · RowCache：按 (snap_gen, RowStyleSig, slot_rows) 命中；未命中已 shaping 的行 → 建行
       · 组装不可变帧：主网格 bg/glyph 实例（默认底色格只进字形趟）+ overlay 实例
         （block 光标混色层 / 实体叠加层 / preedit 字形层）+ 两组内容指纹 → TerminalFrameData
       · 同步光标闪烁计时器（blinking 且可见才跑）、updateInputMethod()
       · update()
  → updatePaintNode() [渲染线程，GUI 阻塞期]
       · setFrame(不可变帧, atlas 快照/脏补丁)：首帧/重配/扩容整幅建纹理；其余
         atlas 版本变化只把脏子图经 QRhi uploadTexture 增量写入既有纹理；
         gridSignature 变按行带指纹只重建变化带（P1）；overlaySignature 变只重建
         overlay 小节点（光标闪烁、hover 下划线、marks、preedit 不触碰主网格）
       · TerminalItem::rebuildFrame 记录 FrameProfile（总/建帧/atlas shaping/行缓存
         重建/帧预算 4ms；STEER_TERMINAL_TRACE=1 超预算告警）；不读快照/不碰
         GlyphAtlas/不启停 QTimer
```

- P0 分流（`TerminalFrameData`）：`bgInstances` 只含非默认背景格/选区/背景段/装饰线/find 高亮；`glyphInstances` 只含字形。默认底色格不再产背景 quad（整幅 backdrop 已铺底，消除整屏背景 overdraw），同一实例也不再被背景/字形两节点双份展开上传。
- P1 行带：按 `kGridBandRows=8` 行把主网格切带（`gridBands{bgStart,bgCount,glyphStart,glyphCount,signature}`）；`TerminalFrameNode` 每带一对 bg/glyph 节点，只重建签名变化的带（find 高亮归入最后一带）；行数变化时重建带节点集合。
- P1 atlas：`GlyphAtlas::warmCommonGlyphs()` 预热 ASCII 可打印常规体 + box-drawing（进程内 warm seed 缓存，后续 sheet 拷贝槽位）；`asciiGlyph()` 为单字符可打印 ASCII 提供 `[bold][italic][char]` 零分配槽位表快路径（空格 direct noGlyph）；`takeDirtyRegions()` 脏子图由 `TerminalGlyphShader::updateSampledImage` 经 `QRhiResourceUpdateBatch::uploadTexture` 增量上传，仅首帧/重配/扩容/脏区过多走整幅 `createTextureFromImage`。

- 线程纪律不变：`rebuildFrame`/`buildTerminalFrame` 入口 Debug 线程断言；atlas 快照走 `QImage` COW。
- 隐藏不建帧（`!isVisible()` 早退，含祖先不可见）；`RenderHold` 期间不建帧（`?2026`，超时 1s 由 session 解除）。
- 现有软件渲染后备占位（`QT_QUICK_BACKEND=software`）保持。

## 2. 快照消费（`TerminalItem` ↔ `TerminalSession`）

- `TerminalItem` 持有 `shared_ptr<const TerminalSnapshot> m_snap`、`uint64_t m_snapGen`；
  - `onWorkerWake()`（queued）：若可见且 `session->generation() != m_snapGen` → `refresh()`；
  - `rebuildFrame()`：`if (generation changed) m_snap = session->snapshot();`（`snapshot()` 读走语义见 vt-session ref §4.3；隐藏时不读 → worker 不抽取 → 零成本）；
  - `updatePolish` 只读 `m_snap`，不调 session 的其它状态。
- `snapshot` 中已含：viewport 行（`screen_rows`）、cursor、scrollbar、find、marks、mouse modes（决定 hover/pointer 行为）、`alt_screen`、`selection`（已体现在 `cell.selected`/`bg_span.selected`）。
- `TerminalFrameOptions`：`cursorBlinkOn`（phase）、`preedit{visible,text,cursorCell,caretByte?}`、`padding`、atlas、DPR。
- `VtEvent`（Bell/RenderHold/…）由 `TerminalItem`/`TerminalSheet` drain：bell → 信号；render hold 已反映在 session 侧不发布新快照；title/pwd 走 authority（不进渲染）。

## 3. 4 级行缓存（`ui/TerminalRowCache`，移植 `grid/rows.rs`）

目标：PTY 高频输出/光标闪烁时只重建受影响行；`Rc<GridRow>` 等价 = 每行可复用的「行绘制数据」（顶点/字形引用）缓存。

- **缓存键**：
  - `RowStyleSig`：`style_key`（字体/字号/字重/行高/字距等风格），`family_tag/family_ptr`（自定义字体）、`font_epoch`、`dark`、`selection_rgba[4]`、`palette/theme generation`；
  - 行身份：`row.id (u128)` + `row.content_hash (u64)`；
  - 槽位：`slots[idx]`（按 viewport 槽位存），`snap_gen/snap_ptr`。
- **4 级查找**（照 opencode）：
  - Tier 0：`(snap_gen, snap_ptr, RowStyleSig, slot_rows)` 完全相同 → 零比较/零重建（光标闪烁、hover、bell 等无关整树提交时命中）；
  - Tier 1：`slots[idx]` 的 `(row.id, content_hash)` 匹配 → 2 次整数比较；
  - Tier 2：滚动位移命中 `slots[idx + delta]`（流式滚动 `cargo build`/`cat` 大日志时保持 `DrawnRow` 复用）→ 2 次整数比较；
  - Tier 3：可复用 `HashMap<(id,hash), Row>` 兜底（任意跳转后懒填充）。
- **失效**：`RowStyleSig` 变（主题/选区颜色/字体/DPR）、`snap_gen` 变但行 hash 变、resize/cols 变、行缓存被 trim 掉。选中态改变在 style sig 里（selection_rgba）→ 全局失效（或照 opencode 由 `RowStyleSig` 含 selection 处理）。
- **内存裁剪**：`trimHiddenRows`/`clearIdleRows`/`evictTabRows`（隐藏/空闲/页面切走时裁行缓存）；行缓存上限与 `memory.rs` 常量对齐；`RowStyleSig` 的 `font_epoch` 由 `GlyphAtlas` 代数驱动。
- **构建行**（`buildRow`）：
  - `row.cells` → 逐 cell：`grapheme` 文本（`row.text` 切片/内联）、fg、flags、underline、width（宽字符 2 格、spacer tail 跳过）、selected（选区底色按 `selection_alpha` 与 fg 混色——复用现有 `TerminalBgMaterial` 的 bg 色空间计算）；
  - `row.bg_spans` 游程 → 背景段（先画 bg）；默认底色格不产背景实例；
  - 缺失字素通过 `GlyphAtlas::glyph(cluster,bold,italic,wide)` shaping+光栅化（GUI 线程）；生成 `TerminalCellInstance`（P0-1 背景/字形分流到 `bgInstances` / `glyphInstances`，48B/顶点布局保持）；
  - 输出 `CachedRow { id, hash, builtRow, bgInstances, glyphInstances, wrapped, ascii1to1 }`；block 光标 42% 混色已移到 overlay 混色层，光标所在行不再旁路缓存；Tier2/3 换槽位复用时按 `(row - builtRow) × cellH` 平移实例 y（修复滚动复用错位）；
  - **全帧组装**：`updatePaintNode` 前把可见槽位的行实例拼成整帧缓冲（O(rows×cells) 拷贝，远小于 shaping；Qt 公共 SG 无 instancing 的既定代价），并计算 `gridSignature`/`overlaySignature`。
- `ascii_1to1` 快路径：每 cell 单字节 ASCII 时跳过 grapheme 解析/簇切片。

## 4. 矢量图元（移植 `grid/draw.rs` + `grid/paint.rs`）

- **box-drawing / block elements 矢量绘制**：U+2500–257F（box drawing）与 U+2580–259F（block elements）不走字体字形，用四边形/线段直接画（对齐 terminal 字体差异；opencode `draw_cell_art` 的几何表：线宽 band = cell 短边的 1/8 且 ≥1px、弧角/虚线/对角线规则，按 opencode 的 `Px`/`band` 算法移植）。在 QSG 层作为「矢量实例」追加到 bg/fg 趟（或单独节点；注意现有「背景 quad 必须独立节点」的结构红线不变）。
- **下划线样式**：`UnderlineKind{None,Single,Double,Curly,Dotted,Dashed}` + `underline_color`（缺省 fg）→ 线/点/波浪（正弦近似折线）四边形；`draw_special_underline` 移植。
- block 光标 42% 混色由独立 `cursorTint` overlay 半透明层绘制（不再改主网格 cell 底色；详见 §5/§6）。

## 5. Overlay（按 z 序从底到顶）

主网格与 overlay 分成独立 QSGGeometryNode（P0-2）：`backdrop → bg(按行带) → cursorTint → glyph(按行带) → overlayBg → overlayGlyph`（P1 后 bg/glyph 每带一对节点，按带签名局部重建）。
主网格与 overlay 各带内容指纹（`gridSignature` / `overlaySignature`）：overlay 变化只重建 overlay 小几何，主网格顶点缓冲不重建不重传。

1. **选区 / 背景段 / 装饰线 / Find 高亮**（主背景趟，`bgInstances`）：选区来自 `cell.selected`/`bg_span.selected`（`selection_alpha`，dark 0.25 / light 0.20）；Find 命中非选中 alpha 0.28 / 选中 0.5；都在字形之下、背景之上，属于主网格指纹。
2. **Block 光标 42% 混色**（`cursorTintInstances`，独立半透明节点）：背景之上、字形之下，见 §6。
3. **Hovered link 下划线**（`overlayBgInstances`）：`links.rs` 的 span（run: row, firstCol, colPastLast）→ 每 run 一条 1 逻辑像素线（设备像素 = DPR；Retina 下半物理像素线会淡到不可见），颜色 = 该 run 起始 cell 的前景色，y = 行底 − 2 逻辑像素；跨软换行每行分段；`mouse_tracking` 期间仍显示（见 input-ui ref）。只改 overlay 指纹。
4. **Marks 圆点**（`overlayBgInstances`）：左侧边距（`PAD_X` 外）6px 直径圆点（`(PAD_X-6)/2` 居中），颜色 `success`(exit 0) / `danger`(exit≠0) / `muted`(未知)。v1 只画圆点；tooltip / `Accessible.name/help` 文案（耗时 `340 ms` / `2.4 s` / `3 min 5 s`）helper 已实现并有单测，交互接线列为后续增强。
5. **Bar / Underline / Hollow 光标、失焦描边**（`overlayBgInstances` 实体叠加层）：见 §6。
6. **IME preedit**（`overlayBgInstances` + `overlayGlyphInstances`）：背景擦除 + 下划线 + caret 在实体层，字形在 overlay 字形节点（最上）；caret 1px 竖线颜色 cursor_color；preedit 不进 VT 状态；现有 compositing guard 保持。
7. **滚动条**（QML 叠加层）：见 §7。

> 真窗 2D 深度：`TerminalFrameNode` 自绘几何的顶点 z 恒为 0；Qt Quick 默认开启的 2D 深度缓冲会让先提交的格子背景盖住后提交的光标 / hover 下划线 / marks 等叠加层。正式主窗必须在建场景图前经 `QQuickGraphicsConfiguration::setDepthBufferFor2D(false)` 关闭（`main.cpp` 装载 Main 后逐 QQuickWindow root 设置，与 `render_test` harness 同口径）；关闭后按提交顺序画家算法合成。

> 说明：opencode 的 quote bar（选区引用按钮）属其 composer 产品交互，本期不搬（D3/UI 差距清单 J）。

## 6. 光标（移植 `grid/paint.rs::render_cursor` + `machines.rs::CursorBlink`）

- 形状（`CursorShape`）：`Bar`（左缘 2px 竖条）、`Block`（整格填充，`alpha 0.42`，独立 `cursorTint` 半透明层画在背景与字形之间——旧路径逐 cell 混色进主网格底色，现光标闪烁/移动不改变主网格指纹）、`Underline`（底缘 2px 横条）、`HollowBlock`（四边描边）。
- **未聚焦或 HollowBlock**：描边（`alpha 0.75`，1px 线，四边），无论形状；聚焦时按形状画（lit 相位画，off 相位不画）。
- **相位锁定闪烁状态机**（移植 `CursorBlink`）：
  - 默认半周期 500ms（Steer 现有）；opencode 使用 phase-locked 相位（`epoch`、`is_lit(clock)`、`next_edge`、`flips_at`、`BLINK_IDLE_SECS=60.0` 后 resting solid）；
  - 只在可见时跑定时器；键盘/鼠标/粘贴输入 → `restartCursorBlink()`（重置相位并唤醒）；
  - 光标 `visible/in_viewport/wide_tail` 来自 snapshot；`password_input` 若启用则隐藏（可选）。
- 现有 `terminalCursorQuads` 支持 4 形状，补「未聚焦 hollow 描边」与 idle-rest 相位。

## 7. 滚动条 / 视口语义

- **可见滚动条**（`snapshot.scrollbar{total,offset,len,at_bottom}`）：`total > len` 时显示（右侧/左侧边缘，按 opencode 的 island 风格适配 Steer Theme）；拇指高 = `len/total`，位置 = `offset/total`；可拖拽（`TerminalUx` 处理 pointer 拖动 → `session.scroll(ScrollOp::Row(...))`/delta）；hover 高亮；不抢占内容网格。
- **输入回底**：任何输入（键/鼠标点击/粘贴）前 `reset_view`：清选区 + 若 `!at_bottom` → `ScrollOp::Bottom`（见 input-ui ref）。
- **滚轮**：见 input-ui ref（Shift 旁路、alt-screen 箭头、精确滚动）。

## 8. 主题与字体

- **主题跟随**（对齐 opencode `theme_from_pal`）：
  - 从 Steer 当前 Theme/Pal（明暗、accent、success/danger/muted 等）构造 `TerminalTheme{dark, fg, bg, cursor, selection_alpha, ansi_base[16]}`：`fg/bg/cursor` 取终端调色；ansi_base 16 映射自 Steer 语义色（或采用 opencode `opencode_dark/light` 基准色板 + 调以 Steer 主题，需在实现时对照 `open-core` 的 `TerminalTheme::opencode_dark/light` 与 `theme_from_pal` 逐项确定，避免拍脑袋）；
  - `selection_alpha`：暗 0.25 / 亮 0.20（opencode）；
  - 主题切换（app 明暗/主题变更、系统对比度若支持）→ `session.set_theme(theme)` → 帧重建（`RowStyleSig` 里含 palette/dark → 行缓存全失效重建，可接受）；
  - 现有固定 Paper 主题移除（`applyPaperColors` 不再）。
- **字体**：按 D8 不做外观设置入口。保留：内嵌 JetBrains Mono、`TerminalFont::create`、`TerminalItem.fontSize` 属性（无 UI）；字体/字号/DPR 变化时重算度量并重折算网格（现有）。可选对齐 opencode 的 cell tracking（`cell_tracking`）——实现时用当前 QFontMetrics + tracking 对齐 `grid/metrics.rs` 的「整设备像素测量」算法（`measure` 缓存按 (choice, scale, epoch)）。**不引入** `TERM_FONT/TERM_SIZE` 设置页（与 subapp-framework §10.2 #8 冲突，按 D8 保持现决定）。
- Bell：保留现有「页签脉冲（handle.bellAt）+ 系统提示音」；opencode 的终端内顶边 140ms 视觉闪可选后置（不阻塞）。

## 9. 无障碍（a11y，P1 基础）

- `TerminalItem`：`Accessible.name`（标题或「终端」）、`Accessible.description`（键入/查找/链接提示），不画 focus ring（Qt QQuickItem 默认无）。**v1 范围仅此两字段**；网格文字/光标经 `QAccessibleTextInterface`、marks/find 独立无障碍节点为后续可选深化（不在本期验收）。
- 可选深入：`QAccessibleTextInterface` 暴露 viewport 行文字与光标位置（读屏可读网格与光标，等价 opencode `rune::grid().grid_caret(...)` 的读屏效果）；实现时以 `snapshot->screen_rows` 生成文本，按行/列索引映射；性能上只对可见 viewport 生成。
- Marks/Find 的 a11y：**v1 仅渲染圆点**（`TerminalUx::markLabel`/`took` 文案 helper 已备单测）；圆点 hover tooltip 与逐 mark `Accessible.name` 尚未接线，列为后续增强。find 命中计数经 find bar 文本可读。

## 10. 交互组件（见 `terminal-ref-input-ui.md` 分文件，但结构在此）

`TerminalUx`（C++ 层）与 QML 组件：
- `FindBar`（QML，面板右上角）：查询/命中数/上一步下一步/关闭；键盘焦点/Esc；高亮数据来自 `snapshot.find`。
- `PasteDialog` / `Osc8Dialog`（QML 模态叠层）：粘贴确认预览、OSC8 防伪确认（可见文本/真实目标/域名）。
- `ContextMenu`（QML `StyledMenu`，Steer 现成弹出层）：Copy/Paste/SelectAll/Find/Clear scrollback（+ 不适用项禁用）。program reads mouse 且未按 Shift 不弹。
- `Quote`：不搬。
- `Narrow/TouchKeys/Tabs`：不搬（D3）。

## 11. 测试（保留 + 扩展）

- **像素组**（cocoa + QQuickRenderControl/GL FBO，DPR 1/2 两腿，现有 `render_test`）：
  - 用测试专用 stream 会话（`TerminalSession` 的 fixture 模式：喂录制 VT 字节）作为快照源：ASCII/CJK/emoji 宽字符、选区、光标 4 形状含 hollow/unfocused、闪烁相位、box-drawing 矢量、各种下划线、find 高亮、marks、hover link 下划线、preedit（含 caret）、主题暗/亮两套；
  - 网格折算断言（`cols·cellW ≤ 可视宽 < (cols+1)·cellW`）保持；
  - RowCache 命中/失效断言（同 gen 不重建；hash 变只重建该行；style/theme 变全失效；滚动 slot delta 命中）；
  - 隐藏不建帧（自身/祖先隐藏两条路径；回场补一帧）；
  - fullscreen TUI 夹具经 authority+PTY 回放（新链路）。
- **帧逻辑单测**（offscreen）：overlay 坐标换算、preedit 折行、光标 quad、滚动条几何、mark tooltip 文案。
- **性能基准三层**（报告与证据见 `docs/terminal-perf.md`）：
  - `terminal_bench`（确定性/硬门禁）：`--gate`（ctest `terminal_bench_gate`，96 checks）断言默认底色零背景、bg/glyph 分流、overlay 不进主网格、overlay-only 不重建主网格、行带单行局部更新、冷字形增量补丁、RowCache Tier2 滚动坐标、hover 缓存命中；计时 report-only（含 emoji/4K dense/snapshot 提取/cold atlas）。
  - `render_test --bench`（GPU report-only/nightly）：cocoa 隐藏窗 QQuickRenderControl+GL 离屏 FBO，测 idle/单行/overlay hover/overlay preedit/800×480 全屏重绘/4K@DPR2 全屏重绘 p50/p95，附 FrameProfile。
  - `terminal_e2e_bench`（端到端 report-only/nightly）：真实 PTY/shell——startup（含 atlas 冷/热预热）、yes/cat 吞吐 CPU/RSS、fullscreen_tui.sh SIGWINCH 重绘、后台洪泛下输入→PTY 回显→帧就绪 p50/p95。
- 像素组新增断言：首帧建帧剖析/预算就位、冷 CJK preedit 走 atlas 增量补丁且像素可见、同链接 hover 移动不重建帧、plain 格清理刷新。
- **a11y 探针**（可选）：Accessible.name/描述。

## 12. 落地顺序建议（Phase 3）

1. `TerminalItem/Renderer` 接新 snapshot（先用 stream fixture 驱动，不动 authority）→ 像素回归拿到基线；
2. RowCache + 4 级命中 + 行内存裁剪；
3. 矢量 draw + 下划线；光标形状/hollow/idle blink；preedit caret；
4. 主题跟随 + 行缓存失效；
5. overlay：find 高亮、marks、hover link；
6. 滚动条 + 键鼠滚动/选区细节（与 input-ui ref 一起）；
7. a11y 基础；
8. 双 DPR 像素测试全量重跑。
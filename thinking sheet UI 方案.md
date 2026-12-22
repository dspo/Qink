# thinking sheet UI 方案（P1–P3：原生转录 sheet，对齐参考体验）

> 状态：提案（待评审）。**本篇是 [thinkingjs 接线方案.md](thinkingjs%20接线方案.md) 的专注 UI 扩展篇**：事件契约、control 通道、持久化回放以接线篇为准；本篇反向输出 UI 契约（稳定块 ID、审批卡 schema、quote payload 格式）。
> 硬约束：**0 WebEngine**（本 sheet body 全原生 QML/Qt Quick + 进程内 C++/JS 服务）、**0 越红线**（新增依赖全宽松许可，GPL/LGPL 数据面一律排除）、**基本支持参考设计一致的 UI 效果、交互效果与可渲染语法能力**。
> 实验证据：worktree `feat/pr_qml_ui_lab` 的 `lab/`（三轮 10 组实验，全部磁盘+目视验收；伪造报告已返工闭环）。下文「实验」均指该目录产物。

## 1. parity 基线与范围

参考转录基线（v4 盘点）：扁平 row 模型 + turn 标签 + delta 协议；单列混排（assistant 全宽、user 右气泡）；工具卡单行摘要默认收起、57 专用渲染器；thinking 自动展开/收起；「已工作」轮折叠；虚拟化单元=turn + 高度 LRU；滚动权状态机（48px epsilon、仅真实用户输入夺权）；loadOlder 分页；streamdown 流式 markdown（remend 补全）+ shiki + KaTeX + mermaid；选区→引用→批注→随消息发送；复制/点赞/fork/edit/retry/rewind；轮导航/会话内查找/选区引用；subagent 下钻；queue 面板；审批卡。

| 参考能力 | 本方案 | 阶段 | 依据 |
|---|---|---|---|
| 单列混排/右气泡/主题双套 | ✅ Theme.qml token 全量 | P1 | 实验 tour-top/tour-light |
| 流式增量+光标+钉底/回到底部/滚动权 | ✅ 状态机移植 + 增量修正 | P1 | 实验 stream-mid；profiler 报告 |
| markdown（CommonMark+GFM 表格/任务列表/删除线） | ✅ 块拆分 + Text.MarkdownText | P1 | 实验 tour-top 表格原生 |
| 代码高亮卡（复制/换行/语言标签） | ✅ tree-sitter（MIT） | P2 | 实验 ts-hl（4.4ms/1000 行） |
| 工具卡折叠/按种类渲染 | ✅ 8 种类 + fallback（thinking 工具集） | P1/P2 | 实验 ToolCard |
| diff 红绿双行号 | ✅ 自家 clean-room 解析移植 | P2 | 实验 tour-open |
| 终端输出 ANSI | ✅ ghostty-vt 只读网格（仓内 MIT） | P2 | 实验 AnsiOutput 为过渡 |
| thinking 折叠自动开合 | ✅ | P1 | 实验 ThinkingCard |
| 数学块级+行内+复制+任意字号 | ✅ KaTeX-in-V4→MathML→QML + 机制 B + copy 钩子 | P2 | 实验 math2/textext |
| mermaid flowchart 全子集+矢量 | ✅ 自研 Shapes | P2 | 实验 mermaid |
| mermaid sequence/class/gantt 等全语法 | ✅ QuickJS 宿主预渲染+扁平化（独立实例，不碰 thinking 边界） | P2/P3 | 实验 mermaid-upstream flat-* |
| 选区→引用 chip→批注→随消息发送 | ✅ 只读 TextEdit 模式 + SelectionController | P2 | 实验 annotate 全矩阵 |
| 轮折叠「已工作」/轮导航/会话内查找 | ✅ 设计见 §4 | P2 | 参考行为 |
| 复制行/代码/工具 | ✅（数学复制经 copy 钩子） | P1/P2 | 实验 B_copy |
| 输入 suggest（/ @ 编辑器级补全弹层） | ✅ 原生 suggest widget（pi-app 行为参照：单源形状分支/仅光标上方/高度帽） | P2 | pi-app composer-editor.ts；§5.1 |
| queue/steer 面板 | ✅ 后端双队列已存在（接线篇 §0） | P3 | agent.ts:943-954 |
| 审批卡 | ✅ 门禁接线篇 P3a；期间「sandbox 自动放行」徽标 | P3 | 接线篇 §3.3 |
| edit/retry/fork/rewind | ✅ UI 就绪、门禁 control 通道扩展 | P3 | 接线篇 §3.2 |
| subagent 下钻/todo 卡 | ✅ 后端概念已存在（subagent.ts/todo.ts） | P3 | 接线篇 §0 |
| 图片附件/缩略图/灯箱 | ✅ Image + 灯箱 overlay | P2 | 设计 |
| 文件链接跳转 | ✅ 跨 sheet 导航到 codespace（**scope 声明**：本 sheet body 0 WebEngine；codespace 为既有独立 sheet kind，不在本方案渲染面内） | P2 | 范围决策 |
| workflow(dwf) 卡/分享只读转录 | 显式非目标（后端无 dwf；分享属产品面另案） | — | 接线篇 §0 |
| 点赞/点踩 | 显式非目标本期（无后端存储面） | — | 范围决策 |

## 2. 架构与组件树

```
ThinkingSheet.qml (kind=thinking, hosting=qml; SheetHandle/终止契约见接线篇 §5)
├─ TranscriptView.qml      ListModel + DelegateChooser + reuseItems + 滚动权状态机
│   ├─ UserBubble.qml      右气泡 + recap chips（quotes）
│   ├─ AssistantRow.qml    ThinkingCard + MarkdownBlocks + 流式光标
│   │   └─ MarkdownBlocks.qml  稳定块 ListModel + 增量 diff（§3.1）
│   │       ├─ md: Text.MarkdownText / 注释模式只读 TextEdit.MarkdownText
│   │       ├─ CodeCard.qml（tree-sitter HTML + 复制/换行）
│   │       ├─ MathBlock.qml / 行内 MathInline（机制 B）
│   │       ├─ MermaidBlock.qml（自研）/ MermaidServiceImage（混合路径缓存 SVG）
│   │       ├─ DiffBlock.qml / AnsiGrid.qml(ghostty-vt) / QuoteBlock / TableBlock
│   ├─ ToolCard.qml        摘要行 + 展开泳道 + 审批卡槽（P3）
│   ├─ SubagentCard.qml / TodoCard.qml（P3）
│   └─ NoteRow.qml         compaction/retry/错误横幅
├─ TurnGroup 折叠头（「已工作 {duration}」）+ TurnNavigator
├─ SelectionController.qml + SelectionMenu.qml + QuoteComposer.qml（chips+批注）
├─ FindBar.qml（模型侧索引 + delegate 高亮 role）
├─ Composer.qml            TextArea + 图片粘贴 + queue chips + 发送(quotes payload)
└─ PayloadPreview（调试开关，默认关）
```

行模型：镜像接线篇事件词汇的归约器（C++ `TranscriptModel : QAbstractListModel` 或 QML ListModel——**P1 决策点**：百轮压测 62fps 已验证 QML ListModel 够用；C++ 模型留作千轮级升级路径，接口同构）。行种类：user/assistant/tool/thinking(并入 assistant)/note/subagent/todo。**稳定块 ID**：`blockId = rowId + ":" + seq`，seq 为块创建序号只增不改；流式只追加/改尾块 → 注释锚点 `{rowId, blockId, start, end}` 跨流式稳定（实验残差①的修正）。

## 3. 渲染管线（语法能力矩阵）

### 3.1 markdown 与流式增量（profiler 根因修正，P1 必修）

实验 profiler 根因：每 flush `setProperty` → 全量重拆分 → Repeater 数组替换 → 尾行块 delegate 全重建（Creating 1147/922 Text）。修正四件套：
1. 后端 40ms 合帧 + 每 tick 每行单次模型更新（接线篇 §7）；
2. MarkdownBlocks 改**稳定 ListModel**：新块 append、尾块 setProperty，delegate 实例跨 flush 存活；
3. 拆分缓存：流式期间只重解析尾（未闭合）块（remend 语义：未闭合 fence/$$ 容忍到末尾，实验 MarkdownSplit.js 已具备）；
4. 高亮 HTML 按 `(code hash, lang, theme)` 缓存；>120 行代码块分块 delegate（实验微基准：250 行 RichText 排版 112ms/块）。

### 3.2 代码高亮：tree-sitter 主路线（0 红线）

- 核心 v0.27.2 + 语法库白名单（javascript/python/cpp/c/bash/json 已实证 MIT；P2 扩 typescript/rust/go/markdown，**逐个 LICENSE 实证门禁**，非 MIT 即排除）；queries/highlights.scm 随仓库 MIT。
- **谓词求值自实现**（`#eq?/#match?/#any-of?` 等；C API 只存不求值——实验已解，否则 identifier 误涂常量色）。
- 捕获名→Theme token 映射（不引 KS 主题，避免其数据面）；输出彩色 span HTML（空白 `&nbsp;`/`<br/>` 实体化）→ Text.RichText。
- 体积成本 +~5.6MB 静态表（实验实测）；按需 FetchContent 语法库控制安装包。
- **KSyntaxHighlighting 排除记录**：库 MIT 但语法数据含 GPL-3.0-or-later/LGPL（默认 QRC 编入即触红线）——按「越红线直接排除」指令出局，不留后备。
- 核心内嵌 Unicode 数据 = Unicode-DFS-2016 宽松许可（非 copyleft、不触红线），SPDX 清单如实披露。

### 3.3 数学：KaTeX-in-V4 → MathML → 递归 QML

- 块级：MathBlock（保真升级版：mtable 列对齐、Size4 多段围栏、脚本深度 0.7/0.5 + fontMetrics italic/skew、cramped）；16 用例验收图在案。
- 行内：**机制 B**（QTextObjectInterface + registerHandler + ObjectReplacementCharacter，经 TextEdit.textDocument；AlignBaseline + intrinsicSize=PNG 逻辑尺寸，~1px 残差）；**机制 A（img align）证伪不采用**。C++ 是正路（用户明确：从未要求零 C++）。
- copy 钩子：Keys 拦截 StandardKey.Copy → 选区对象元数据重建 `$tex$`/`$$tex$$` 写剪贴板（实验端到端验证）；Cut/Delete 同拦截列 P2。
- 任意字号：按需离屏渲染缓存（整数档已验证）；**P2 必修缺陷**：≥20px 分式/根号 Scale 变换离屏 grab 黑图 → 数学组件去变换化（分数线改整数像素 Rectangle、根号改非 Scale 绘制）+ 真机复验是否 offscreen 特有；浮点字号缓存策略（量化到 0.5px 档）。
- 字体：KaTeX TTF 随包；**代码 MIT 已实证；字体许可证 P2 门禁**（预期 OFL-1.1 宽松；若非宽松则换系统数学字体回退并记录观感差）。
- 残差（如实）：maction/menclose/\color/\boxed 不支持；injections 无；极端嵌套字号降档近似。

### 3.4 mermaid：自研默认 + 混合全语法

- flowchart 子集自研 Shapes（矢量、主题原生、TextMetrics 真实度量）为默认。
- 全语法（sequence/class/gantt/state…）：独立 QuickJS-ng 实例服务（**不经过 thinking 的 QuickJS——边界守卫**；mmd-host 实验已验证 MIT 全链）+ happy-dom + 宿主 QFontMetrics 注入 + `htmlLabels:false, look:"classic"` + tspan/foreignObject 扁平化 → 缓存 SVG（按 source hash）→ QtSvg Image（sourceSize 2x）。
- **P2 必修残差**：节点标签垂直居中 dy 补偿（QtSvg dominant-baseline 语义不全）；边标签 alpha 与 Chrome 差异；宿主字体度量对齐（布局宽高差）。
- 启动成本 lazy：happy-dom 83ms + mermaid 511ms 首载 → 首个 mermaid 块触发初始化 + 占位态；单图 render 14–76ms + 扁平化 0.7–1.6ms（实验实测）。
- 不支持图类型降级徽标 + 原文（实验已具备）。

### 3.5 diff / ANSI / 表格 / CJK

- diff：自家 clean-room unified 解析（codespace-app 行为移植）+ 逐行着色；tree-sitter-diff 不引（行类型着色无需语法库）。
- ANSI：ghostty-vt（仓内 MIT）只读网格复用终端字形链（GlyphAtlas/HarfBuzz/JetBrains Mono）；实验 AnsiOutput 为 P1 过渡。
- 表格：GFM 走 MarkdownText 原生；**自定义表格 delegate**（边框/斑马纹 token 化）P2 替换默认观感；注释模式表格 getText 私有区字符清洗（实验残差②）。
- CJK：Qt 原生断行/字体回退；实验混排验收通过。

## 4. 交互设计（对齐参考）

- **注释**（实验全矩阵已验证）：注释模式 md 块切只读 TextEdit（Qt 6.12 Text 无 select/selectedText/positionAt——实测纠正）；SelectionController 协调跨 delegate `select()`；菜单锚点 positionToRectangle 并集；chip 固化 `{text, comment, source{rowId, blockId, start, end}, anchors?}`；发送 payload `{message, quotes[]}` 随 `user_message` 注入（接线篇 §3.2）；user 行 recap chips。残差修正：稳定块 ID（§2）、表格字符清洗、注释模式 lineHeight 缺失观感（document defaultStyleSheet 行距补偿 P2）、链接点击与选区 MouseArea 冲突（模式内链接长按/修饰键打开）。
- **滚动权**：48px epsilon；仅 wheel/touch/keyboard 真实输入夺权；程序化贴底/测高补偿不夺权；回到底部圆钮；前插保阅读位（loadOlder 回放分页）。
- **轮折叠/导航/查找**：turnId 标签分组（row 上标签非容器）；「已工作 {duration}」折叠头；TurnNavigator 侧轨；FindBar 模型侧索引 + 高亮 role + 虚拟定位跳转。
- **工具卡**：单行摘要（种类 glyph + 状态色+文本双 cue）默认收起；开合记忆按 toolCallId；展开泳道按种类（execute→AnsiGrid、edit→DiffBlock、read/write→路径+输出、search→命中列表、todo→TodoCard、agent→SubagentCard 下钻只读迷你转录）。
- **queue/steer**：运行态发送入 follow-up/steering chips（后端双队列语义：安全边界 drain）；queue 面板可编辑/删除待发消息。
- **审批卡（P3）**：control_request → 卡（工具名/输入摘要/允许/拒绝/始终允许本会话）→ approve 命令；期间自动放行徽标明示。
- **edit/retry/fork/rewind（P3）**：UI 就绪（用户行铅笔/重试/分叉菜单），门禁接线篇 control 扩展；rewind 文件走 codespace git 能力（跨 sheet）。
- **附件/灯箱**：粘贴/拖拽图片 → composer chips → user 行缩略图画廊 → 灯箱 overlay（原生 Image + pinch 缩放）。
- **复制**：行/代码/工具输出；数学经 copy 钩子；选区跨块复制 = 注释引用同路径（getText 拼接）。
- **键盘/a11y**（qt-ui-design skill）：全交互 Tab 可达 + 可见焦点环；菜单 Escape 退出；状态色+文本双 cue；reduced-motion 项目级开关（动画 ≤400ms、Animator 优先）。

## 5. Composer 与 suggest widget（编辑器级补全，非普通菜单）

TextArea 原生（多行/Shift+Enter 换行/Enter 发送）+ 图片粘贴 + quotes chips + queue chips；**富文本编辑器（lexical 级）显式非目标本期**——输入侧 markdown 源码即所见即所得由转录侧渲染保证。CM6 不引入（0 WebEngine）。

### 5.1 suggest widget（`/`、`@` 等触发符，行为参照 pi-app composer-editor.ts）

pi-app 实测行为基线（CM6 @codemirror/autocomplete）：
- **单源按光标前缀形状分支**（命令领地 `/cmd` / 参数领地 `/cmd␣`）——双源会因任一源 pending 致弹层每键闪空（pi-app 注记明确）；连续补全语义：接受命令后空格进入参数 suggest 同款弹层。
- **只出现在光标上方**（aboveCursor:true 为 pi-app User 决定）；上方空间不足时**列表变矮（高度帽）而不翻面**——原生移植必须保留该决策，不做上下翻面。
- defaultKeymap：Up/Down 移动、Enter/Tab 接受、Esc 关闭、继续输入即过滤；自定义图标渲染（icons:false + addToOptions）。
- 命令表 = 会话广告命令（get_commands：扩展/模板/技能）+ 宿主本地五条（/model /thinking /compact /quit /rename，slash.ts）；其余原样进 prompt。

原生 QML 设计（P2，实验候选 SuggestLab.qml 先行验证）：
- 锚定：`TextArea.cursorRectangle` 映射到 overlay 坐标；弹层底边贴光标顶边；maxHeight = 光标上方可用空间（高度帽语义）；宽度随内容上限 480px。
- 结构：overlay Item + ListView（**非 Controls Menu/Popup 菜单语义**）：行 = 图标 glyph + label + detail（描述，locale 现取）+ 匹配前缀高亮；listbox 角色 + activeDescendant 无障碍语义；焦点始终留在 TextArea。
- 触发注册表（可扩展）：`/` → 命令源（control 通道 get_commands 等价 + 本地五条）；`@` → **workspace 文件源（pi-app 无此源，本方案扩展）**：SteerExecutionWorld ListDir 递归限深限数 + 200ms debounce + 路径模糊匹配；预留 `#` 等注册位。
- 过滤：子序列模糊 + 前缀加权；IME 组合态不触发（commit 后再评估）；接受 = 替换触发 token 为补全文本（命令保留 `/name ` 进入参数领地）。
- 键盘/鼠标双通道：hover 高亮 + 点击接受；滚轮在弹层内滚动不夺 TextArea 焦点。
- 性能：候选 ≤ 200 行虚拟化 ListView；键入到弹层更新 ≤ 1 帧（源异步 + 单源形状分支防闪空）。

## 6. 性能预算与验收

- 预算：流式 p95 ≤ 20ms（62fps 基线，实验实测 16.0/17.6）；百轮滚动 p95 ≤ 20ms、max ≤ 50ms；单块实例化 ≤ 30ms（分块+缓存后）。
- 每 PR 跑 qmlprofiler（skill 流程）+ FrameAnimation 采样；**offscreen 帧口径 caveat**：P1 验收含一次真机目视 + 真机 trace 复核（实验已披露 offscreen 口径异常案例）。
- 内存：峰值活 GC 堆 ≤ 8MB/会话（实验 4.9MB 基线）；SVG/PNG 缓存 LRU 上限（高度缓存 4000 条，语义移植）。

## 7. 0 红线 SPDX 表（新增依赖）

| 依赖 | 许可 | 状态 |
|---|---|---|
| tree-sitter 核心 + 6 语法库 + queries | MIT | 已实证（lab/ts-hl/logs/licenses.log） |
| tree-sitter 核心内嵌 Unicode 数据 | Unicode-DFS-2016（宽松、非 copyleft） | 披露例外，不触红线 |
| KaTeX 代码 | MIT | 已实证（上游 LICENSE） |
| KaTeX 字体 | 预期 OFL-1.1 | **P2 门禁实证** |
| quickjs-ng（mermaid 服务独立实例） | MIT | 已实证（thinking 同源） |
| happy-dom / mermaid | MIT | 已实证（lab/mermaid-upstream） |
| ghostty-vt | MIT | 仓内 third_party |
| md4c（若 C++ 拆分采用） | MIT | Qt 自带同款；P1 决策点 |
| KSyntaxHighlighting | 库 MIT / **数据 GPL/LGPL** | **排除（越红线指令）** |
| Qt 6.12.1 | 既有商用授权面 | 不变 |

## 8. 分期与验收

- **P1（MVP）**：sheet kind + 行模型 + 流式增量四件套 + 滚动权 + md/表格原生 + 工具摘要卡 + thinking 折叠 + user 气泡 + composer 基础 + 复制 + Theme 双套。验收：跑通接线篇 headless 一轮真实对话的完整转录；profiler 达标；qmllint 0；目视清单（巡览/流式/压测/超长/浅色）。
- **P2（视觉与语法对等）**：tree-sitter 卡 + diff + AnsiGrid + 数学块/行内/copy/按需（grab 修复）+ mermaid 自研 + 混合服务（居中修复）+ 注释全链路 + 轮折叠/导航/查找 + 灯箱 + 表格 delegate + **Composer suggest widget（/ @）**。验收：参考实现同屏对照目视（截图 diff 清单）；语法矩阵逐格截图；SPDX 门禁全绿。
- **P3（后端门禁交互）**：queue/steer 面板、审批卡、edit/retry/fork/rewind、subagent 下钻/todo 卡。验收：接线篇 P3a 通道端到端；每交互自动化用例 + 目视。
- 目视验收命令（实验台即原型）：`cd /Users/chenzhongrun/projects/dspo/Steer.app.worktrees/pr_qml_ui_lab/lab && QT_QUICK_CONTROLS_STYLE=Basic /opt/homebrew/opt/qt/bin/qml Main.qml`；注释专页 `annotate/AnnotateLab.qml`；数学 `math/TestMath.qml`；mermaid `mermaid/TestMermaid.qml` 与 `mermaid-upstream/FlatCompare.qml`；高亮 `ts-hl/build/ts_hl_lab`。

## 9. 残差与开放决策

1. 行模型 QML ListModel vs C++（P1 决策，默认 QML，千轮级升级 C++）。
2. 注释可选 scope：代码卡/mermaid/math 块默认不可选（跨选跳过）——是否提供「整块引用」动作待定（参考实现同样仅覆盖文本面）。
3. TS/rust/go/markdown 语法库许可证门禁（P2）。
4. KaTeX 字体许可证门禁（P2）。
5. grab 黑图缺陷真机复验（P2 必修）。
6. 跨行选区机制支持但未截图验收（P2 补）。
7. 文件链接跨 sheet 导航的 scope 声明需评审确认（§1）。
8. TextEdit 注释模式行距/链接冲突补偿（P2）。

## 10. 对接线篇的反向契约

### 冻结契约：ThinkingPort QML API 表面（UI 与 P0b-2 共同遵守，总装时 mock→real 互换）

单例 `ThinkingPort`（UI 期 mock 实现；总装后委派 C++ ThinkingLink，API 不变）：
- 信号：`event(type: string, payload: var)`（Pi 事件词汇 JSON，§0 表）；`snapshotReady(sessionId: string, entries: var)`（JSONL 回放快照，blockId 确定性重建）；`stateChanged(busy: bool, unread: bool, failed: bool)`；`commandsReady(list: var)`（suggest `/` 源：{name, detail, args?}）；`filesReady(query: string, list: var)`（suggest `@` 源：{path, kind}）。
- 方法：`open(sessionId, workspaceRoot)`（null=新会话）；`sendUser(text, quotes)`（quotes schema 见 UI 篇 §10）；`steer(text)`；`followUp(text)`；`abort(reason)`；`approve(id, decision)`（P3a 前 no-op + 自动放行徽标）；`requestCommands()`；`requestFiles(query)`；`close()`。
- 语义：event 经 40ms 合帧（接线篇 §7）；断档 UI 走 `open` 重取 snapshot resync；mock 实现须覆盖 lab 四场景（tour/stream/stress/long）事件时间线。
- **修订（会话串台修复）**：单例信号无会话归属、命令投给「最后 open 的会话」，与 SheetHost 多 sheet 常驻（跨容器 / 分屏）冲突——别的会话的事件会广播进本 sheet 的转录、在非活跃 sheet 输入会落到别的会话。接线面改为**每会话端点** `ThinkingSession`（C++ 契约类，`src/backend/ThinkingSession.h`）：sheet 经 `ThinkingPort.attach(sessionId, workspaceRoot)` 取得端点并注入子件（Composer / TranscriptView / RowActions / ToolCard / SuggestTriggers），端点的信号恒属本会话、方法恒投递本会话（`close` / `forceClose` 只回收本会话）。上文五信号 + 方法面逐字保留在端点上；单例 `ThinkingPort` 退化为端点工厂（mock 返回自身）+ 遗留面（绑定最近一次 attach 的会话，仅供自检 / 契约测试 / 台架观测）。

- 稳定块 ID 与锚点 schema（§2/§4）→ 接线篇回放快照须保留 blockId 映射（JSONL entries → 块 seq 重建规则：按消息内块序确定性重建）。
- quote payload 随 `user_message` 注入格式：`{cmd:"user_message", text, quotes:[{text, comment, source{rowId, blockId, start, end}, anchors?}]}` → business 侧以引用块形式进 prompt（格式对齐 conversation_quote 语义）。
- 审批卡 schema：`control_request{kind:"permission", id, tool, summary}` / `{cmd:"approve", id, decision:"allow"|"deny"|"allow_session"}`。
- 合帧/背压/resync：UI projection store 断档走快照 resync（接线篇 §7）。
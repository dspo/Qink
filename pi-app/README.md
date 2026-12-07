# pi-app：Pi 会话页前端

会话 sheet 的 React 应用。内核层（桥适配、RPC 客户端、Store）、界面地基
（设计令牌、DOM 原语、markdown 管线）与对话界面（转录列表、工具卡、
Composer、扩展对话框、菜单、斜杠、复制按钮等）都已就位。本包的 Store
产出会话视图模型，组件直接读这里的 signals。

层级与数据流：

```text
QWebChannel 桥（宿主，桥即地址）          src/bridge/
  ↓ 纯 Pi JSON 行
RPC 客户端（命令 id 配对、按形状分流）    src/rpc/
  ↓ response / extension_ui_request / 事件
Store（signals；归约成视图模型）          src/store/
  ↓ views / sessionModels / pendingUi / extensionEvents / dark
界面地基（令牌 / 原语 / Markdown / 骨架）  src/ui/、src/markdown/、src/app.tsx
对话界面（转录 / 工具卡 / Composer / 扩展对话框）  src/session/
```

## 目录结构

```text
pi-app/
├─ index.html、vite.config.ts、tsconfig.json、package.json、bunfig.toml
└─ src/
   ├─ main.tsx                入口：hash 路由、语言读一次、后台装 shiki 高亮器
   ├─ app.tsx                 会话页（SessionPage）：路由 → ChatView；桥错误面与主题绑定
   ├─ app.css                 Tailwind 入口：@import 主题与 Markdown 排版
   ├─ test-preload.ts         组件测试的 DOM 预载（bunfig [test] preload）
   ├─ types.d.ts              无类型声明的第三方件的最小声明
   ├─ bridge/types.ts         SessionBridge 接口（真桥/假桥同形）
   ├─ bridge/qwebchannel.ts   连接通道里 id 为 piSession 的对象
   ├─ bridge/fake.ts          测试假桥
   ├─ rpc/client.ts           RpcClient：命令补 id、应答配对、按形状分流
   ├─ store/transcript.ts     转录行模型与纯归约
   ├─ store/sessions.ts       会话 store（signals）：视图、动作、挂起请求、扩展缝、dark
   ├─ ui/theme.css            设计令牌 + Tailwind @theme inline
   ├─ ui/tokens.ts            token("name") 助手（→ var(--name)，联合类型保拼写）
   ├─ session/                对话界面：chat-view / entry-row / tool-block /
   │                          thinking-block / composer / composer-editor（CM6 内核工厂）/
   │                          elicitation / slash / copy-button /
   │                          session-banner / history-loading / tool-cards（注册表）
   ├─ ui/nsh.tsx              DOM 原语：View / Text / Scroll / If / Each
   ├─ ui/list.tsx             List：虚拟化转录列表（动态行高、贴底跟随、窗口化纯函数）
   ├─ ui/dropdown.tsx         Radix DropdownMenu 的带样式封装（portal、碰撞避让、键盘漫游）
   ├─ ui/input.tsx            Input（受控、multiline 自动增高、IME 组合期回车不提交）
   ├─ ui/dialog.tsx           Dialog（portal、焦点圈、Esc/遮罩 onCancel）
   ├─ ui/collapsible.tsx      Collapsible（reveal 高度过渡，reduceMotion 不动）
   ├─ ui/glyphs.tsx           Glyph（内联 SVG）/ Dot / Chip / motionStyle / 阴影 / reduceMotion
   ├─ ui/fonts.ts             SHEET_FONT / SHEET_MONO（字体栈见下「字体」）
   ├─ ui/clipboard.ts         copyText（带超时兜底的剪贴板写入）
   ├─ ui/i18n.ts              K + t() 模型（zh-CN/en，扁平键 app.session.*）
   ├─ ui/locales/             文案表（zh-CN 源语言 + en）
   ├─ ui/reactive.ts          useReactive()：组件读 signal 的订阅基座（见对照表）
   ├─ markdown/render.ts      markdown-it 管线：消毒、部件装饰、fence 注册表、shiki、流式补全
   ├─ markdown/index.tsx      Markdown 组件（属性面对齐 nsh TextView，块级 memo）
   ├─ markdown/markdown.css  Markdown 的兜底排版（部件 md-* 类）
   └─ bridge/dev.ts           开发桥：仅 DEV 分支动态 import，生产整棵摇掉
├─ dev/harness-server.mjs     浏览器开发夹具：WS 服务扮演宿主，驱动脚本化后端
├─ public/fonts/              Geist / Geist Mono 可变字体（SIL OFL，OFL.txt 同包）
└─ script/check-dist.mjs      产物清单校验（校验基线；宿主扫目录嵌 qrc）
```

## 界面约定（给移植任务）

### 令牌与主题

- `ui/theme.css` 落了  `app/theme.json` 的 light/dark 全套令牌（值原样），
  经 `@theme inline` 暴露成 Tailwind 的 `--color-*`： 的类名字符串
  （`bg-background`、`text-muted-foreground`、`border-line`、`bg-hover`、
  `bg-inset`、`text-code`、`text-brand`、`bg-up/30`…）**原样可用**；
  `rounded-(--radius)` 这类任意值写法要求的 `--radius/--radius-card/--radius-control`
  定义在 `:root`。
- `token("name")` 在 DOM 里就是 `var(--name)`；`ui/tokens.ts` 提供同名助手，
  名字是令牌表的联合类型。
- 主题切换：`<html data-theme="dark|light">` 由 Store 的 `dark` signal 决定
  （绑定桥时取 `bridge.dark`，`onDarkChanged` 跟随）；`color-scheme` 由
  theme.css 跟随 `data-theme`，滚动条、输入框等原生部件随之切换。
  **不读 prefers-color-scheme**。会话页挂载即绑定（`useThemeBinding`）。
- 与 `Steer/Theme.qml` 的令牌差异见 `docs` 侧的任务汇报；以 nsh 的 theme.json
  为准，Theme.qml 未动。

### 字体

 的 sheet 内容用 Geist / Geist Mono。字体文件**随包自带**：可变字体
（一份文件覆盖全部字重）放在 `public/fonts/`，SIL OFL 1.1 许可证同目录
（`OFL.txt`），`ui/theme.css` 顶部 `@font-face` 引用——宿主（Steer）自己的
`Steer/Theme.qml` 仍是 Menlo/Consolas/monospace，页面字体不依赖宿主注册。
`--sheet-font`/`--sheet-font-mono` 是「Geist 优先 + 系统字体回退」的栈，
Geist 覆盖不到的字形（如 CJK）落到 macOS/Windows/Linux 各自的系统面。
`ui/fonts.ts` 的 `SHEET_FONT`/`SHEET_MONO` 即这两个 var 的引用。

### DOM 原语（ui/nsh.tsx、ui/glyphs.tsx）

移植的载体，不是 nsh 模拟器——只实现会话界面实际用到的名字与最小语义，
TSX 近乎原样搬过来（结构、prop 名、类名字符串都保留）。已实现：

| nsh | 这里的实现 |
|---|---|
| `View` | `div`，默认 flex 列、不收缩。**默认走 base 层类（`data-nsh-view`），不写内联**——内联会压过 Tailwind 的 `flex-row` 等工具类，nsh「类可覆盖默认」的语义就丢了；调用方 `style` 仍走内联压过类 |
| `Text` | `span`（嵌套 Text 即行内 span）；`numberOfLines`（prop 或 style）落 line-clamp |
| `Scroll` | overflow auto 容器；`contentClass`/`contentStyle` 有则包内容层 |
| `If` | `when` + `else`；函数 children 收 `when` 的 accessor |
| `Each` | `of` + `keyOf` + 函数 children（项与下标都是 accessor）。**nsh 的属性名 `key` 被 React 保留剥走，移植时写 `keyOf`** |
| `List` | `ui/list.tsx`：虚拟化（窗口化 + overscan）、行高 ResizeObserver 实测、`scrollToEnd`/`onScroll`（offset/size/contentSize）、header/footer；偏移表在测量后重算（version 进 memo 依赖） |
| `Menu` / `MenuItem` / `Submenu` | `ui/dropdown.tsx`：Radix UI DropdownMenu（MIT）+ 本仓库令牌样式。portal 到 body（不受祖先 overflow 裁剪）、floating-ui 碰撞避让且随视口 resize/scroll 重算、键盘漫游与焦点管理；**非模态**（一次点击即切换菜单）；宽度随内容自适应（`w-max` 上下限、`collisionPadding` 8）；内容被截断时渐隐提示（`data-scroll-more`）；菜单内不出现滚动条 |
| `Input` | `ui/input.tsx`：受控 value/onChange、multiline 自动增高、submitBehavior 三档、**IME 组合期回车不提交**、placeholderColor/selectionColor 走伪元素 |
| `Dialog` | `ui/dialog.tsx`：portal 到 body、aria-modal、焦点圈与归还、Esc/遮罩走 onCancel |
| `Collapsible` | `ui/collapsible.tsx`：open/reveal/content/children，高度过渡，reduceMotion 时静止 |
| `Glyph` | 内联 SVG（20×20 盒、stroke 1.5、round cap/join；stop/more 等填充点照原画）。`GlyphName` 联合类型原样 |
| `Dot` / `Chip` / `motionStyle` / `shadowCard/Raised/Dialog/Inset` | ui/glyphs.tsx，按  ui.tsx 原样 |
| `reduceMotion` | `matchMedia("(prefers-reduced-motion: reduce)")` 的 signal |
| `token(name)` | `ui/tokens.ts` → `var(--name)` |
| `Clipboard` | `ui/clipboard.ts` 的 `copyText(text): Promise<boolean>`（超时兜底 + execCommand 回退）。宿主侧：`javascriptCanAccessClipboard` 开、`javascriptCanPaste` 关（页面不用 readText），`ClipboardReadWrite` 权限请求只放行本应用 qrc 来源（PiSessionSheet.qml） |
| i18n | `ui/i18n.ts` 的 `K` + `t()`；键是扁平键（`app.session.*`），zh-CN 源语言，`navigator.language` 起值、运行中可用 `setLocale` 覆盖 |

公共透传：`testID` → `data-testid`、`tooltip` → `title`、
`accessibilityLabel` → `aria-label`、`onPress` → click（`disabled` 拦截）。

### nsh 写法 → 本仓库写法（对照表）

移植 TSX 时按这张表替换，其余（类名、结构、文案键）原样：

| nsh | 本仓库 | 说明 |
|---|---|---|
| `import { View } from "nsh"` | `import { View } from "../ui/nsh"` | 原语都在 ui/ 下 |
| `import { signal, computed, batch } from "nsh"` | `from "@preact/signals-core"` | 模块外状态照旧 |
| 组件内 `const x = signal(0)` | `const x = useSignal(0)` | 组件内每实例状态 |
| `effect(() => { … })`（组件内） | `useSignalEffect(() => { … })` 或 `useEffect` + core 的 `effect`（返回 dispose 作 cleanup） | app.tsx 的 useThemeBinding 是范例 |
| 组件里读 `x.value` 自动订阅 | **先调 `useReactive()`**，再读 `.value` | signals-react 3.x 的自动订阅依赖 Babel transform（bun test/构建没挂它），官方 fallback 是 `useSignals()`，包成 `ui/reactive.ts` |
| `cleanup(() => …)` | effect 返回值里清理 | |
| `TextView`（markdown） | `ui/markdown` 的 `Markdown` | 属性面见下节 |
| `List`（虚拟化转录列表） | `ui/list.tsx` | 语义对照 nsh 的 ListProps/ListRef |
| `Menu` / `Dialog` / `Input` / `Collapsible` | `ui/dropdown.tsx`（Radix）/ `dialog.tsx` / `input.tsx` / `collapsible.tsx` | |
| `Canvas` / `Overlay` | 未实现 | 加载动画改内联 SVG；弹出层用 Menu/Dialog 的绝对定位 |
| `<If when={x}>{x!.foo}</If>` | **改函数 children**：`<If when={x}>{() => …x!.foo…}</If>` | nsh 的 JSX children 惰性求值，React 的即时求值——可空解引用放在普通 children 里会在 when 为假时崩 |
| `token("name")` | 同名，`ui/tokens.ts` | |
| `locale()` / `followSystemLocale()` | 同名，`ui/i18n.ts` | |

### Markdown（src/markdown/）

`Markdown` 组件的属性面对齐 nsh 的 `TextView`（entry-row.tsx 的用法）：
`markdown`、`options={{ streaming }}`（半开语法按闭合显示：未闭合围栏/行内
记号/数学块补全）、`selectable`、`classes`/`styles`（按部件：root、
heading1–6、code、codeBlock、codeBlockCode、link、blockquote、alert…）、
`streamingCaret`、`codeBlockScrollbar`（本实现默认无滚动条）、`links`
（只支持 `"report"`）、`onLinkPress({ url, modifiers })`（**只上报不导航**，
事件委托在根上 preventDefault）。

- 技术栈：markdown-it（`html: false`）+ GFM 表格/任务列表/脚注（内建 +
  markdown-it-task-lists / markdown-it-footnote）+ GFM alerts（仓库内小规则，
  `> [!NOTE]` 等抬成 `.md-alert-*` 并剥前缀）+ KaTeX（`output: "mathml"`，
  **不随包带字体**）+ shiki（`shiki/core` 细粒度 17 语言、双主题 CSS 变量，
  不阻塞首屏：就绪前落普通 `<pre>`，就绪后自动重渲染）。
- 安全：原始 HTML 关闭；最终 HTML 过 DOMPurify（html + mathMl profile，
  `<style>` 明确禁掉）；`<script>`/事件属性/`javascript:` 不生效；`<img>` 只
  放行 `data:image/(png|jpeg|gif|webp)`，其余删 src 保留 alt
  （`allowRemoteImages` 开关默认关，开了也只放行 http/https）。`svg` 围栏
  按图片嵌入：源码先规整成独立的 SVG 文档，整份编进
  `<img src="data:image/svg+xml,…">`——图片里的 SVG 文档是平台级沙箱（不
  执行脚本、不加载任何外部资源、不响应交互、样式不外泄、画不出自己的
  盒子），不需要再做任何过滤。
- **块级 memo**：文档按顶层 token 块切分，块的成品 HTML 以「装饰的值 + 块源
  文本」为键缓存；追加文本时前缀块源文本不变 → 缓存命中 → React.memo 让
  已渲染块的 DOM 节点身份不变，只有末尾正在增长的块重渲染。装饰（部件
  classes/styles、图片开关）**按值比较**：调用方每次渲染现写
  内联 `styles={{…}}` 也不会让缓存作废（markdown.test.tsx 有证明，断言的是
  块内的段落节点——外层块的 div 由 React 持有，身份天然不变）。mermaid 的
  装配 effect 以「未画出的图源码集合」为依赖：流式期间别的块在长，不会把
  已经在画的图取消掉重来。
- **fence 注册表**（扩展是硬要求）：

  ```ts
  import { registerFence } from "./markdown/render";
  const off = registerFence("mylang", (code, lang) => `<b>受控 HTML</b>`);
  ```

  同步返回 HTML 片段——**受信内容，原样进文档，不经过消毒**；返回 `null`
  表示「不归我画」，退回普通代码块。产物从不进入待消毒的字符串：块的
  HTML 里只留一个空壳（`data-md-slot`），最终消毒与图片过滤做完之后才放
  回壳里，所以嵌套在列表、引用里的围栏同样成立。内置两个：`svg`（输出
  一个 `<img>`，把不可信的 SVG 关进图片沙箱）与 `mermaid`（先显示代码
  占位，组件 effect 里延迟加载库、围栏闭合后渲染，产物直接内联——与 
  等主流做法一致，依赖 mermaid 的 `securityLevel: "strict"`；不要再在外面
  套 DOMPurify 的 SVG profile，它会把 `<foreignObject>` 整段剥掉，节点标签
  全丢）。渲染走模块级串行队列，一张图失败留代码、不挡后面的图。异步
  渲染器的模式同 mermaid：注册一个输出占位容器的 renderer，容器由组件侧
  （或你自己的 effect）装配。
- **A2UI 接缝**：本包未装 `@a2ui/react`。注意它依赖 markdown-it `^14`，
  接入时必须与本仓库（markdown-it 15）统一到同一个大版本。扩展消息走
  Store 的 `customEntries(id, customType)` / `extensionEvents`（README 下文），
  界面挂载可复用 mermaid 的「占位容器 + 组件侧装配」模式。

### 会话页骨架（src/app.tsx）

结构：转录区在上、composer 停底部。三态：桥连不上
（`bridge-error` + 重试）、快照在途（`session-loading`）、会话中断
（`session-error` + 重试，`sessionState === "interrupted"` 且带原因）。绑定
只在页面装载时发生一次（`useBindOnce` → `bindBridgeFromHost()`；测试直接
`bindBridge(FakeSessionBridge)`）。稳定的 `data-testid`：`session-page`、
`transcript`、`composer`、`bridge-error`、`session-error`（端到端自检 SC 组
靠它们定位）。

## 启动顺序（docs/pi-harness-protocol.md §5）

`bindBridge(bridge)`：接上桥的信号 → 发 `get_state` 与 `get_entries` 取快照
→ `get_entries` 的条目按「根到 leafId 的当前分支」重放（`visibleBranch`，压缩处
按 Pi 自己的 buildContextEntries 规则截断）→ `loaded` 置位、`sessionState` 就绪。
之后实时内容靠 agent 事件流（**常规消息落盘不发 `entry_appended`**，见下）；
页面重载时宿主重新 `open`，再走一遍快照。

### 线上事件时序（对照 Pi SDK 1.5.0 源码核实，归约按它设计）

一次带工具调用的 prompt：

```text
agent_start → turn_start
→ message_start（用户消息）→ message_end
→ message_start（助手消息，content 为空）→ 若干 message_update → message_end
→ tool_execution_start / update / end
→ message_start（工具结果，role toolResult）→ message_end
→ turn_end（message 与 toolResults）→（还有下一轮则 turn_start 重复）
→ agent_end → agent_settled
```

三条要点（transcript.test.ts 的「线上时序」组与 sessions.test.ts 的中止测试各有一条
针对性测试）：

1. `message_start`/`message_end` 不只用于助手消息——用户消息与工具结果消息也有，
   按 `message.role` 区分。用户消息的事件认领乐观行（重键为 `user:<timestamp>`）；
   助手消息在 `message_end` 用完整消息定稿（`assistant:<timestamp>`）；工具结果
   消息定稿工具卡。
2. **这条序列里没有 `entry_appended`。**【源码】Pi 1.5.0 的 `_handleAgentEvent` 在
   `message_end` 时发事件、落盘，到此为止；`entry_appended` 只对特殊条目发出
   （扩展自定义条目、压缩边界草稿、上下文编辑、虚拟模型状态、缓存预热）。早先按
   「每条消息后跟一条 `entry_appended`」设计，用户的首条消息等不到认领、被助手
   回复挤到后面——测试桩也照错误前提写，单测与自检全绿却对着虚构的协议。
3. 被中止时：助手消息以 `stopReason: "aborted"` 结束，`turn_end` 的 `toolResults`
   为空数组，然后 `agent_end`、`agent_settled(aborted: true)`——部分文本照常落行，
   不产生工具卡，会话回 `"ready"`（用户自己按的停，不是 `"interrupted"`）。

## Store 的 API（src/store/sessions.ts）

| 读 | 说明 |
|---|---|
| `views` / `viewFor(id)` | 会话投影，按 pi 会话 id |
| `boundId` | 当前绑定的会话 id（桥的 sessionId 即视图的键；路由参数只是装饰） |
| `sessionModels` | 模型选择器：`{ status, data?, error? }` |
| `pendingUi` | 等待应答的界面请求：`{ sessionId, request, toolCallId? }`。请求带 `timeout`（毫秒）时页面侧计时，到点撤卡、重算会话态、**不发应答**（见下） |
| `extensionEvents` | 扩展事件流（见下「A2UI 预留缝」） |
| `customEntries(id, customType?)` | 按 customType 读 type 为 "custom" 的会话条目；实时到达的条目按条目 id 去重、与快照合并 |
| `bridgeError` | 连接桥本身失败的原因（不在 Qt 宿主里等） |
| `dark` | 外壳主题（绑定时取桥，`onDarkChanged` 跟随） |

| 动作 | 说明 |
|---|---|
| `bindBridgeFromHost()` | 连 QWebChannel 并绑定（页面挂载时一次） |
| `send(text)` / `steer(text)` / `followUp(text)` | 发 prompt / steer / follow_up（乐观行 + 收领已处理） |
| `stop()` | abort |
| `answerSelect(id, value)` / `cancelUi(id)` / `respondUi(id, build)` | 应答界面请求 |
| `loadSessionModels(id?, force?)` / `chooseSessionModel(id, p, m)` / `setThinkingLevel(id, level)` | 模型与档位 |
| `loadCommands(id?)` | 斜杠命令清单（Pi 广告的命令在内）；快照落定后 Store 自动调用，无需界面驱动 |

两条超时都在页面侧结算：

- **界面请求**：`select`/`confirm`/`input` 带 `timeout`（毫秒）时，到点把该请求
  从 `pendingUi` 撤下、重算会话态（挂起请求等阻塞位解除），**不发应答**——Pi
  侧的 runtime 自己到点按取消结算，页面再回 `cancelled` 反而与它的结算相撞。
- **快照**：`get_state`/`get_entries` 在 15 秒内没回来按失败处理
  （`sessionState` 落 `"interrupted"` + 原因），失败面与页脚错误行都能重试。

### 视图模型

转录行模型（store/transcript.ts）：
`UserEntry`、`AssistantEntry`、`ToolEntry`、`NoteEntry`、`TranscriptDraft`、
`TranscriptState`（含 `appendAt` 的摆放语义、`pending:` 乐观行、settle 认领）。
`PiMeta`、`ToolMeta`、`ToolStatus`、`DiffBlock` 另见各类型注释。填充差异：

- `PiMeta.model`：来自消息本身的 provider/model。
- `ToolEntry.title`：这条线上没有 distro 生成的标题，恒为工具名；界面层想更好看
  可以在渲染时从 `rawInput` 派生。
- 工具卡事实（`toolKind`、`diffs`、`locations`、`meta.exitCode/truncated/totalLines/
  fullOutputPath`）由 Store 从 Pi 原生数据派生（`deriveToolFacts`，实时与快照同一出口）。
- 工具卡的到达时机：`toolcall_start`（模型开始吐调用）不动行；卡由
  `tool_execution_start` 落。
- 行的定稿：助手行以 `message_end` 定稿（不是条目到达）；落盘条目只在快照里出现，
  按消息 `timestamp` 对回实时行（Pi 的常规消息不发 `entry_appended`）。

会话视图（SessionView）的字段：`id`、`path`、
`cwd`、`name`、`transcript`、`streaming`、`compacting`、`interrupted`、`loaded`、`loading`、
`model`（SessionModelInfo）、`thinkingLevel`、`configOptions`、`commands`、
`queued`、`sessionState`
（六值枚举一致）、`error`。例外：`usage`（pi-ai Usage 原样）与
`contextUsage`（SessionContextUsage，tokens 按 Pi 自己的 calculateContextTokens
同式）不进 SessionView——它们走**用量专线** `sessionUsage`（`usageFor(id)` 读）：
流式期间 message_update 的高频 usage patch 只换这条 signal，不整体替换 views，
订阅 views 的界面（composer、对话树）不随 token 读数抖动；读用量的组件自己
订阅专线（composer 页脚的上下文读数是唯一消费面）。

**本包自定的字段与差异**：

| 字段 | 说明 |
|---|---|
| `customEntries` | type 为 "custom" 的会话条目原样保留（分支顺序，按条目 id 去重、与快照合并）；A2UI 声明式界面消息大概率落在这 |
| `editorText` | `set_editor_text` 带来的 composer 预填：一次性信箱，composer 经 `takeEditorText(id)` 取走即清（命令语义：每到达一次应用一次，组件重挂不会重现过期的预填）；应用时写入输入框并聚焦 |
| `status` | `setStatus` 请求的状态文字，按 statusKey；composer 停靠栈（dock）一行安静状态文字（`session-status`），多键以「 · 」连接 |
| `widgets` | `setWidget` 请求的只读文本行（`session-widget`）：默认在输入框上方，`placement: "belowEditor"` 时在输入框与页脚之间，按 widgetKey |
| `configOptions` | 这条线路没有 ACP 选择器，用 Pi 自己的数据合成：快照就绪后发 `get_available_thinking_levels`，产出 id 为 `"thought_level"` 的一项（形状：name "Thinking"、options 的 name 即档位字符串、currentValue 跟随 `thinkingLevel`）；`set_thinking_level` 成功与 `thinking_level_changed` 事件刷新现值，换模型后重新拉取。模型选择不走 configOptions（读 `model` 与 `sessionModels`） |
| `sessionState` | 不产生 `"dead"`（本链路按需拉起进程，失败用 `"interrupted"` 表达）；快照失败也是 `"interrupted"` |
| `compacting` | 压缩进行中（issue_10）：`compaction_start` 置位，`compaction_end` 或 compaction 条目到达清（boundary-draft 路径不发 end，双清幂等）；快照 `get_state` 的 `isCompacting` 种初值。页脚画安静的进行中行（`session-compacting`）。压缩摘要落 note 泳道但带来源标识（`NoteEntry.source: "compaction"`，archive 图标 + 「压缩摘要」标签）；`/compact [instructions]` 的自定义指令经 RPC `customInstructions` 透传（Pi TUI parity） |

### 重载时序（宿主现状）

页面连上通道后的第一条命令触发 open，open 会先重放在途一轮的全部事件行
（页面据此建实时行），页面自己发的 `get_entries` 快照应答在其后才到。Store 按
`mergeSnapshot` 合并：快照从分支重建，按（role, timestamp）与 `toolCallId` 对回
实时行——沿用实时行的 id、补 `entryId`；对不上的实时层（草稿、未消化的乐观行、
执行中的卡）带回来——界面无需关心这个先后。

### A2UI 预留缝（User 定的扩展要求）

1. **custom 条目**：`entry_appended`/快照里 type 为 `"custom"` 的条目不进转录但
   不丢，原样存在 `viewFor(id).customEntries`（分支顺序，实时条目按条目 id
   去重并与快照合并）；`customEntries(id, customType)` 是读取/订阅入口。
2. **扩展事件流**：`extensionEvents` signal 收两种线上不认识的负载——method 不在
   九种已知界面请求之列的 `extension_ui_request`（kind `"uiRequest"`），以及 type
   不在已知事件之列的行（kind `"line"`）。不报错，保留最近 500 条（环上限，防长寿命 sheet 无界增长），页面可订阅。没有 `type`
   字段的行视为畸形帧，按 transport.md §3.2 丢弃。
3. **行种类**：新增转录行（例如承载界面的行）用 declaration merging 并入
   `EntryKinds`（store/transcript.ts，与 Pi SDK 的 `CustomAgentMessages` 同一模式）：
   `declare module "<路径>/transcript" { interface EntryKinds { surface: { kind: "surface"; id: string; … } } }`。
   约定 kind 用字面量、id 必带；四种内建行与通用逻辑（摆放/渲染/搜索）不用改。
   transcript.test.ts 里有完整示例。

## 测试

```sh
bun install                       # 仓库根
bun run test:pi-app               # = cd pi-app && bun test（DOM 组件测试）
bun test ./pi-harness ./contracts # 后端与 contracts（根 bunfig，无 DOM）
bun test                          # 两者都跑（根 package.json 的 test 同款）
bun run typecheck                 # 三包 tsc --noEmit
```

组件测试文件 `*.test.tsx` 与源码同目录；`pi-app/bunfig.toml` 的 `[test]
preload` 注册 happy-dom 全局、关闭延迟装载的重依赖（shiki/mermaid——测试
断言结构）、把 DOMPurify 换到 jsdom 的 window（happy-dom 的 DOM 实现与
DOMPurify 不全兼容，白名单会坏；生产用真实 WebView 的 window，无此问题）。

## 构建与产物

宿主扫 `pi-app/dist` 目录嵌进 qrc（CMake `file(GLOB_RECURSE …
CONFIGURE_DEPENDS)`）；产物清单是**校验基线**，不是宿主的读取源——入口
chunk 恒为 `app.js`、CSS 恒为 `app.css`、路径相对（`base: "./"`）。重依赖
独立 chunk、文件名固定：`manualChunks` 命名 + `chunkFileNames` 函数
（mermaid 包内部预拆的图型 facade 剥掉内容哈希）。`bun run build` 末尾接
`node script/check-dist.mjs` 守这道门禁（清单 `script/dist-manifest.json`，
内容变化时 `--write` 重新生成后 review）：vite 哪天吐个带哈希的 chunk，
构建当场失败，不会让宿主少嵌一个文件。

CMake configure 期就会构建前端（`build:pi-app`），缺 bun/vite 即
`FATAL_ERROR`——纯 C++/QML 改动也需要整套 JS 工具链在场（Q26 的取舍：
产物与宿主同构建，不留「忘了重构建前端」的缝）。
实测清单（`bun run build`）：

| 文件 | 体积 | 说明 |
|---|---|---|
| `index.html` | 0.6 kB | 页面壳（内联 data: favicon） |
| `app.js` | 481 kB | 入口（React、Store、原语、界面） |
| `app.css` | 21 kB | Tailwind + 令牌 + Markdown 排版 + @font-face |
| `katex.js` | 521 kB | 数学（MathML 输出，不带字体） |
| `shiki.js` | 1267 kB | 高亮（动态 import，代码块闭合后才加载） |
| `mermaid.js` | 4907 kB | 图（动态 import；含全部图型与 langium，后续可按需裁剪） |
| `chunk-*.js` ×17 | 各 ~50 B | mermaid 图型 facade + 运行时胶水 |
| `fonts/*.woff2` ×2 + `OFL.txt` | 141 kB | Geist / Geist Mono 可变字体与许可证 |

```sh
bun install            # 仓库根
cd pi-app && bun run typecheck && bun run build && bun run check:dist
```

## 对话界面（session/）与有意偏差

组件按参考设计近乎原样落地（结构、类名、testID、文案键
保留）。数据层照实适配本线的 Pi 原生 RPC，不做转接层。有意偏差：

- **工具卡的「在编辑器打开」「打开完整输出」不画**：依赖外壳给 sheet 应用的
  打开文件通道（尚未有）；截断事实行保留总行数。
- **`⋯` 菜单的三条 lanes 做成真的**：排队/引导切换下一次提交走 follow_up 还是
  steer，中断即 stop（nsh 源码里这三条只合菜单）。
- **斜杠本地命令只留 /model、/thinking、/compact、/quit、/rename**（Pi 原生
  compact 命令；/quit 经外壳通道关本 sheet；/rename 经 set_session_name 改
  会话标题）；/clear、/new、/resume 依赖外壳通道，不画。
- **会话横幅只画模型与思考档位**：`pi <版本>`、skills/extensions/warnings 计数
  这条线上没有数据源。
- **composer 的扩展请求落点**：`set_editor_text` 是命令，到达即预填草稿并
  聚焦（预填从 store 取走即清）；`setStatus` 渲染成停靠栈（dock）一行安静状态文字（`session-status`，多键
  「 · 」连接）；`setWidget` 渲染成只读文本行（`session-widget`），默认在
  输入框上方、`placement: "belowEditor"` 时在输入框与页脚之间；斜杠命令的
  描述按当前语言懒取（切语言后下次展开候选即新文案）。
- 单条助手文本超 10 万字符只渲染开头，「显示全部」按条目 id 展开。

## 端到端自检（SC 组）与浏览器开发夹具

- 自检 SC 组（`STEER_SELFTEST_SCRIPTED_HARNESS=1`，已入 `make selftest-all`）：
  脚本化后端驱动真实页面——事件序列、中止、隐藏再切回的重放、
  composer 打字 + 真实鼠标发送、剪贴板写入、错误行、全程 JS 控制台无错误。
  真实鼠标命中虚拟化列表由工具卡折叠柄断言；复制按钮用 DOM click 触发
  （行高沉降期的瞬态重叠会让真实点击落空），权限放行与 writeText 仍走真实路径。
- 浏览器开发夹具：`bun run dev:harness`（WS 服务扮演宿主：懒启动、hello/open、
  路由信封、命令排队、重载重放）+ Vite dev server；页面 DEV 分支经 `bridge/dev.ts`
  连它。URL 参数 `?session=`、`?cwd=`、`?dark=1|0`、`?reset=1`。
  `bun run dev:all` 并行起两者（仓库根 `bun run dev:pi-app`）。

## 依赖

| 包 | 版本 | 许可 | 用途 |
|---|---|---|---|
| react / react-dom | 19.3.1 | MIT | UI |
| react-router | 8.5.3 | MIT | hash 路由 |
| @preact/signals-core | 1.14.5 | MIT | signals 与 effect |
| @preact/signals-react | 3.12.0 | MIT | 组件订阅（经 ui/reactive.ts 的 useSignals） |
| @steer/pi-contracts | workspace | 私有 | 线上行与 RPC 形状 |
| markdown-it | 15.0.3 | MIT | Markdown 解析（html:false） |
| markdown-it-task-lists | 2.1.1 | ISC（与 MIT/BSD 等价的宽松许可） | GFM 任务列表 |
| markdown-it-footnote | 4.0.0 | MIT | 脚注 |
| @vscode/markdown-it-katex | 1.1.2 | MIT | 公式（output: mathml） |
| katex | 0.19.1 | MIT | TeX 排版（MathML 输出，不带字体） |
| dompurify | 3.5.0 | Apache-2.0 OR MPL-2.0 | 消毒（双许可取 Apache-2.0） |
| @radix-ui/react-dropdown-menu | 2.2.1 | MIT | 菜单行为（portal、碰撞避让、键盘漫游）；样式自写 |
| @codemirror/autocomplete | 6.20.3 | MIT | composer 补全（suggest widget、键盘道） |
| @codemirror/commands | 6.11.1 | MIT | defaultKeymap / history / insertNewlineAndIndent |
| @codemirror/state | 6.7.6 | MIT | EditorState / Compartment / Prec |
| @codemirror/view | 6.43.14 | MIT | EditorView / theme / domEventHandlers |
| shiki | 4.6.0 | MIT | 代码高亮（shiki/core 细粒度、动态加载） |
| mermaid | 12.3.0 | MIT | 图（动态加载） |
| vite | 8.4.0 | MIT | 构建 |
| @vitejs/plugin-react | 6.3.0 | MIT | React 插件 |
| tailwindcss / @tailwindcss/vite | 4.3.5 | MIT | 样式 |
| typescript | 5.9.3 | Apache-2.0 | 类型检查 |
| happy-dom / @happy-dom/global-registrator | 21.0.4 | MIT | 组件测试的 DOM |
| jsdom | 31.0.1 | MIT | 测试里给 DOMPurify 当根 window |
| @testing-library/react | 16.3.3 | MIT | 组件测试 |
| @types/react、@types/react-dom、@types/markdown-it、@types/jsdom | 19.3.3 / 19.3.0 / 14.2.0 / latest | MIT | 类型 |

插件的 peer 依赖核实过：`@shikijs/markdown-it` 与 `@vscode/markdown-it-katex`
peer 的是可选的 `markdown-it-async ^2.2.0`（不 peer markdown-it 本体），与
markdown-it 15 无冲突；`@shikijs/markdown-it` 因设计上绑定 markdown-it-async
分叉而**未采用**（改用 shiki 同步 `codeToHtml`），依赖已卸载。

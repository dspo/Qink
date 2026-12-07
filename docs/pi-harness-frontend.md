# 会话 sheet 的前端

## 1. 结论

每个会话 sheet 是一个 `WebEngineView`，里面跑一个 React 应用（`pi-app/`：React 19、TypeScript、Vite、Tailwind CSS 4、基于 signals 的 Store）。Store 把 Pi 的事件流和会话记录归约成转录行，界面组件直接读 Store 的 signals。

界面按参考设计近乎原样落地。Markdown 用 markdown-it 管线，围栏渲染器可注册。不用 assistant-ui。

自研的只有 Store。Store 是投影，权威在后端和会话文件。

## 2. 选型

### 2.1 为什么不用 assistant-ui

决策记录 Q2 原定 assistant-ui。后来定了两件事，它就不合适了：

- **界面要复刻参考设计。** 参考设计的转录是行模型（用户横幅、Markdown 回复、工具卡、通知行），assistant-ui 是消息加部件的模型。两者不对应，接它等于在中间再立一层翻译，而这层翻译没有换来任何东西：assistant-ui 的现成组件一个都用不上。
- **Markdown 要可扩展。** 后续要渲染 LaTeX、SVG、mermaid，还要方便接 A2UI。assistant-ui 的 Markdown 走 react-markdown，A2UI 的渲染器建立在 markdown-it 上，两边不是一套。

所以渲染层完全自持，Markdown 直接建在 markdown-it 上。

### 2.2 依赖

运行时：

| 包 | 版本 | 许可 | 用途 |
|---|---|---|---|
| `react`、`react-dom` | 19.3.1 | MIT | 界面 |
| `react-router` | 8.5.3 | MIT | hash 路由 |
| `@preact/signals-core`、`@preact/signals-react` | 1.14.5、3.12.0 | MIT | 响应式状态 |
| `markdown-it` | 15.0.3 | MIT | Markdown 解析 |
| `markdown-it-task-lists`、`markdown-it-footnote` | 2.1.1、4.0.0 | ISC、MIT | GFM 的任务列表与脚注 |
| `@vscode/markdown-it-katex`、`katex` | 1.1.2 | MIT | 公式，纯 MathML 输出，不随包带字体 |
| `dompurify` | 3.5.0 | Apache-2.0 | 消毒 |
| `shiki` | 4.6.0 | MIT | 代码高亮，延迟加载 |
| `mermaid` | 12.3.0 | MIT | 图，延迟加载 |

开发与测试：Vite 8.4.0、Tailwind CSS 4.3.5、TypeScript 5.9.3、happy-dom、`@testing-library/react`。`@steer/pi-contracts` 是同一仓库的工作区包。

版本范围（`^`）声明在 `pi-app/package.json`，具体版本锁在仓库根的 `bun.lock`。**A2UI 接入时注意**：`@a2ui/react` 依赖 markdown-it `^14`，必须与这里统一到同一个大版本。

## 3. 结构

- **一个 sheet 一个视图，一个 React 应用实例。** 一个视图对应一个渲染进程。
- **分层。** 桥适配（`bridge/`）把 QWebChannel 对象包成 `SessionBridge` 接口，RPC 客户端（`rpc/`）给命令配 id、按形状分流，Store（`store/`）归约，界面组件（`ui/` 原语、`session/` 对话界面、`markdown/`）只读 signals、只调动作。页面发的、收的都是纯 Pi JSON 行，地址在宿主侧的路由信封上。
- **对话界面按参考设计落地。** `session/` 下 chat-view、entry-row、tool-block、thinking-block、composer、elicitation、slash、copy-button、session-banner、history-loading，结构、类名、testID、文案键保留；数据层照实适配 Pi 原生 RPC。有意偏差清单在 `pi-app/README.md`（打开文件按钮、⋯ lanes、斜杠本地命令、横幅事实、单条上限）。
- **桥即地址。** 页面在功能上不依赖路由参数。hash 路由（`/containers/<容器 id>/pi-sessions/<会话 id>`）只是宿主留下的定位方式，视图的键是桥的 `sessionId` 属性。
- **Store 是投影。** 页面任何时候都可以丢弃，重建时先连通道，发 `get_state` 与 `get_entries` 取快照；实时内容靠 agent 事件流（常规消息落盘不发 `entry_appended`，见 §4.2）。
- **消息列表是线性的。** Pi 的会话是树（分支、切换、上下文压缩），首版只呈现当前分支。

### 3.1 构建接线

前端产物是原生应用的构建输入，接线在 `CMakeLists.txt`：

| 环节 | 做法 |
|---|---|
| 前置检查 | configure 时查 `bun` 与 `vite`，缺了给出可执行的提示（先 `bun install`） |
| 首次构建 | `pi-app/dist` 不存在时在 configure 阶段构建一次，再扫目录 |
| 增量 | stamp 文件加依赖集合（`pi-app/src`、`contracts/src`、配置、锁文件），源码没变不重跑 |
| 打包 | `file(GLOB_RECURSE … CONFIGURE_DEPENDS)` 扫整个 `dist`，`qt_add_resources` 到前缀 `/steer/pi-app` |
| 顺序 | `add_dependencies(Steer pi-app-build)`：rcc 排在前端构建之后。【实测】`build.ninja` 里 rcc 步骤 order-only 依赖 `pi-app-build` |
| 同一次构建到位 | dist 文件声明为前端构建步的 `OUTPUT`。【实测】只靠 order-only 依赖时 ninja 在构建**开始**时判定脏净，rcc 会拿到上一份 dist（慢一拍）；声明成产出后 ninja 链式调度：前端构建 → rcc → 编译 |

产物文件名固定、可枚举，因为宿主要逐文件嵌进 qrc：入口恒为 `app.js`，CSS 恒为 `app.css`，延迟加载的重依赖（`mermaid.js`、`shiki.js`、`katex.js`）各自成 chunk。页面从 `qrc:///steer/pi-app/index.html` 加载，资源引用都是相对路径。

## 4. 视图模型

视图模型是界面组件的唯一数据面。

### 4.1 转录行

`UserEntry`、`AssistantEntry`、`ToolEntry`、`NoteEntry`，加一层流式草稿（`TranscriptDraft`）。`transcriptRows()` 把草稿排在正确的位置。未来的行种类（例如承载 A2UI 界面的行）用 declaration merging 并入 `EntryKinds`，四种内建行与通用逻辑不用改。

### 4.2 事件流与会话记录是两层

- **事件流**是实时的：增量、工具调用的开始与结束、队列变化。
- **会话记录**是持久的：Pi 把每条消息落进会话文件，页面加载时经 `get_entries` 一次读出。

**常规消息落盘不发 `entry_appended`。**【源码】Pi SDK 1.5.0 的 `_handleAgentEvent` 在 `message_end` 时先发事件、再 `appendMessage` 落盘，到此为止。`entry_appended` 只对特殊条目发出：扩展追加的自定义条目、压缩边界草稿、上下文编辑、虚拟模型状态、缓存预热。Pi 自己的 TUI 也直接从事件流渲染消息。

所以实时行完全以事件为准，`message_end` 即定稿：

- 用户的消息发送时先落乐观行；后端消化它时 agent loop 发出用户消息的 `message_start`、`message_end`，Store 据此认领乐观行，重键为 `user:<timestamp>`。
- 助手消息在 `message_start` 开草稿，`message_end` 用完整消息落定稿行 `assistant:<timestamp>`。工具卡由 `tool_execution_*` 与工具结果消息驱动。
- 落盘条目里的消息就是事件里那个对象，`message.timestamp` 两边一致。这是重载时对齐的钥匙：在途一轮先重放，页面据此建实时行；快照后到，Store 按（role, timestamp）与 `toolCallId` 把快照条目对回实时行，沿用实时行的 id、补上 `entryId`；对不上的实时层（草稿、未消化的乐观行、执行中的卡）带回来。
- 排队的消息（流式中发出的 steer、follow_up）乐观行标 `queued`，新行排在它们之前；空闲时发的首条消息不标，无论事件顺序如何都不会被助手行越过。

历史和实时走同一个归约函数。线上时序对照 Pi SDK 1.5.0 的源码核实（SDK 的 `agent-loop.js` 与 AgentSession 的 `_handleAgentEvent`）。一次带工具调用的 prompt：

```text
agent_start → turn_start
→ message_start（用户消息）→ message_end
→ message_start（助手消息，content 为空）→ 若干 message_update → message_end
→ tool_execution_start / update / end
→ message_start（工具结果，role toolResult）→ message_end
→ turn_end（message 与 toolResults）→（还有下一轮则 turn_start 重复）
→ agent_end → agent_settled
```

三条要点：

1. `message_start`、`message_end` 不只用于助手消息，用户消息与工具结果消息也有，按 `message.role` 区分。
2. 这条序列里没有 `entry_appended`。若 `entry_appended` 带来 `type: "message"` 的条目（未来的 SDK），只当幂等确认：补 `entryId`，不产生重复行。
3. 被中止时：助手消息以 `stopReason: "aborted"` 结束，`turn_end` 的 `toolResults` 为空，然后 `agent_end`、`agent_settled(aborted: true)`。部分文本照常落行，不产生工具卡。

排队的 steering 与 follow-up 各成一个后续 turn（`turn_start` 起），与真实 loop 一致；中止的 run 不消化队列。

### 4.3 工具卡的事实从 Pi 的数据派生

 的工具卡事实（种类、diff、位置、退出码、截断信息）由它的 distro 显式提供。这条线上它们在 Pi 自己的数据里：`tool_execution_*` 事件的 `result.details` 与 `partialResult.details`，快照里 toolResult 消息的 `details`（整条消息落进会话文件，所以重放也有）。Store 在唯一的出口 `deriveToolFacts` 里派生，实时与快照给出同样的输入，卡片逐字段相同：

| 字段 | 来源 |
|---|---|
| `toolKind` | 工具名：`bash`→execute、`read`→read、`edit`→edit、`write`→write、`grep`/`find`/`ls`→search；扩展与 MCP 工具缺省，界面走「其他」正文 |
| `diffs` | `edit` 的 `details.patch`（unified），每个 hunk 一块 |
| `locations` | `read`/`edit`/`write` 的参数 `path` |
| `meta.exitCode` | `bash`：Pi 追加的状态行 `Command exited with code N`，取 N 并从输出里移出；正常结束为 0；中止与超时缺省 |
| `meta.truncated`、`totalLines`、`fullOutputPath` | `details.truncation` 与 `details.fullOutputPath` |
| `meta.details` | Pi 的 details 原样保留（模型可控数据，只搬运不解释） |

### 4.4 会话视图

`SessionView` 的字段：`transcript`、`streaming`、`compacting`、`interrupted`、`loaded`、`loading`、`model`、`thinkingLevel`、`configOptions`、`commands`、`queued`、`sessionState`、`error`。模型、思考档位、队列这些不进消息列表，放进这里，供 composer 的菜单和状态条使用。例外：`usage` 与 `contextUsage` 走用量专线 `sessionUsage`（`usageFor(id)` 读），不进 SessionView——流式的高频 usage patch 只换那条 signal，不整体替换 views（composer 与对话树不随 token 读数抖动）。

这条线上自定的部分：

| 字段 | 说明 |
|---|---|
| `configOptions` | 没有 ACP 选择器，用 Pi 自己的数据合成 `thought_level` 一项（`get_available_thinking_levels`） |
| `customEntries` | type 为 `custom` 的会话条目原样保留，A2UI 的声明式界面消息大概率落在这里 |
| `editorText`、`status`、`widgets` | 扩展界面请求 `set_editor_text`、`setStatus`、`setWidget` 的落点 |
| `sessionState` | 不产生 `dead`，失败用 `interrupted` 表达 |
| `compacting` | 压缩进行中（issue_10）：`compaction_start` 置位、`compaction_end` 或 compaction 条目到达清（boundary-draft 路径不发 end，双清幂等），快照 `isCompacting` 种初值；页脚画进行中行。压缩摘要的 note 行带来源标识（`NoteEntry.source: "compaction"`）；`/compact [instructions]` 经 RPC `customInstructions` 透传 |

### 4.5 重载时的到达顺序

页面重载后，宿主让页面接上通道后的第一条命令去触发 `open`，后端在 `open` 上重放在途一轮的全部事件行、重发未决的界面请求，页面的快照应答在其后才到。Store 按 `mergeSnapshot` 合并：快照从分支重建，按（role, timestamp）与 `toolCallId` 对回重放建出的实时行，沿用实时行的 id、补 `entryId`；实时层（草稿、未消化的乐观行、执行中的卡、快照里还没有的定稿行）带回来。界面不需要关心这个先后。

**附着进度更早。** **每个会话独立装载**（User 定案：用户视角里每个对话都装载自己的资源，新建与历史会话同一套呈现，后端的进程复用与模型目录缓存不泄漏到 UI）：每次 attach 后端在 open 应答之前发两阶段 `progress`（协议 §4.2），经桥的 `bootState` 属性/信号投给 Store——**投给两个消费面，语义不同**（热重开修订，User 定案：恢复历史 ≠ 重新初始化）：

- **播报清单（`bootPhases`）**：加载屏（HistoryLoading）把它们画成逐行勾选的播报——启动、模型目录、上下文、技能、扩展，技能与扩展名单照 Pi TUI 启动横幅输出。它**只累积本次绑定期间活到的阶段**：绑定时清零，且订阅不回放桥的保留现值——bootState 是保留值，热重开（页签切回，页面重载）时回放它会把上一轮装载的清单画进本次加载屏（用户看到「技能 87 项 ✓」以为在重装，实际只是快照飞行），属事实错误。热重开的加载屏因此只剩「正在恢复对话…」（`K.session.restoring`）一行；冷启动与唤醒重附着（runtime 休眠后重装，阶段活到达）照常播报。标题两态不只看活阶段：无活阶段时以 `bootFacts` 有无分辨「热重开（桥有保留现值，有历史可恢复）」与「从未装载过（新建会话、绑定后的首帧——`bootFacts` 为空）」，后者画「正在加载对话…」，不让「恢复」落到没有历史可恢复的对话上。
- **横幅事实（`bootFacts`）**：会话横幅的已装载清单——上下文/技能/警告/扩展名单默认展开、可折叠，对齐 Pi TUI。它订阅即得 bootState 现值（含上一轮装载的保留值，晚连不丢），绑定时不清、后端退出不清——它描述的是「本会话装载了什么」，跨页签切换/页面重连保留最后已知清单是正确语义。

bootState 现值保留到下一次 attach 才覆盖（open ok 不清空）：warm 进程里 attach（几十毫秒）远早于页面连上 QWebChannel（约 1 秒），清空会让页面永远读不到装载清单。已知降级（如实）：附着进行中页面重载，播报清单缺席——订阅现值分不清「在飞装载」与「上一轮装载」，横幅事实不受影响。模型目录的预取也从 composer 挂载提前到绑定：`get_available_models` 跟着快照命令进 attach 期间的队列，open ok 一放行就应答，用户首点模型 picker 时目录多半已在。

### 4.6 应答是不可信输入

后端应答里的 `data` 先验形状再读。形状不对按失败处理，走的是 `success: false` 那条路，不让页面抛未捕获异常。【实测】测试桩曾对一切命令回 `data: { stub: true }`，页面在 `get_entries` 上崩，而当时的自检只看「页面连上了通道」，照样通过。现在自检多了一条「JS 控制台无错误」。

### 4.7 页面侧的超时

两条超时都在页面侧结算：界面请求带 `timeout`（毫秒）时，到点把请求撤下、重算会话态（挂起请求等阻塞位解除），**不发应答**——runtime 自己到点按取消结算，页面再回 `cancelled` 会与它相撞；快照（`get_state`/`get_entries`）15 秒没回来按失败处理（`interrupted` + 原因），可重试。

## 5. 界面移植

### 5.1 载体

 的界面用 TSX 写在原生 UI 框架 nsh 上。nsh 的样式模型是 Tailwind 类名加 CSS 属性式的 `style` 对象，只是解析到原生视图，所以类名字符串原样可用。移植的规则：

- **一小撮同名 DOM 原语**（`ui/`）：`View`、`Text`、`Scroll`、`If`、`Each`、`List`、`Menu`/`MenuItem`/`Submenu`、`Input`、`Dialog`、`Collapsible`，语义按 nsh 的类型声明核实。这是移植的载体，不是 nsh 模拟器。
- **原语默认走 base 层类，不写内联。**【实测】内联的 `flex-direction: column` 会压过 Tailwind 的 `flex-row` 工具类，所有横排变竖排；base 层在 utilities 层之前，工具类才盖得住默认。调用方 `style` 仍走内联压过类（nsh 语义）。
- **`If` 里的可空解引用必须用函数 children。**【实测】nsh 的 JSX children 惰性求值，React 的即时求值：`<If when={x}>{x!.foo}</If>` 在 when 为假时崩。移植时写 `{() => …}`。
- **页面恒等于 sheet 尺寸。**【实测】高度链锁到视口（html/body/#root 100%），`body overflow: hidden`——滚动只属于页内 List。否则绝对定位的弹出层溢出视口会把文档撑出双向滚动条，浏览器还会自动滚动去「显示」弹出层，看起来像布局不跟手。
- **弹出层在视口内碰撞避让，且随视口变化重算。** 页面画不出 WebEngineView 的矩形（独立渲染进程，合成按 item 裁剪，Qt 原生兄弟按 z-order 遮挡），所以菜单不追求「画出 view」。菜单行为交给 Radix UI DropdownMenu（portal 到 body，不受祖先 overflow 裁剪——早先手搓版二级菜单画在 Scroll 里被裁，点 provider 没反应）：floating-ui 避让在 resize/scroll 时自动重算（User 批注要求）。菜单内不出现滚动条。对话框卡 `max-height: calc(100vh - 32px)` 内滚。自检 SC 组断言菜单整体在视口内且文档滚动区恒等于视口。
- **UI 以参考设计为参考但允许偏离**（User 决定）：观感更好的成熟组件优先（菜单即 Radix + shadcn 观感、本仓库令牌样式）。
- **菜单非模态。**【实测】Radix 菜单默认 modal，打开期间页面其余部分 `pointer-events: none`，点另一个触发器的那一下只被用来关旧菜单——「要点两次」。`modal={false}` 后同一次 pointerdown 既关旧菜单又被目标触发器处理。菜单开着时点发送、对话框按钮、工具卡都一次生效。斜杠候选弹层（CM6 suggest widget）的「点外面关闭」由 CM6 `closeOnBlur` 承担：失焦收起、草稿保留，点外那一下点击照常落地。
- **菜单宽度随内容、内容截断有提示。** `w-max` 加上下限（一级 10–20rem、子菜单 12–16rem，且不越过视口），`collisionPadding` 8px。内容被视口截断时在可滚方向渲染渐隐覆盖层（`data-scroll-more`），滚动条不出现。
- **不画滚动条，不画聚焦描边。**【实测】用户讨厌滚动条与任何「框」的感觉：全局 `scrollbar-width: none`（滚动能力完整保留），输入框与所有元素 `outline: none`；键盘焦点改用底色高亮（`[role=button]:focus-visible`）或链接加粗下划线。那圈「丑陋的亮色边框」是浏览器 UA 对 `:focus-visible` 的默认 outline，不是输入框的 border。
- **有意的偏差**：`Each` 的属性名 `key` 被 React 保留，写成 `keyOf`；nsh 组件里读 `.value` 自动订阅，这里先调一次 `useReactive()`（signals-react 的自动订阅依赖 Babel transform，`bun test` 与构建管线都没挂，两边一致的做法是显式订阅）。
- 结构、类名、`testID`、文案键原样保留；注释改成中文，保留设计意图与 issue 引用。
- **数据层照实适配，不做转接层。** 组件直接读 Store。 有而这条线上没有的数据，按「事实存在才画」省略，不造假。

### 5.2 令牌与主题

`ui/theme.css` 落了  `theme.json` 的 light 与 dark 两套令牌，值原样，经 Tailwind 的 `@theme inline` 暴露成 `--color-*`。与外壳的 `Steer/Theme.qml` 比，颜色的值全部一致，差异只在覆盖面：`Theme.qml` 没有页面的 `secondary`、`input`、`scrollbar-thumb` 等几项。

主题经桥同步：`<html data-theme>` 由桥的 `dark` 属性决定，页面不读 `prefers-color-scheme`，因为它反映的是系统，不是应用主题。

### 5.3 这条线上没有的数据

| 参考界面 | 依赖 | 这里的处理 |
|---|---|---|
| 会话横幅的 `pi <版本>`、skills、extensions、warnings 计数 | distro 的 `_zu/session_banner` | skills/extensions/warnings 计数与明细由附着进度承载（协议 §4.2 的 progress，见 §4.5）——新建对话与 resume 都画，对齐 Pi TUI 启动横幅；`pi <版本>` 前缀仍不画（版本号在宿主消费的 hello 应答里，缝留在这） |
| 计划面板与计划横幅 | `_zu/todos/*` | 统一折叠节（composer/bars/plan.tsx）：摘要行 + 展开体全内联编辑（勾选/提升/移除/添加），侧栏抽屉已退役 |
| ask 卡 | `_zu/ask/*` | 输入道内的作答卡（composer/ask-card.tsx）：阻塞作答不是 bar，不折叠 |
| 子代理名册 | `_zu/subagents/list`/`dispatch`/`abort` + zu.dispatch/zu.delivery 条目 | 统一折叠节（composer/bars/subagents.tsx）：run 单行列表（六态 chip、`stopControl` 能力位驱动的 Stop），行头是**直达入口**——点它请宿主开该运行的只读页签；转录详情在页签里，节不内嵌展开区；底栏派发形，侧栏抽屉已退役 |
| 工具卡的「打开文件」「打开完整输出」 | 外壳的编辑器 sheet | 等外壳给 sheet 应用提供打开 sheet 的通道 |
| `/new`、`/clear`、`/resume` | 外壳的会话与搜索 | 同上 |

例外是 `/quit`：已映射为 composer 本地命令（`session/slash.ts`）。与 Pi TUI 同款精确
匹配——trim 后恰好 `/quit` 才触发，带参数或大小写不同原样进 prompt。触发后经外壳通道
（`bridge/shell.ts` 的 `closeSheet` → ShellBridge 的 `closeSheetRequested` 信号，不带 id，
外壳只关桥自己所属的 sheet）走 `closeTab` 产品路径（终止 drain：空闲即 settled、在跑
问用户——与页签 X 同路；settled 后摘除并立即持久化），runtime 由 drain 优雅释放
（控制面 `close`），会话文件保留。注意当前没有重开的 UI 通路：session sheet id 永远由
`castSheetId` 新铸，侧栏搜索只过滤容器名——重开入口随上表的会话搜索通道（`/resume`）
落地。这是外壳通道上第一个「关自己」的动作。

### 5.4 用户消息导航 rail

转录区左缘的刻度尺（`session/message-rail.tsx`）：一条 user 行一个刻度，hover/focus
出预览气泡，点击跳过去，scroll-spy 加深离视口顶最近的提问。行为规格
（clean-room：参数对齐、实现走本仓库原语与令牌）：

- **几何与恒显示。** 左 12、宽 24；刻度槽 10px，序列复用虚拟化 `List`（长转录 rail 自己
  也窗口化），垂直居中、上下共留 96。只要有提问就恒显示（User 定案：窄容器也不保留
  隐藏态，早期版本的宽度门 <640、左缘热区、overlay 伸出与收回宽限机制已退役）：
  透明底，刻度浮在让出的左内边距上；渲染时转录内容左内边距 24→36，文字不滑到
  刻度下（onEnabled 随 hasTicks 翻转）。
- **刻度态。** 交互（hover/focus）中心起山形梯度：scaleX 2.6/1.7/1.25/1（渲染夹 2）、
  不透明度 1/0.86/0.72/0.58，origin-left 向右长；无交互时 scroll-active 刻度加深
  （foreground @0.9、不拉长）；running 刻度不透明度下限 0.72。淡墨是 foreground 的
  alpha 混合（浅 40% / 深 30%，`message-rail.css` 随主题切换）。
- **气泡。** 开 120ms / 关 80ms 宽限，rail 右 8、宽 320，align-start 纵向夹进转录容器；
  纯文本两段：用户的话 2 行 + 本轮助手回复 3 行（空给兜底文案）；预览 220 字、两段、
  空白折单空格。可移入气泡（宽限内不关）；rail 自己滚动时收起。交互位分 hover/focus
  两源、各清各的：rail 自滚后静止指针可能落在别的刻度上，mountain 过渡改变 hit-test
  发的 pointerleave 只清 hover 源——否则鼠标边界事件会把键盘 focus 刚开的气泡清掉。
  **pointer 触发的 focus 不算 focus 源**（pointerdown 标记、focus 消费；Chromium 点
  button 必落焦点，记进去会让点过一次后山形钉死、气泡关不掉）；键盘 Tab 无
  pointerdown 前置，照旧。离开时待开定时器归位剩余源。tick 的 idle 底色走 class
  （内联 background 会压过 :focus-visible 的底色高亮）。纯图片消息气泡给「N 张图片」。
- **跳转与 spy。** 点击 align-start（smooth，reduceMotion 即 instant）；窗口外的行先
  instant 落估高、等挂载（≤12 帧）再精确落顶。spy 每次滚动事件现读布局：视口内挑起点
  离顶最近的 user 行，无重叠取顶之上最后一条（`resolveActiveUserIndex` 纯函数）。
  刻度是原生 button：aria-label/current（posinset/setsize 对裸 button 不合法，不写），
  focus 开同款气泡。
- **List 的增补。** 偏移表是行区相对的，header + 行间 flex gap + 上内边距占一段滚动
  前缀（inset）：`scrollToOffset`/`scrollToIndex`/`measureScrollPosition` 同口径计入它
  （rail 是第一个消费方，跳转要精确落顶；三者自洽，读出的位置写回去不动）。
  inset 量一次就缓存（两个 rect 随 scroll 一起平移，滚动期是滚动不变量；每个
  onScroll 现量是每事件两次强制布局）：失效入口 = header 观察器回调（横幅展开/折叠、
  定稿自动折叠）与缓存键变化（上内边距/行间 gap 的原始写法、行区是否挂载——空转录
  count=0 不渲染行区，此时**不落缓存**，否则 0 会被永久记住）；无布局环境退化 0。
  `measureLayout`/`rowElement` 是 spy 与跳转的读面。spy 的布局读在滚动驱动的 effect
  里（render 期读 rect 是强同步布局）。测试经 `testHooks.contentInset` 注入（注入优先、
  不入缓存）。

## 6. Markdown

`Markdown` 组件（`markdown/index.tsx`）的属性面对齐 nsh 的 `TextView`：`markdown`、`options.streaming`、`selectable`、按部件的 `classes` 与 `styles`、`streamingCaret`、链接只上报（`onLinkPress`）。

- **安全。** 模型输出是不可信输入：原始 HTML 关闭（`html: false`），最终 HTML 过 DOMPurify（html 与 mathMl profile，`<style>` 明确禁掉），`<script>`、事件属性、`javascript:` 链接一律不生效。链接的点击被拦下，只上报给页面。`<img>` 只放行位图的 data URI，其余删 `src` 保留 `alt`：远程地址可以当追踪信标，默认不发请求（开关 `allowRemoteImages` 默认关）。`svg` 围栏不内联：源码规整成独立的 SVG 文档后整份进 `<img>` 的 data URL——图片里的 SVG 文档是平台级沙箱（不执行脚本、不加载外部资源、不响应交互、样式不外泄、画不出自己的盒子）。【实测】无头 Chrome 的网络事件下，`<script>`、`@import`、CSS `url()`、`<image>`、`<use>`、`<a>`、SMIL 改 `href`、`onload`、`foreignObject` 里的 iframe/img 全部零请求、零脚本执行。
- **围栏注册表。** `registerFence(lang, renderer)` 按围栏语言注册渲染器，新增一种语言不改管线。渲染器的产物是受信内容：不进待消毒的字符串（块的 HTML 里只留空壳 `data-md-slot`），消毒与图片过滤之后才放回；返回 `null` 退回普通代码块。内置 `svg`（图片沙箱）与 `mermaid`（先显示代码占位，围栏闭合后延迟加载库并渲染，产物直接内联——依赖 mermaid 的 strict 级别；套第二层 SVG 消毒会丢节点标签，见[坑清单](pi-harness-pitfalls.md) §1）。公式走 KaTeX 插件，纯 MathML 输出，不需要随包带字体。
- **流式。** 两件事：半开的语法按闭合显示（未闭合的围栏、行内记号、数学块补上结尾）；块级 memo——文档按顶层 token 切块，没变的块保持 DOM 节点身份，只有末尾正在增长的块重渲染。装饰按值比较，调用方每次渲染现写内联 `styles` 也不会让缓存作废。
- **代码高亮。** shiki 不阻塞首屏：高亮器就绪前代码块先落普通的 `<pre>`，就绪后重渲染。双主题，跟随 `data-theme`。代码块闭合后才高亮。
- **单条上限。** 一条助手文本超过 10 万字符时只渲染开头，可展开。先例见[坑清单](pi-harness-pitfalls.md) §2「超大会话内容」。

**A2UI 的接缝**三处：Markdown 的围栏注册表；Store 的 `customEntries(id, customType)` 与 `extensionEvents`（不认识的扩展消息原样保留）；`EntryKinds` 的行种类扩展。

## 7. 扩展界面请求

后端发来一条 `extension_ui_request`：

| `method` | 界面 | 应答 |
|---|---|---|
| `select` | 对话框 | 选中的字符串 |
| `confirm`、`input`、`editor` | 对话框 | `confirmed`、`value` |
| `notify` | 转录里的一行通知，不等应答 | 无 |
| `set_editor_text` | composer 草稿预填并聚焦；命令语义，预填取走即清（`takeEditorText`），重挂不重现 | 无 |
| `setStatus` | composer 停靠栈（dock）一行安静状态文字（`session-status`，多键「 · 」连接） | 无 |
| `setWidget` | 只读文本行（`session-widget`）：默认输入框上方，`placement: "belowEditor"` 时在输入框与页脚之间。dock 的 proximity 阶梯（layers[]）是**内部预留插槽**：上游 SDK 的 `WidgetPlacement` 是闭合联合（本仓契约层「一个字段不改」），待上游支持后再公开为扩展位 | 无 |
| `setTitle` | 经桥的 title 属性上报给宿主（sheet 标题与会话名） | 无 |

请求带 `timeout`（毫秒）时页面侧计时，到点撤卡、重算会话态、不发应答（§4.7）。应答经 `extension_ui_response` 送回，这一轮继续。Pi 那边这是一个阻塞调用：页面关闭或重建时后端重发未决的请求，重试就是重发命令。挂起的请求由 sheet 里的应用自己持有，外壳不管。工具审批卡与它的启发式工具卡配对曾在此节，已随审批门整体移除（Q44）。

## 8. 生命周期与安全

- **隐藏即卸载。** 每个视图是一个渲染进程，真实窗口模式下空白页的渲染进程私有内存约 61 MB。【实测】`SheetHost` 让 body 常驻、切页签不重载，这对浏览器 sheet 是对的，对会话 sheet 太贵。隐藏的会话 sheet 卸载视图，切回来时重建；桥常驻，是路由的落点。
- **渲染进程崩溃后重载页面**，连续重载有次数上限（3 次，间隔递增），避免崩溃循环。
- **安全基线**见[坑清单](pi-harness-pitfalls.md) §2，每一条都有关闭或拒绝的做法。
- **快捷键只在一处定义。** 外壳注册过的组合键，页面永远收不到。【实测】
- **剪贴板。** 页面只用受控写入（`writeText`，复制按钮）。`javascriptCanAccessClipboard` 开、`javascriptCanPaste` 关（页面不读剪贴板）；`ClipboardReadWrite` 权限请求只放行本应用自己的 qrc 来源，其余一律 deny——开关关着时 API 永久挂起（坑清单 §1.3），所以必须应答。自检 SC 组以真实点击 + 宿主侧读系统剪贴板验证。

## 9. 开发与验证

### 9.1 测试

仓库根 `bun run test`：后端与 contracts、脚本化测试后端的测试直接跑；`pi-app` 的组件测试经 `pi-app/bunfig.toml` 预载 happy-dom，用 `@testing-library/react`。根目录的 `bun test` 不经过那个预载，所以两段分开跑。

单测证明不了「在真实引擎里能启动」。两件事补上：

- 自检 P 组的页面冒烟：视图地址、根节点挂载、JS 控制台无错误。探针在视图创建瞬间挂上，装载期的错误不漏。
- 无头 Chrome 加载产物，几分钟内在真实引擎里复现启动问题。

### 9.2 浏览器开发夹具

页面只在 Qt 里才能连上桥。开发夹具让它在 Vite dev server 下也能跑：一个本地服务（`bun run dev:harness`）扮演宿主，spawn 脚本化测试后端（`script/scripted-pi-harness.mjs`），做 hello 握手、`open`、路由信封，经 WebSocket 与页面说话；页面在开发构建里发现不在 Qt 宿主时连它。刷新页面等于「隐藏 sheet 再切回」：后端跨连接保活，再 `open` 时重放在途一轮。生产构建把开发桥整棵摇掉。

剧本按 prompt 的前缀选（`text:`、`tools:`、`bash-fail:`、`bash-truncated:`、`bash-stream:`、`read:`、`edit:`、`write:`、`confirm:`、`input:`、`custom:`、`fail:`、`long:`、`bulk:`、`mermaid:`、`thinking:`），载荷逐字段照 Pi 1.5.0 的源码，文本确定。端到端自检与手工验证用同一套。

### 9.3 端到端自检（SC 组）

`STEER_SELFTEST_SCRIPTED_HARNESS=1`（已入 `make selftest-all`）：脚本化后端驱动真实页面，桥层断言事件序列（条目紧跟各自 `message_end`）、中止、界面请求的重发与重放、隐藏再切回的重放；DOM 层断言 composer 打字 + 真实鼠标发送、工具卡展开、剪贴板写入、错误行、全程 JS 控制台无错误。合成鼠标走标准 item 交付；打字经原生 value setter + input 事件（React 受控输入认这个）。

虚拟化列表的两个实测坑：窗口外的行不挂载，滚到目标要逐屏搜索再收敛；行高测量沉降期的瞬态重叠会让真实点击落到邻行——SC 组以工具卡折叠柄断言真实命中，复制按钮用 DOM click 触发（权限与写入仍走真实路径）。List 的偏移表必须在测量后重算（memo 依赖带 version），否则高于估算的行永久重叠。

SC18 导航 rail（§5.4）：刻度几何（左 12/宽 24）、刻度总数与线上 user `message_end`
按 timestamp 去重后的计数比对（与剧本常量解耦；隐藏切回重放会让同一条事件到两次）、
滚回顶 active 落首刻度、真实 hover 与 focus 出预览气泡、真实点击刻度 align-start 落顶
且 spy 加深。rail 恒显示（User 定案，宽度门退役），窄容器照常常驻断言取代旧隐藏/恢复。
focus 用例先 blur 再 focus——真实点击已落焦点，重复 focus 是 no-op 不发事件。

SC19 高横幅死带（List 窗口化扣 inset）：剧本 resources 填充 120 个技能把横幅撑到
inset ≫ overscan 8 行覆盖，挑一条 bulk 用户消息把行顶精确滚到视口顶下 4px，断言
该节点仍在 DOM 且落在视口顶——这是「首条用户消息消失/消息滚进一块区域被遮挡」
的回归锚（根因：reflow 曾用 raw scrollTop 对行区偏移表定位窗口，header 前缀未扣；
横幅矮时被 overscan 掩盖，loadout 明细撑高 header 后引爆）。inset 缓存的失效由
header 观察器兜住（横幅撑高换键，下一帧重算窗口）。标记走 dataset：被裁重挂是新
节点，标记丢失即判负。

## 10. 未验证

- 中文输入法在 composer 里的候选窗定位和组合输入。
- 切回 sheet 时怎样把焦点交还给 composer。
- 长会话里 Store 与虚拟化列表的内存增长。
- Windows 与 Linux 上的字体回退与滚动条。
- mermaid 在 Qt WebEngine 下的渲染（标签、字体与尺寸测量）。浏览器里已实证内联产物的标签、失败退回与「坏图不挡后面的图」；`qrc:` 来源下还没目视验收。
- shiki 的语言集（chunk 约 1.27 MB）与 mermaid（约 4.9 MB，含全部图型）是否按需裁剪。
- 中文输入法在 Qt WebEngine 里的候选窗定位（浏览器与单测覆盖了组合期回车不提交）。

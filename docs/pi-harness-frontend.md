# 会话 sheet 的前端

## 1. 结论

每个会话 sheet 是一个 `WebEngineView`，里面跑一个 React 应用（`pi-app/`：React 19、TypeScript、Vite、Tailwind CSS 4、基于 signals 的 Store）。Store 把 Pi 的事件流和会话记录归约成转录行，界面组件直接读 Store 的 signals。

界面是 v2（2026-12 重做）：按 shadcn/ui 的设计语言重做，不复刻此前的参考设计；Markdown 走 Streamdown 加 remark / rehype 管线，围栏渲染器可注册。不用 assistant-ui。设计规格见 [pi-app-v2-design.md](pi-app-v2-design.md)，代码的组织方式见 [pi-app/README.md](../pi-app/README.md)。

自研的只有 Store。Store 是投影，权威在后端和会话文件。

## 2. 选型

### 2.1 为什么不用 assistant-ui

决策记录 Q2 原定 assistant-ui。后来定了两件事，它就不合适了（v2 换了界面基准之后，否决理由照样成立，见 Q48）：

- **模型不对应。** 转录是行模型（用户横幅、Markdown 回复、工具卡、通知行、模型分隔行），assistant-ui 是消息加部件的模型。接它等于在中间再立一层翻译，而这层翻译没有换来任何东西：它的现成组件一个都用不上。
- **Markdown 要可扩展。** 要渲染 LaTeX、SVG、mermaid，还要方便接 A2UI。assistant-ui 的 Markdown 走 react-markdown；v2 的管线基座是 remark / rehype（Streamdown），围栏渲染器按语言注册，A2UI 的接缝也留在这层。

所以渲染层完全自持。

### 2.2 依赖

运行时（完整表格、开发与测试依赖、许可见 [pi-app/README.md](../pi-app/README.md) 的「依赖」一节）：

| 包 | 版本 | 许可 | 用途 |
|---|---|---|---|
| `react`、`react-dom` | 19.3.1 | MIT | 界面 |
| `@base-ui/react` | 1.9.0 | MIT | 无样式的行为底座（shadcn/ui 的底座） |
| `@preact/signals-core`、`@preact/signals-react` | 1.14.5、3.12.0 | MIT | 响应式状态 |
| `streamdown`、`@streamdown/math`、`@streamdown/cjk` | 2.8.2、1.1.0、1.0.6 | Apache-2.0 | 流式 Markdown 与两个插件 |
| `shiki` | 4.6.1 | MIT | 代码高亮，延迟加载 |
| `mermaid` | 12.4.1 | MIT | 图，延迟加载 |
| `katex` | 0.19.1 | MIT | 公式，HTML 输出并随包带字体 |
| `lucide-react` | 1.89.0 | ISC | 图标 |
| `@xterm/xterm`、`@xterm/addon-fit` | 6.0.0、0.11.0 | MIT | 后台任务输出的预览终端（懒加载） |
| `@fontsource-variable/geist`、`geist-mono` | 5.3.1 | OFL-1.1 | 字体资产 |

`@steer/pi-contracts`、`@steer/editor`、`@steer/web-sdk` 是同一仓库的工作区包。运行时依赖一律 exact pin，具体版本锁在仓库根的 `bun.lock`。**A2UI 接入时注意**：对齐 remark / rehype 的大版本。

## 3. 结构

- **一个 sheet 一个视图，一个 React 应用实例。** 一个视图对应一个渲染进程。
- **分层。** 桥适配（`bridge/host.ts`）把 `@steer/plugin-shell` 的频道客户端与 `@steer/web-sdk` 的信纸桥包成 `SessionBridge` 接口（页面不感知 WebChannel，Pi 原生对接 qink-plugin-shell 后改），RPC 客户端（`rpc/`）给命令配 id、按形状分流，Store（`store/`）归约。界面分三层：组件层（`components/ui/`，shadcn/ui 生成件与四件对话原语）、Markdown（`components/markdown/`）、会话页（`session/`），都只读 signals、只调动作。设计系统（令牌、字体、刻度）在 `styles/globals.css`。页面发的、收的都是纯 Pi JSON 行，地址在宿主侧的路由信封上。
- **界面按 shadcn/ui 重做，功能一项不丢。** `session/` 下按页面壳、转录行、工具行与思考泳道、导航 rail、选区批注、输入道、计划与子代理、装载块、待答的卡分目录；数据层照实适配 Pi 原生 RPC。保留 v1 的五处交互（user 气泡的表面样式、导航 rail、批注放在 composer、composer 的无边框外观与选择器位置、暂存逐行可见）。pi-app 豁免于全应用的视觉统一，令牌自成一套。
- **频道即地址。** 页面不依赖路由库，宿主装载页面用的入口 URL 不带 hash 路由（Pi 原生对接 qink-plugin-shell 后改，之前是 `/containers/<容器 id>/pi-sessions/<会话 id>` 的定位式路由）；视图的键是频道的 `address`（`channel.address`，即 Pi 的会话 id）。
- **Store 是投影。** 页面任何时候都可以丢弃，重建时先连通道，发 `get_state` 与 `get_entries` 取快照；实时内容靠 agent 事件流（常规消息落盘不发 `entry_appended`，见 §4.2）。
- **消息列表是线性的。** Pi 的会话是树（分支、切换、上下文压缩），首版只呈现当前分支。

### 3.1 构建接线

前端产物是原生应用的构建输入，接线在 `CMakeLists.txt`：

| 环节 | 做法 |
|---|---|
| 前置检查 | configure 时查 `bun` 与 `vite`，缺了给出可执行的提示（先 `bun install`） |
| 首次构建 | `pi-app/dist` 不存在时在 configure 阶段构建一次，再扫目录 |
| 增量 | stamp 文件加依赖集合（`pi-app/src`、进 dist 的 workspace 源码 `contracts/src`、`editor/src`、`framework/web-sdk/src`、配置、锁文件），源码没变不重跑 |
| 打包 | `file(GLOB_RECURSE … CONFIGURE_DEPENDS)` 扫整个 `dist`，`qt_add_resources` 到前缀 `/steer/pi-app` |
| 许可文本 | 字体的 OFL 文本随应用走：macOS 进 bundle 的 `Resources/licenses/`，其余形态进 qrc 与安装目录（台账见 `pi-app/licenses/README.md`） |
| 顺序 | `add_dependencies(Steer pi-app-build)`：rcc 排在前端构建之后。【实测】`build.ninja` 里 rcc 步骤 order-only 依赖 `pi-app-build` |
| 同一次构建到位 | dist 文件声明为前端构建步的 `OUTPUT`。【实测】只靠 order-only 依赖时 ninja 在构建**开始**时判定脏净，rcc 会拿到上一份 dist（慢一拍）；声明成产出后 ninja 链式调度：前端构建 → rcc → 编译 |

产物文件名固定、可枚举，因为宿主要逐文件嵌进 qrc：入口恒为 `app.js`，CSS 恒为 `app.css`；`mermaid.js` 与 `shiki.js` 延迟加载，`katex.js` 随主包加载，各自成 chunk。清单 `pi-app/script/dist-manifest.json` 是校验基线，构建末尾核对。页面从 `qrc:///steer/pi-app/index.html` 加载，资源引用都是相对路径。

## 4. 视图模型

视图模型是界面组件的唯一数据面。

### 4.1 转录行

六种内建行：`UserEntry`、`AssistantEntry`、`ToolEntry`、`NoteEntry`、`SubagentEntry`（子代理交付）、`ModelChangeEntry`（模型切换分隔行），加一层流式草稿（`TranscriptDraft`）。`transcriptRows()` 把草稿排在正确的位置。未来的行种类（例如承载 A2UI 界面的行）用 declaration merging 并入 `EntryKinds`，内建行与通用逻辑不用改。

两处随 v2 加进来的呈现，都只改归约、不改协议：

- **skill 调用只显示命令与参数。** SDK 在 `prompt()` 内把 `/skill:<name> args` 原地展开成带全文的 `<skill>` 标签，落盘与回放都是展开文本。`UserEntry.text` 只留参数，另带 `invocation`；识别从严，不像的一律按普通消息显示。
- **模型切换分隔行。** `model_change` 条目只在「选择确实变了」且「切换之前有模型的产出」时成行，落点紧贴切换之后才开始的第一条助手回复。

### 4.2 事件流与会话记录是两层

- **事件流**是实时的：增量、工具调用的开始与结束、队列变化。
- **会话记录**是持久的：Pi 把每条消息落进会话文件，页面加载时经 `get_entries` 一次读出。

**常规消息落盘不发 `entry_appended`。**【源码】Pi SDK 1.10.0 的 `_handleAgentEvent` 在 `message_end` 时先发事件、再 `appendMessage` 落盘，到此为止。`entry_appended` 只对特殊条目发出：扩展追加的自定义条目、压缩边界草稿、上下文编辑、虚拟模型状态、缓存预热。Pi 自己的 TUI 也直接从事件流渲染消息。

所以实时行完全以事件为准，`message_end` 即定稿：

- 用户的消息发送时先落乐观行；后端消化它时 agent loop 发出用户消息的 `message_start`、`message_end`，Store 据此认领乐观行，重键为 `user:<timestamp>`。
- 助手消息在 `message_start` 开草稿，`message_end` 用完整消息落定稿行 `assistant:<timestamp>`。工具卡由 `tool_execution_*` 与工具结果消息驱动。
- 落盘条目里的消息就是事件里那个对象，`message.timestamp` 两边一致。这是重载时对齐的钥匙：在途一轮先重放，页面据此建实时行；快照后到，Store 按（role, timestamp）与 `toolCallId` 把快照条目对回实时行，沿用实时行的 id、补上 `entryId`；对不上的实时层（草稿、未消化的乐观行、执行中的卡）带回来。
- 排队的消息（流式中发出的 steer、follow_up）乐观行标 `queued`，新行排在它们之前；空闲时发的首条消息不标，无论事件顺序如何都不会被助手行越过。

历史和实时走同一个归约函数。线上时序对照 Pi SDK 1.10.0 的源码核实（SDK 的 `agent-loop.js` 与 AgentSession 的 `_handleAgentEvent`）。一次带工具调用的 prompt：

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

参考实现的工具卡事实（种类、diff、位置、退出码、截断信息）由它的 distro 显式提供。这条线上它们在 Pi 自己的数据里：`tool_execution_*` 事件的 `result.details` 与 `partialResult.details`，快照里 toolResult 消息的 `details`（整条消息落进会话文件，所以重放也有）。Store 在唯一的出口 `deriveToolFacts` 里派生，实时与快照给出同样的输入，卡片逐字段相同：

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

页面重载后，页面接上通道先 `sheet.attach()`（让宿主知道有活页面，补投它不在时攒下的通知）再 `channel.establish()`（= `channel.open`，不带参数 = 复用宿主开频道时的 cwd），后端在 open 上重放在途一轮的全部事件行、重发未决的界面请求，页面的快照应答在其后才到。Store 按 `mergeSnapshot` 合并：快照从分支重建，按（role, timestamp）与 `toolCallId` 对回重放建出的实时行，沿用实时行的 id、补 `entryId`；实时层（草稿、未消化的乐观行、执行中的卡、快照里还没有的定稿行）带回来。界面不需要关心这个先后。

**附着进度更早。** **每个会话独立装载**（User 定案：用户视角里每个对话都装载自己的资源，新建与历史会话同一套呈现，后端的进程复用与模型目录缓存不泄漏到 UI）：每次 attach 后端在 open 应答之前发两阶段 `channel.state`（`state: "loading"` + `data.boot`，协议 §4.2），页面从频道客户端的 `state` 事件与 `stateData` 现值读（`onBootProgress` / `onBootFacts`）——**投给两个消费面，语义不同**（热重开修订，User 定案：恢复历史 ≠ 重新初始化）：

- **播报清单（`bootPhases`）**：加载页把它们画成逐行勾选的播报——启动、模型目录、上下文、技能、扩展，技能与扩展名单照 Pi TUI 启动横幅输出。它**只累积本次绑定期间活到的阶段**：绑定时清零，且 `onBootProgress` 只收订阅后的 state 事件、不回放现值——`data.boot` 是保留值（复用器跨休眠保留），热重开（页签切回，页面重载）时回放它会把上一轮装载的清单画进本次加载屏（用户看到「技能 87 项 ✓」以为在重装，实际只是快照飞行），属事实错误。热重开的加载屏因此只剩「正在恢复对话…」一行；冷启动与唤醒重附着（runtime 休眠后重装，阶段活到达）照常播报。标题两态不只看活阶段：无活阶段时以 `bootFacts` 有无分辨「热重开（桥有保留现值，有历史可恢复）」与「从未装载过（新建会话、绑定后的首帧——`bootFacts` 为空）」，后者画「正在加载对话…」，不让「恢复」落到没有历史可恢复的对话上。
- **装载事实（`bootFacts`）**：转录开头那块**装载块**的数据源——上下文、技能、工具、MCP、扩展、子代理六面的已装载清单与技能警告、扩展错误，默认展开、可折叠，与 pi TUI 的启动横幅同一语义。它订阅即读 `stateData.boot` 现值（`onBootFacts`；含上一轮装载的保留值，晚连不丢），绑定时不清、后端退出不清——它描述的是「本会话装载了什么」，跨页签切换/页面重连保留最后已知清单是正确语义。

`data.boot` 现值保留到下一次 attach 才覆盖（宿主与频道都不清空）：warm 进程里 attach（几十毫秒）远早于页面连上 WebChannel（约 1 秒），清空会让页面永远读不到装载清单。已知降级（如实）：附着进行中页面重载，播报清单缺席——订阅现值分不清「在飞装载」与「上一轮装载」，装载块不受影响。模型目录的预取也从 composer 挂载提前到绑定：`get_available_models` 跟着快照命令进 attach 期间的队列，open ok 一放行就应答，用户首点模型 picker 时目录多半已在。紧随目录再发一条 `_zu/providers/list`（协议 §4.3）取 provider 显示名——选择器的 provider 行第一行显示名、第二行 id（原生目录只带 id，此前两行都画 id 就是这个缺口）；两者互不等待，显示名拿不到时第一行暂按 id 画、目录本身不受影响，下次加载目录再试。

### 4.6 应答是不可信输入

后端应答里的 `data` 先验形状再读。形状不对按失败处理，走的是 `success: false` 那条路，不让页面抛未捕获异常。【实测】测试桩曾对一切命令回 `data: { stub: true }`，页面在 `get_entries` 上崩，而当时的自检只看「页面连上了通道」，照样通过。现在自检多了一条「JS 控制台无错误」。

### 4.7 页面侧的超时

两条超时都在页面侧结算：界面请求带 `timeout`（毫秒）时，到点把请求撤下、重算会话态（挂起请求等阻塞位解除），**不发应答**——runtime 自己到点按取消结算，页面再回 `cancelled` 会与它相撞；快照（`get_state`/`get_entries`）15 秒没回来按失败处理（`interrupted` + 原因），可重试。

## 5. 界面（v2）

### 5.1 组件层与设计系统

界面件是 `pi-app/src/components/ui/` 下的 shadcn/ui 生成件（base-nova 风格，Base UI 底座）加四件对话原语；令牌、字体、刻度在 `pi-app/src/styles/globals.css` 自成一套。规格全文见 [pi-app-v2-design.md](pi-app-v2-design.md)，生成后的校准清单与各件的消费方见 [pi-app/README.md](../pi-app/README.md)。几条用实测换来的规矩：

- **页面恒等于 sheet 尺寸。**【实测】高度链锁到视口（html/body/#root 100%），`body overflow: hidden`——滚动只属于页内的列表。否则绝对定位的弹出层溢出视口会把文档撑出双向滚动条，浏览器还会自动滚动去「显示」弹出层，看起来像布局不跟手。
- **弹出层在视口内碰撞避让，且随视口变化重算。** 页面画不出 WebEngineView 的矩形（独立渲染进程，合成按 item 裁剪，Qt 原生兄弟按 z-order 遮挡），所以菜单不追求「画出 view」。portal 到 body（不受祖先 overflow 裁剪——早先手搓版二级菜单画在 Scroll 里被裁，点 provider 没反应），避让随 resize/scroll 重算（User 批注要求）。菜单内不出现滚动条。对话框在视口内滚。自检 SC 组断言菜单整体在视口内且文档滚动区恒等于视口。
- **菜单与弹层非模态。**【实测】模态的菜单打开期间页面其余部分不可交互，点另一个触发器的那一下只被用来关旧菜单——「要点两次」。非模态下同一次 pointerdown 既关旧菜单又被目标触发器处理；菜单开着时点发送、对话框按钮、工具卡都一次生效。v1 的 Radix 缺省模态，v2 的 Base UI 1.9 也缺省模态：组件层把 `modal={false}` 包成默认值，契约测试钉死。斜杠候选弹层（CM6 suggest widget）的「点外面关闭」由 CM6 `closeOnBlur` 承担：失焦收起、草稿保留，点外那一下点击照常落地。
- **菜单宽度有上下限、内容截断有提示。** 不越过视口；内容被视口截断时在可滚方向渲染渐隐覆盖层（`data-scroll-more`），滚动条不出现。
- **不画滚动条。**【实测】用户讨厌滚动条与任何「框」的感觉：全局 `scrollbar-width: none`（滚动能力完整保留）。聚焦描边：shadcn 件带 focus ring（键盘可达），composer 的编辑器仍然无框、无环。
- **表单类界面只有桌面版式。** sheet 常被挤到 360–560px，落在 shadcn 原件 `sm:` 断点的手机侧；组件层删去手机分支，拖宽拖窄不换版式。
- **pi-app 不设对话框。** 要用户回应的请求是转录里的卡（设计规格 §9.9），看图面是就地展开在消息里的查看器（`image-viewer`），页面没有 `role=dialog` 的元素。
- **应用入口不包 StrictMode。**【实测】Base UI 1.9 的弹层在开发模式的双重挂载下嵌套计数算错，Esc 失效。
- **组件里读 signal 之前先调 `useReactive()`。** signals-react 3.x 的自动订阅依赖 Babel transform，`bun test` 与构建管线都没挂，两边一致的做法是显式订阅。
- **数据层照实适配，不做转接层。** 组件直接读 Store。有而这条线上没有的数据，按「事实存在才画」省略，不造假。

### 5.2 令牌与主题

pi-app 豁免于全应用的视觉统一：令牌在 `globals.css` 自成一套（shadcn 的语义变量集加 `line`、`inset`、`raised`、`hover`、`faint`、`brand`），不取 `@steer/theme` 与 `@steer/icons`，也不在 `design-lint` 的扫描范围内（[design-language.md](design-language.md)）。

主题经桥同步：`<html data-theme>` 由桥的 `dark` 属性决定，页面不读 `prefers-color-scheme`，因为它反映的是系统，不是应用主题。Shiki 的双主题、mermaid 的主题、KaTeX 的错误色都跟着这个选择器走。

### 5.3 这条线上没有的数据

| 参考界面 | 依赖 | 这里的处理 |
|---|---|---|
| 启动横幅的 `pi <版本>` | distro 的 `_zu/session_banner` | 技能/扩展/警告计数与明细由附着进度承载（协议 §4.2 的 progress），落在转录开头的装载块里，新建对话与 resume 都画；`pi <版本>` 前缀仍不画（版本号在宿主消费的 hello 应答里，缝留在这） |
| 计划面板与计划横幅 | `_zu/todos/*` | 停靠区的计划节（`session/plan/plan-section.tsx`）：摘要行 + 展开体全内联编辑（勾选/提升/移除），添加走每个 agent 头行的「+」内联编辑器（多行、每行一条；平铺形态的「+」在节头），没有常驻表单；`_zu/todos/write` 带 `runId`（可选 `execution` 世代）＝写那条在飞运行的计划，后端只收 add、落定即拒；侧栏抽屉已退役 |
| ask 卡 | `_zu/ask/*` | 转录末尾的作答卡（`session/elicitation/ask-card.tsx`）：对话的最后一句，排在计划面板与输入区之上（`session/page/session-page.tsx` 的 `List` footer） |
| 子代理名册 | `_zu/subagents/list`/`dispatch`/`abort` + zu.dispatch/zu.delivery 条目 | 计划节的按 Agent 分组两级视图（头行的可见状态文字、`stopControl` 能力位驱动的 Stop）；头行的 ↗ 钮请宿主开该运行的只读页签；转录详情在页签里，节不内嵌展开区；侧栏抽屉已退役。委派走节头纸飞机展开的面板：`dispatch` 的 `model` / `thinking` 是本次派发的覆写（`provider/model-id`，档位同 loadout override 词表；目录外的模型照 `set_model` 口径拒收），优先于本对话 override。画法与开合规则见 [composer-dock.md](composer-dock.md) §6 |
| `/new`、`/clear`、`/resume` | 外壳的会话与搜索 | 等外壳给 sheet 应用提供会话搜索的通道 |

工具卡的「在编辑器打开」「打开完整输出」曾经同样不画；外壳通道落地后已接上（`shell.openFile` 等，决策 Q37）。

例外是 `/quit`：已映射为 composer 本地命令（`session/slash.ts`）。与 Pi TUI 同款精确
匹配——trim 后恰好 `/quit` 才触发，带参数或大小写不同原样进 prompt。触发后经外壳通道
（`bridge/shell.ts` 的 `closeSheet` → ShellBridge 的 `closeSheetRequested` 信号，不带 id，
外壳只关桥自己所属的 sheet）走 `closeTab` 产品路径（终止 drain：空闲即 settled、在跑
问用户——与页签 X 同路；settled 后摘除并立即持久化），runtime 由 drain 优雅释放
（控制面 `close`），会话文件保留。重开历史会话的入口随上表的会话搜索通道（`/resume`）
落地。这是外壳通道上第一个「关自己」的动作。

### 5.4 用户消息导航 rail

转录区左缘的刻度尺（`session/rail/message-rail.tsx`）：一条 user 行一个刻度，hover/focus
出预览气泡，点击跳过去，scroll-spy 加深离视口顶最近的提问。v2 保留 v1 的交互，只换
视觉；行为规格以这个文件为准（clean-room：参数对齐、实现走本仓库原语与令牌）：

- **几何与恒显示。** 左 12、宽 24；刻度槽 10px，序列复用虚拟化 `List`（长转录 rail 自己
  也窗口化）。只要有提问就恒显示（User 定案：窄容器也不保留隐藏态，早期版本的宽度门、
  左缘热区、overlay 伸出与收回宽限机制已退役）：透明底，刻度浮在让出的左内边距上；
  渲染时转录内容左内边距多让 12px，文字不滑到刻度下（onEnabled 随 hasTicks 翻转）。
- **刻度态。** 指针或键盘焦点靠近时刻度变长变实，按距离衰减；无交互时 scroll-active
  刻度加深；流式中的最后一条带进行中态。过渡都尊重 reduce-motion。
- **气泡。** 开 120ms / 关 80ms 宽限，宽 320，align-start 纵向钳进转录容器；纯文本两段：
  用户的话 2 行 + 本轮助手回复 3 行（空给兜底文案）；预览 220 字、两段、空白折单空格。
  可移入气泡（宽限内不关）；rail 自己滚动时收起。交互位分 hover/focus 两源、各清各的：
  rail 自滚后静止指针可能落在别的刻度上，过渡改变 hit-test 发的 pointerleave 只清
  hover 源——否则鼠标边界事件会把键盘 focus 刚开的气泡清掉。**pointer 触发的 focus 不算
  focus 源**（pointerdown 标记、focus 消费；Chromium 点 button 必落焦点，记进去会让点过
  一次后刻度钉死、气泡关不掉）；键盘 Tab 无 pointerdown 前置，照旧。纯图片消息气泡给
  「N 张图片」。
- **跳转与 spy。** 点击后目标行顶贴齐滚动容器顶，落点按 DOM 实测（`List.rowScrollTop`）：
  行已挂载就 smooth 过去；没挂载先瞬跳落估高，行挂载后对齐，修正距离超过一屏的那次也
  瞬跳。贴齐后约 1.2 秒的看护里，目标行上方的内容变了（实测高度落表、代码高亮这类
  异步行高）就重新贴齐，用户一有滚动输入立即收。spy 每次滚动事件现读布局：视口内挑
  起点离顶最近的 user 行，无重叠取顶之上最后一条（`resolveActiveUserIndex` 纯函数）。
  刻度是原生 button：aria-label/current，focus 开同款气泡。
- **List 的增补。** 偏移表是行区相对的，header + 行间 gap + 上内边距占一段滚动前缀
  （inset）：`scrollToOffset`/`scrollToIndex`/`measureScrollPosition` 同口径计入它（rail 是
  第一个消费方，跳转要精确落顶；三者自洽，读出的位置写回去不动）。inset 量一次就缓存
  （两个 rect 随 scroll 一起平移，滚动期是滚动不变量；每个 onScroll 现量是每事件两次
  强制布局）：失效入口 = header 观察器回调（装载块展开/折叠）与缓存键变化；无布局环境
  退化 0。`measureLayout`/`rowElement` 是 spy 与跳转的读面。测试经 `testHooks.contentInset`
  注入（注入优先、不入缓存）。

## 6. Markdown

`Markdown` 组件（`components/markdown/index.tsx`）是 Streamdown 的加固包装，助手回复、user 气泡、思考泳道共用。属性面：`markdown`、`options.streaming` / `options.breaks`、`selectable`、`streamingCaret`、`allowRemoteImages`、`flush`、链接只上报（`onLinkPress`）。

- **安全。** 模型输出是不可信输入：不装 `rehype-raw`（原始 HTML 落为文本）；`rehype-sanitize` 之外再过一道收紧的 `rehype-harden`，`<style>` 永不放行，`<script>`、事件属性、`javascript:` 链接一律不生效。链接的点击被拦下，只交给宿主的 `openLink`（集成浏览器或系统浏览器、危险 scheme 拒绝），页面是不带路由的入口 URL，从不自己导航。`<img>` 默认只放行位图的 data URI：远程地址可以当追踪信标，不发请求（开关 `allowRemoteImages` 默认关）。`svg` 围栏不内联：整份文档进 `<img>` 的 data URL——图片里的 SVG 文档是平台级沙箱（不执行脚本、不加载外部资源、不响应交互、样式不外泄、画不出自己的盒子）。
- **围栏注册表。** `registerFence(lang, 组件)` 按围栏语言注册渲染器，新增一种语言不改管线。渲染器是 React 组件，产物直接是受信的 React 子树，不经过消毒字符串；什么都没画时外层退回普通代码块。内置 `svg`（图片沙箱）与 `mermaid`（围栏闭合后延迟加载库并渲染，产物直接内联——依赖库的 strict 级别；套第二层 SVG 消毒会丢节点标签，见[坑清单](pi-harness-pitfalls.md) §1）。公式走 `@streamdown/math`，HTML 输出并随包带字体（纯 MathML 的观感取决于系统有没有数学字体）。
- **流式。** 恒为块模式：追加文本只重渲染末块，前面块的 DOM 身份不变；半开语法由 remend 补全后按闭合显示；末尾围栏没闭合时块内的染色与画图先欠着，闭合那一刻再做。
- **代码高亮。** 自写的 Shiki 插件，精选 53 种语言进固定的 `shiki.js`，不阻塞首屏：就绪前代码块先落普通的 `<pre>`，就绪后重渲染。双主题，跟随 `data-theme`。不用官方的 `@streamdown/code`（361 种语言各拆一个懒加载模块，规格 §12）。
- **单条上限。** 一条助手文本超过 10 万字符时只渲染开头，可展开。先例见[坑清单](pi-harness-pitfalls.md) §2「超大会话内容」。

**A2UI 的接缝**三处：Markdown 的围栏注册表；Store 的 `customEntries(id, customType)` 与 `extensionEvents`（不认识的扩展消息原样保留）；`EntryKinds` 的行种类扩展。

## 7. 扩展界面请求

后端发来一条 `extension_ui_request`：

| `method` | 界面 | 应答 |
|---|---|---|
| `select` | 对话末尾的选项卡（单击即应答） | 选中的字符串 |
| `confirm`、`input`、`editor` | 对话末尾的卡（设计规格 §9.9；pi-app 不设对话框） | `confirmed`、`value` |
| `notify` | 转录里的一行通知，不等应答 | 无 |
| `set_editor_text` | composer 草稿预填并聚焦；命令语义，预填取走即清（`takeEditorText`），重挂不重现 | 无 |
| `setStatus` | 输入道一行安静状态文字（`session-status`，多键「 · 」连接） | 无 |
| `setWidget` | 只读文本行（`session-widget`）：默认输入框上方，`placement: "belowEditor"` 时在输入框与页脚之间。dock 的 proximity 阶梯（`layers[]`）是**内部预留插槽**：上游 SDK 的 `WidgetPlacement` 是闭合联合（本仓契约层「一个字段不改」），待上游支持后再公开为扩展位 | 无 |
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

单测证明不了「在真实引擎里能启动」。三件事补上：

- 自检 P 组的页面冒烟：视图地址、根节点挂载、JS 控制台无错误。探针在视图创建瞬间挂上，装载期的错误不漏。
- 设计样板页：产品页面跑在页面进程内的脚本化后端上，在浏览器里用真实输入走全部交互（§9.2）。
- 无头 Chrome 加载产物，几分钟内在真实引擎里复现启动问题。

### 9.2 浏览器开发夹具与样板页

页面只在 Qt 里才能连上桥。两条路让它在 Vite dev server 下也能跑：

- **设计样板页**（`bun run dev`，打开 `/dev/gallery.html`，不需要另起服务）：首节是可交互的会话页，跑的就是产品页面，数据来自页面进程内的脚本化后端——仓库的脚本化测试后端（`script/scripted-pi-harness.mjs`）可在浏览器里 import，剧本、线上形状、启动握手与 node 进程那种用法是同一份代码。控制条在 iframe 外面，容器宽度可切以模拟被挤窄的 sheet。往下是刻度、正文对照、中英混排、组件、Markdown、user 气泡各一节。详见规格 §13。
- **开发夹具**（`bun run dev:all`）：一个本地服务（`dev/harness-server.mjs`）扮演宿主，spawn 脚本化测试后端，做 hello 握手、`channel.open` / `channel.close` 应答、`channel.state` 转发与地址信封（线协议 v3），经 WebSocket 与页面说话；`/` 上的生产页面在开发构建里发现不在 Qt 宿主时连它。刷新页面等于「隐藏 sheet 再切回」：后端跨连接保活，再 `establish` 时重放在途一轮。生产构建把开发桥整棵摇掉。

剧本按 prompt 的前缀选（`tools:`、`bash-fail:`、`bash-truncated:`、`bash-stream:`、`read:`、`edit:`、`write:`、`confirm:`、`input:`、`custom:`、`ask:`、`todos:`、`title:`、`visualize:`、`subagents:`、`subagent-fail:`、`fail:`、`long:`、`bulk:`、`mermaid:`、`thinking:`；`/skill:<name>` 是 skill 调用，其余落 `text`），载荷逐字段照 Pi 1.10.0 的源码，文本确定。端到端自检与手工验证用同一套。

### 9.3 端到端自检（SC 组）

`STEER_SELFTEST_SCRIPTED_HARNESS=1`（已入 `make selftest-all`；Pi 原生对接 qink-plugin-shell 后本组按频道面与 `@steer/plugin-shell` 重做，以下是迁移后的探针面）：脚本化后端驱动真实页面，桥层断言事件序列（条目紧跟各自 `message_end`）、中止、界面请求的重发与重放、隐藏再切回的重放；DOM 层断言 composer 打字 + 真实鼠标发送、装载块开合、模型菜单（搜索框聚焦、provider 分组头两行）、暂存逐行、skill 调用只显示命令与参数、模型分隔行、导航 rail、剪贴板写入、错误行、全程 JS 控制台无错误。合成鼠标走标准 item 交付；打字经原生 value setter + input 事件（React 受控输入认这个）。

虚拟化列表的两个实测坑：窗口外的行不挂载，滚到目标要逐屏搜索再收敛；行高测量沉降期的瞬态重叠会让真实点击落到邻行——SC 组以工具卡折叠柄断言真实命中，复制按钮用 DOM click 触发（权限与写入仍走真实路径）。List 的偏移表必须在测量后重算（memo 依赖带 version），否则高于估算的行永久重叠。

SC18 导航 rail（§5.4）：刻度几何（左 12/宽 24）、刻度总数与线上 user `message_end`
按 timestamp 去重后的计数比对（与剧本常量解耦；隐藏切回重放会让同一条事件到两次）、
滚回顶 active 落首刻度、真实 hover 与 focus 出预览气泡、真实点击刻度后目标行顶贴齐
容器顶（容差 2px）且 spy 加深。rail 恒显示（User 定案，宽度门退役），窄容器照常常驻
断言取代旧隐藏/恢复。focus 用例先 blur 再 focus——真实点击已落焦点，重复 focus 是
no-op 不发事件。

SC19 高装载块死带（List 窗口化扣 inset）：剧本 resources 填充 120 个技能把装载块撑到
inset ≫ overscan 8 行覆盖，挑一条 bulk 用户消息把行顶精确滚到视口顶下 4px，断言
该节点仍在 DOM 且落在视口顶——这是「首条用户消息消失/消息滚进一块区域被遮挡」
的回归锚（根因：reflow 曾用 raw scrollTop 对行区偏移表定位窗口，header 前缀未扣；
header 矮时被 overscan 掩盖，装载明细撑高 header 后引爆）。inset 缓存的失效由
header 观察器兜住（装载块撑高换键，下一帧重算窗口）。标记走 dataset：被裁重挂是新
节点，标记丢失即判负。

**真窗与 offscreen。** 这组两种平台都跑同样的检查，CI 用 offscreen（`make selftest-all`
前加 `QT_QPA_PLATFORM=offscreen`）。真窗跑法有一个前提：测试窗口要真的上屏。
【实测】窗口没 expose 时（开在看不见的 Space、被全屏应用盖住），Qt WebEngine 既不给
页面视口尺寸也不出帧——页面按 0×0 排版后，ResizeObserver 与滚动事件都不再派发，
虚拟化列表的行高停在坏值上（转录 `scrollHeight` 到 45 万像素，页脚的按钮在视口上方
几十万像素处），真实点击的坐标落到窗口外，聚焦与剪贴板断言也不成立，连画布分屏
拖拽这类与页面无关的用例一起挂。SC 日志开头的 `[SC 环境]` 行是排查的起点：
`exposed = true` 才算一次有效的真窗跑法，否则按 CI 的同款做法加 offscreen。

## 10. 未验证

- 中文输入法在 composer 里的候选窗定位和组合输入（浏览器与单测覆盖了组合期回车不提交）。
- 切回 sheet 时怎样把焦点交还给 composer。
- 长会话里 Store 与虚拟化列表的内存增长。
- Windows 与 Linux 上的字体回退与滚动条。
- mermaid 在 Qt WebEngine 下的目视观感（标签、字体与尺寸测量）。自检 SC 组在真引擎里断言了出图与节点标签；`qrc:` 来源下的目视验收还没做。
- shiki（3.18 MB，53 种语言）与 mermaid（5.12 MB，含全部图型）是否按需裁剪。

# 线协议

## 1. 定位

**负载就是 Pi 自带的 RPC 协议，一个字段不改；寻址放在负载之外的路由层。**

像网络分层那样把「信封」和「信纸」分开：信封是路由前缀，信纸是纯 Pi 的 JSON 行。命令、应答、事件、扩展界面的请求与应答都用 Pi 的定义。不引入 ACP、AG-UI、AHP 的事件和词汇，也不往 Pi 的 JSON 里塞 `sessionId`。

## 2. 分层与信封

### 2.1 线上格式

host↔backend 这条管道上，一行的样子：

```
/sessions/<id> {"id":"4","type":"prompt","message":"你好"}
```

- 行首 `/sessions/<id>` 是**路由层**（信封），多路复用器解析它、按 id 分发。
- 第一个空格之后是**纯 Pi RPC 的 JSON 行**（信纸），没有 `sessionId`、没有路由字段。
- **一行 = 路由 + 空格 + JSON**，不是路由、JSON 各占一行：保持「一行一帧」，不会因路由/负载配对错位而失步，解析就是按第一个空格切。会话 id 是 uuid，不含空格，切分无歧义。

### 2.2 信封只在共享的那条管道上

信封只出现在 **宿主 ↔ 后端** 这一段，因为这是唯一被多个会话共用的通道，必须写地址。其余两段都是「专人专线」，不需要信封：

```
页面   ──纯JSON──▶  桥            每个 sheet 一座桥，桥即地址
桥     ──信封+纯JSON──▶  复用器    共享管道，必须写地址
复用器  ──纯JSON──▶  runtime      按 id 分发，每个 runtime 独立
```

回程完全镜像。

### 2.3 归属靠通道身份，不靠解析负载

整条链上没有任何一环去解析 Pi JSON 来找地址：

| 环节 | 靠什么知道归属 |
|---|---|
| 后端复用器 | runtime 的身份：每个 runtime 有绑定 id 的输出口，信从哪个口出来就是谁寄的 |
| 线上 | 信封上的路由前缀 |
| 宿主桥 | 查 id↔sheet 表 |

两个关键点：

- **复用器绝不裸投。** 它给每条出站行加路由，而且加得上——因为它知道这条行来自哪个 runtime。前提是**不让 runtime 直接写共享 stdout**：Pi 的 `runRpcMode` 把 stdout 绑死在单会话上，多个会话都写同一个 stdout 就分不清了。所以入口自己写，给每个 runtime 一个独立的、绑定 id 的输出口。
- **宿主一张 id↔sheet 表，双向都用。** 会话和 sheet 一对一，同一个 id 去程是收信人、回程是寄信人，不需要两套编号。

### 2.4 前端到后端 / 后端到前端

- **前端→后端**：页面把纯 JSON 发给自己的桥；宿主从桥知道是哪个 sheet，查出它的 id 作为收信人写在信封上；复用器看信封拆信，把纯 JSON 交给对应 runtime。
- **后端→前端**：runtime 吐纯 JSON 给自己绑定 id 的输出口；复用器据此把寄信人 id 写在信封上；宿主剥信封查表，投给对应 sheet 的桥。

## 3. Pi 的 RPC 协议（信纸）

### 3.1 它本来就是 stdio 上的 JSON 行【源码】

Pi 的 `modes/rpc` 模块注释原文：

> Headless operation with JSON stdin/stdout protocol. Used for embedding the agent in other applications.

它用 `attachJsonlLineReader` 读 stdin，用 `serializeJsonLine` 写 stdout。stdin 结束时释放资源并退出。包的入口导出了全部类型和一个参考客户端 `RpcClient`。

### 3.2 五种消息

| 消息 | 类型名 | 形状 |
|---|---|---|
| 命令 | `RpcCommand` | `{ id, type, …参数 }` |
| 应答 | `RpcResponse` | `{ id, type: "response", command, success, data }`，失败时是 `error` |
| 事件 | `JsonAgentSessionEvent` | Pi 的事件，经 `toJsonEvent` 转换 |
| 界面请求 | `RpcExtensionUIRequest` | `{ type: "extension_ui_request", id, method, …参数 }` |
| 界面应答 | `RpcExtensionUIResponse` | `{ type: "extension_ui_response", id, value 或 confirmed 或 cancelled }` |

类型名有一处例外：`get_commands` 应答里的命令项，SDK 1.5.0 根入口导出的名字是 `SlashCommandInfo`，不是 `RpcSlashCommand`，结构相同。【源码】

### 3.3 命令

33 种（Pi SDK 1.5.0 `RpcCommand` 的全集），协议原样使用。首版实现其中 18 种：
对话五命令（`prompt`、`steer`、`follow_up`、`abort`、`clear_queue`）、
`set_session_name`、模型与档位四命令（`get_available_models`、`set_model`、
`get_available_thinking_levels`、`set_thinking_level`）、`compact`、状态与历史
七命令（`get_state`、`get_session_stats`、`get_entries`、`get_tree`、
`get_messages`、`get_last_assistant_text`、`get_commands`）。其余 15 种
（会话生命周期 `new_session`/`switch_session`/`fork`/`clone`/`get_fork_messages`、
`cycle_model`/`cycle_thinking_level`、队列策略与自动化五命令、`bash`/`abort_bash`、
`export_html`）回失败应答「未实现（本阶段范围外）」：

| 类别 | 命令 |
|---|---|
| 对话 | `prompt`、`steer`、`follow_up`、`abort`、`clear_queue`、`bash`、`abort_bash` |
| 会话 | `new_session`、`switch_session`、`fork`、`clone`、`get_fork_messages`、`set_session_name` |
| 模型与档位 | `get_available_models`、`set_model`、`cycle_model`、`get_available_thinking_levels`、`set_thinking_level`、`cycle_thinking_level` |
| 队列策略与自动化 | `set_steering_mode`、`set_follow_up_mode`、`set_auto_compaction`、`set_auto_retry`、`abort_retry` |
| 压缩 | `compact` |
| 状态与历史 | `get_state`、`get_session_stats`、`get_entries`、`get_tree`、`get_messages`、`get_last_assistant_text`、`get_commands`、`export_html` |

`get_state` 的应答里已经有：当前模型、思考档位、是否在流式输出、是否在压缩、会话文件与 id、会话名、消息数与排队数。`get_entries` 带 `since` 游标。

### 3.4 事件

后端把每个 `AgentSessionEvent` 经 `toJsonEvent` 转换后写出一行。`toJsonEvent` 是 Pi 自己的线上形式：`message_update` 只留 `usage` 和增量，去掉「到目前为止的完整消息」；`toolcall_start` 补上 `id` 和 `toolName`。所以不需要自己定「只转发增量」的规则。

用到的分两类：

- **事件流**：`turn_start`、`turn_end`、`message_start`、`message_update`、`message_end`、`tool_execution_start`、`tool_execution_update`、`tool_execution_end`、`agent_start`、`agent_end`、`agent_settled`、`queue_update`、`compaction_start`、`compaction_end`、`bash_execution_update`。
- **会话记录**：`entry_appended`。只对特殊条目发出（扩展追加的自定义条目、压缩边界草稿、上下文编辑、虚拟模型状态、缓存预热）；常规消息（用户、助手、工具结果）落盘不发，页面经 `get_entries` 读取。【源码】Pi SDK 1.5.0 `_handleAgentEvent`。

### 3.5 扩展界面请求

九种 `method`，原样使用。`confirm`、`select`、`input`、`editor` 需要应答；`notify`、`setStatus`、`setWidget`、`setTitle`、`set_editor_text` 是通知。

`select`、`confirm`、`input` 三种请求带可选的 `timeout`：Pi 的类型定义本来就有这个字段，它自带的 RPC 模式把调用方给的 `opts.timeout` 写进请求【源码】，我们一致——调用方传了就原样带上，没传就不带。超时的计时在 runtime 自己跑（到点按取消结算）；请求里的 `timeout` 给页面用：重载后重发的请求也带着它，页面据此呈现这枚请求的寿命。

Pi 的扩展调用 `ctx.ui.confirm` 这类接口时，请求经这条通道到达页面，应答回去后扩展继续。这是 Pi 自带的机制。

## 4. 路由层与控制面（我们补充的，不在 Pi 信纸里）

### 4.1 会话路由 `/sessions/<id>`

信封上的会话地址。复用器按 id 把信纸交给对应 runtime；runtime 的出站行由复用器加上这个前缀。会话的开/关不在这里，见 §4.2。

**`subsession:` 前缀是只读镜像地址**：`/sessions/subsession:<captainId>/<runId>` 把一个**子代理运行**当会话来读（`pi-harness/src/subagent-mirror.ts`，决策记录 Q46）。宿主侧零改动——子代理页签的 sheetId 就是这一串，PiSessionSheet 的派生式原样透传，控制面 `open` 的 `id` 同串。判别全在复用器：

- **硬闸**：任何含 `:` 的会话 id 都不许走普通附着路——要么被认成镜像地址，要么 `open` 直接回 `invalid session id`。这条闸门是必需的：普通路找不到会话文件就 `SessionManager.create`，那会在默认会话根下造出一条**根本不存在的空会话**。镜像自己则永不 `create`。
- **只读**：放行的只有 `get_state`、`get_entries`、`get_messages`；其余（`prompt`、`steer`、`follow_up`、`abort`、`clear_queue`、`set_model`、`set_thinking_level`、`compact`、`set_session_name` 与全部 `_zu/*`）一律回 `success: false` + `error: "read-only subagent session"`。应答形状仍是标准 Pi 应答（带 `id`、`command`）。**`get_state` 诚实**：只带能证实的字段——`sessionId`、`sessionFile`、`messageCount`，只有 live 会话面才可能再带 `model`、`thinkingLevel`、`isStreaming`；文件快照没有这些现值就不带（页面按「没有事实就不画」降级：只读镜像页的页脚只在拿到
`model` 与 `thinkingLevel` 时才画「模型 · 档位」）。`get_entries` 与写面会话同形：`{ entries, leafId }`，条目是原样的 Pi 会话条目（支持 `since` 游标）；页面的富转录投影因此不用重写。
- **数据源三态**（`SubagentManager.mirrorSource()` 的三源裁决，给的是**原样会话面**；退役前的压扁通道 `_zu/subagents/transcript` 曾是同一套裁决的另一种投影，现已整条退役）：captain runtime 活着且该 run 有 live 子会话 → 直接读那个子会话并订阅它的事件；captain 不在或 run 已落定 → 按 `sessionPath`（索引丢了就按 `_<runId>.jsonl` 后缀）只读打开转录文件答快照，没有事件流；名册与文件都无证据 → `open` 显式失败并带上原因，绝不回一个空快照冒充成功。
- **不牵连**：转发的 Pi 事件只走这条镜像自己的出站口（信封上是镜像地址），绝不出现在 captain 的路由上，也不刷新 captain 的活动时刻。镜像的按需启动纪律：它只**查询**已活着的 captain，从不为「看一眼子代理」把 captain 拉起来；captain 休眠后镜像自动退回只读文件态。
- **世代随挂**：子代理的每次执行有自己的 `execution` 世代（§4.3、决策记录 Q45），`resume` 沿用 runId 换世代。镜像的订阅跟随**当前世代**，检测点搭在复用器每 1s 的活态心跳上（`activity` 那条），不新增计时器：换代后事件流跟着新一代走，run 落定则摘掉已死订阅。重挂即弃旧一代的在途缓存，页面靠 `get_entries` 快照重建。
- **越界即失败**：解析出的转录文件必须按 canonical 路径落在 `subagentsRoot/<captainId>/` 之下（索引里的 `sessionPath` 可能被改过），越界与不可证一样显式失败；地址段不许是 `.`/`..`。
- **不回收，但计入活 runtime**：镜像表项不进 45s 空闲休眠与内存回收的候选（它是查看器，没有内存代价，休眠只会让只读页签在子代理长跑时莫名断流），但它**算一个活 runtime**——只要只读页开着，复用器就不自判空闲退出。这是失败安全而非资源偏好：只读页没有再发命令的通路（会话页靠用户下一次 `send` 触发重 open 自动拉起），后端一退，页签就静默搁浅成打开那一刻的快照。释放只由宿主的 `close` 驱动，`close` 也只摘镜像自己的订阅——不影响 captain，也不影响那条 run。

### 4.2 控制路由 `/process`

会话的建立/释放、进程握手是**复用器自己的事**，不是 Pi 会话操作（Pi RPC 是单会话的，`new_session` 也不接受客户端铸的 id 和 cwd）。它们走一条独立的控制路由，负载是复用器自己的少量控制消息，跟 Pi 数据面分开——就像网络层有自己的控制协议，不混进上层负载。

| 操作 | 负载 | 说明 |
|---|---|---|
| `hello` | `{ op: "hello" }` | 返回 Pi 版本与协议版本。应答同时是「进程就绪」信号 |
| `open` | `{ op: "open", id, cwd }` | 按客户端铸的 id 建立或附着会话 runtime。幂等：对已存在的会话再次 `open` 不重建，先按序重放在途一轮的事件行（从最近的 `agent_start` 到 `agent_settled`；缓存上限 8 MiB，超限放弃且不重放），再重发该会话未决的界面请求，最后应答 `open`。页面重载后靠它重建流式中的那条消息、找回待应答的表单请求。`id` 为 `subsession:<captainId>/<runId>` 时建立的是**只读镜像会话**（§4.1）：不装配任何东西，因此不发 `progress`；子会话不可证时回 `ok: false` 带原因，含 `:` 但不是这个形状的 id 回 `invalid session id` |
| `close` | `{ op: "close", id, graceMs? }` | 释放会话 runtime，内存归还，会话文件保留。也就是「休眠」。graceMs 省略或 0 立即释放；大于 0 且会话 busy 时走优雅路径（终止契约，docs/sheet-termination-protocol.md）：先置 closing 拒新命令，再 abort 在途 turn、级联打断子代理，宽限内等落定才释放，应答在完成后发出——宿主以这条应答为「后事办完」的凭据。对 `subsession:` 镜像地址，`close` 只摘镜像自己的订阅（幂等），**永不** abort 或级联那条子代理运行，也永不影响 captain 会话（§4.1） |
| `status` | `{ op: "status", id }` | 查询会话活动状态（终止裁决用，docs/sheet-termination-protocol.md）。应答是复用器自己的生命周期元数据 `SessionActivity`：`running` 是各分量的折叠（turn / 后台 bash / 压缩 / 未决界面请求 / 未决提问 / 子代理），另带拼好的人话 `summary` 供询问对话框直接用。休眠会话不在跑；未知 id 回失败。status 是控制面元数据，不破盲透传——宿主没有因此解释任何 Pi 负载。**终止谓词与展示谓词分开**：status 的 running 保守地含 pending；容器行画的状态见下面的 `activity`。`subsession:` 镜像地址的分量从**子代理运行记录**现算：`running` = 该 run 在飞（`queued`/`running` 且未落定），`turnRunning` 同义，`bashRunning`/`compacting` 恒 false，`pendingUICount`/`pendingAskCount` 恒 0，`subagentRunning` 恒 false（子会话不能再派发，两级规则） |
| `progress`（通知） | `{ op: "progress", id, phase, elapsedMs, …载荷 }` | **装载进度**：attach 的各阶段完成即发，先于本会话的 open 应答。**每个会话独立装载**（User 定案：用户视角里每个对话都装载自己的资源，后端的进程复用与模型目录缓存是实现细节，不泄漏到协议——没有 new/resume 之分）——每次 attach 发 `models`（LLM 目录就绪；载荷 `providers`、`models`）与 `resources`（上下文 + 技能 + 扩展一次装完；载荷 `contextFiles`、`skills`、`skillWarnings`（结构化，带出错技能的 SKILL.md 路径）、`extensions`、`extensionErrors`、`trusted`），页面在加载屏画播报清单，已装载清单在 composer 页脚的「装载」弹层里（上下文、技能、
扩展、MCP、子代理、工具六面；只读镜像页没有这个入口）。命中活 runtime 的幂等 open 不发（那种 open 只重放与重发，没有装载发生）。宿主消费后按 id 转发给对应 sheet 的桥（`bootState` 属性，现值保留到下一次 attach 覆盖） |
| `activity`（通知） | `{ op: "activity", id, running, turnRunning, bashRunning, compacting, pendingUICount, pendingAskCount, subagentRunning, lastTurnFailed, lastErrorMessage?, lastActiveAt, state }` | **容器行活态**：复用器每 1s 对每个活 runtime 取一次快照，与上次推送比较，变化即发；`running` 时每 30s 心跳刷新 `lastActiveAt`（后台子代理长跑没有主事件也不至于显示成停滞）。`running` 只折叠**物理在跑**的分量（turn / 后台 bash / 压缩 / live 子代理），**不含** pending 界面请求与待答提问——那两个是「等人」，走 `state === "waiting"`（issue_14），与终止谓词的折叠刻意不同。`state` 是快照的优先级折叠（contracts `foldSessionState`，error > waiting > running > ready）：error = `lastTurnFailed`；waiting = `pendingUICount > 0 \|\| pendingAskCount > 0`（与页面 `waitingUser` 谓词同语义）；running = 物理在跑；否则 ready。复用器一处盖戳（真实 runtime、只读镜像与收口快照同盖），宿主四面（容器行/页签/composer/跨 sheet 注意力）直接消费。`lastTurnFailed` 只看主 agent 最后一轮：以最后一条 assistant `message_end` 的 `stopReason === "error"` 为准（error 置位、其余清位），`agent_start` 清位；aborted / length / 工具报错都不算。runtime 释放时补发一条收口快照（活动全灭，失败与最后活动保留）。通知而非应答，不配对请求；宿主按 id 投给对应桥的 `activity` 属性，页面聚合到 `SheetHandle` 的 busy/waiting/unread/failed/lastActiveAt。`subsession:` 镜像地址的快照同样从运行记录现算：`lastTurnFailed` = `run.status === "failed"`，`lastActiveAt` = `settledAt ?? startedAt`（镜像没有自己的事件驱动活动时刻，心跳的 `markActive()` 对它是空操作——查看器开着不等于子代理在动） |

控制应答由宿主自己处理，不投给任何 sheet。`progress` / `activity` 是通知不是应答：不配对请求——宿主消费（留现值）也转发（页面播报/容器行）。`open` 要处理 Pi 的一个行为：Pi 在首条消息之前不落盘，附着一个空会话会失败，这时按同一个 id 新建。

宿主每次拉起后端都先发 `hello`，并校验 `protocolVersion`；不匹配时关停进程，本次运行内不再自动重启，见[传输](pi-harness-transport.md) §6。宿主只对运行中的进程发 `close`：后端按需启动，不为「释放」把它拉起来。

会话在信封上但从未 `open` 过的 `/sessions/<id>` 行：按 Pi 的应答形状回一条 `success: false`（「会话未打开」），不自动新建，因为复用器不知道它的 cwd。已休眠的会话例外：复用器保留它的 id 和 cwd，命令到达时按同一个 id 重新附着。

这取代了早先设想的 `_zu/session/ensure`、`_zu/session/release`、`_zu/hello`——那些是把控制混进了 Pi 信纸，现在分到控制面。

### 4.3 扩展 `_zu/*`

 的扩展是点名要带的 add-on，它们的操作不是 Pi 基础命令，保留 `_zu/*`（Q12 定的命名空间），作为明确标记的扩展层，走会话路由 `/sessions/<id>`：

| 命令 | 用途 |
|---|---|
| `_zu/subagents/list`、`dispatch`、`abort` | 子代理的名册、派发、中止。**每次执行有自己的 `execution` 世代（Q45）**：`runId` 在 resume 时沿用，所以 `abort` 可选带 `execution`（取自 `list` 的 `stopControl`）——不匹配则不中止、不改状态，按本仓库错误应答风格回 `success: false` + 原因原话（`stale execution for run <runId>: expected <期望值>, live <现值>`）；不带则保持旧行为（兼容旧页面）。`list` 的 live 行只给「这一代此刻可停」的 `stopControl{runId, execution}` 能力位：它是**投影字段不是持久字段**（现算于 live 表，绝不落 `subagents/index.json`，落定行一律不带），页面据它画不画 Stop 钮并把两个值带回 `abort`。名册刷新仍不造命令（`zu.dispatch`/`zu.delivery` 条目，两者的 data 都带 `execution`） `dispatch` 可选带 `model`（`provider/model-id`）/ `thinking`（档位词表同 loadout override）＝**本次派发**的覆写，只作用于这一个运行、优先于本对话 override；坏值与目录外的模型（照 `set_model` 口径）回 `success: false`，不受理、不起运行。 |
| `_zu/todos/list`、`write` | 待办计划的读写。`write` 带 `runId`（可选 `execution` 世代）＝写那条**在飞运行**自己的计划：后端只收 `add`，落定/未知回 `run is not live`，世代不符按原话拒绝且什么都不改，子会话已建时给它发一条 plan note 引导（页面往某个 agent 的计划里追加走这条） |
| `_zu/ask/pending`、`answer` | 模型发起的结构化提问：拉取待答、回答 |
| `_zu/files/suggest` | composer `@` 文件补全的候选：以**会话 cwd**（open 帧带入，命令不携带）枚举子树文件——git 仓库走 `git ls-files`（gitignore-aware），非仓库走带忽略启发式的遍历（条目 20000 / 深度 12 上限，超限应答标 `truncated`）；进程内 per-cwd 缓存 + 30s TTL（无 watcher）。入参 `{query, limit?}`，模糊匹配与排序（basename 命中 > 目录段命中 > 纯子序列，缺省 limit 50）在后端做，应答 `{paths: string[], truncated}` 为相对路径（POSIX 分隔符）。P1 只做会话 cwd 子树；`@/`/`@~` 绝对路径模式与 watcher 不做 |
| `_zu/tasks/list`、`read`、`stop` | 后台 bash 任务（`pi-harness/src/bgtasks.ts`；模型的入口是 `background_bash` / `task_output` / `task_stop` 三个工具，不经这里）。`list` 回 `{tasks: ZuBackgroundTask[]}`（最近的在前）；`read` 入参 `{taskId, offset, maxBytes?}`，从输出文件的字节偏移读最多 `maxBytes`（缺省 32 KiB、封顶 256 KiB）个**原始字节**，回 `{taskId, status, size, chunk, nextOffset, exitCode, truncated}`——`chunk` 是 base64（输出不是合法 UTF-8、或多字节字符被偏移切断时也不坏，页面用流式 TextDecoder 解），`size` 是当前文件字节数，`truncated` = 曾有输出超出 16 MiB 上限被丢弃；未知 taskId 走 `success: false`。`stop` 入参 `{taskId}` 回 `{task}`，已在终态的原样返回（不发信号）。任务不跨 sidecar 进程存活、不计入会话的「忙」；`task_stop` 终止整棵进程树（Windows 上是 `taskkill /F /T`）；shell 退出后 stdio 至多再等 8 秒排空，到点按 shell 的退出码落定（Q50） |
| `_zu/providers/list` | provider 显示名清单，应答 `{providers: [{id, name}]}`。Pi 原生 `get_available_models` 的每个模型只带 provider **id**（信纸一个字段不改），而模型选择器的行要「第一行显示名、第二行 id」。名字取自后端模型运行时的 provider 表：内置目录名（Anthropic、GitHub Copilot…）、`models.json` 里自定义或覆盖时写的 `name`，没写就是 id。无入参，进程内同步应答；清单覆盖运行时认识的全部 provider，不限于当前目录里有模型的 |

形状沿用 `RpcCommand` / `RpcResponse`。核心对话仍是纯 Pi；`_zu/*` 是唯一非 Pi 基础词汇的部分，是刻意保留的扩展，不是 ACP。

后台任务的**刷新**同样不造命令：起跑与结束各写一条 `zu.task` 自定义条目（data `{v: 1, phase: "started" | "exited", task}`），页面经原生 `entry_appended` 收到后重拉 `_zu/tasks/list`；结束另有给模型的完成通知 `zu.task.completion` 自定义消息（`display: true`，页面当通知行渲染；`triggerTurn: false` 不唤醒主会话，下一次请求时才看到——与子代理完成通知同一纪律）。输出预览是页面按固定间隔**拉** `_zu/tasks/read`，不推：控制面与会话事件共用一条管道，逐块推输出是洪水；拉取便宜（单次一个文件区间读）。

提问的**推送**不造新命令：ask 扩展把问题写成 `zu.ask` 自定义条目，页面经原生 `entry_appended` 事件收到并挂卡（Q35）。 的 `_zu/ask/create` 是 ACP 的 server→client 请求，Pi 原生 RPC 没有对应物，随之移除；待答状态本就落会话文件，重载后由快照或 `_zu/ask/pending` 找回。

**会话标题**同样不造新命令（权威状态条目 + 派生投影，`pi-harness/src/title/`）：权威是 `zu.session_title` 自定义条目，data `{v:1, title, source}`，source 词汇 `default | first_input | generated | custom`，优先级链 `custom > generated > first_input > default`（default = 尚无条目）。harness 单写者：首个 prompt 写 first_input（trim + 空白折叠 + 60 字符截断，按 code point 计数不切代理对），首轮并发的 sidecar 小请求写 generated（一次会话一次，写回 CAS 只许覆盖 default/first_input，在途改名抑制），Pi 原生 `set_session_name` 路由为 custom（永远赢，此后自动生成短路）；中途话题漂移不重生成。推送经原生 `entry_appended`，原生 sessionName 镜像经 `session_info_changed` 与 `get_state.sessionName`；重载恢复经 `get_entries` 快照（页面取最后一条形状合法的权威条目）。形状镜像在 `contracts/src/zu.ts`（`SessionTitleSource` / `SessionTitleEntryData`）。

**条目是唯一权威**：扩展直接调 `pi.setSessionName()` 只动镜像，重载后会被条目盖回——扩展要改名请走 `set_session_name` 命令。**老会话不补写**：有历史、无条目的会话保持「对话 N」初值（标题 = 会话第一印象的持久快照），改名走 `/rename`。**成本与开关**：sidecar 限输出 256 token、思考压到最低档（minimal）；设置 `disabledExtensions: ["title"]` 整体关闭自动命名（不建写面、不跑 sidecar，不花用户的钱），`set_session_name` 回落 Pi 原生调用。

### 4.4 扩展界面请求原样透传（工具审批线已移除）

工具审批（权限门：`tool_call` 钩子上的 `select` 三选项 + composer 上方的审批卡）曾按 Q30 落地，后按 Q44 整体移除：harness 不再挂任何审批门，非只读工具直接执行。扩展的 confirm/input/editor/select 界面请求仍原样透传，页面在对话末尾画成待答的卡（§4.2、frontend 文档 §7）。

### 4.5 应用级通知不另造消息

状态文字、工作指示、标题、提示这类通知，走 Pi 扩展界面请求里现成的 `notify`、`setStatus`、`setWidget`、`setTitle`、`set_editor_text`。所以不需要新造一种后端到页面的通知消息。（Pi 原生没有 approval policy，工具审批线已整体移除，见决策记录 Q30、Q44。）

## 5. 规则

- **分帧**：一行一帧。会话行是「路由 + 空格 + JSON」，控制行是「`/process` + 空格 + JSON」。UTF-8，单行上限 32 MiB。
- **无路由的行**：落到默认会话。这样 Pi 自带的 `RpcClient` 不加修改就能驱动后端，单会话测试可以直接用它。
- **顺序**：同一个会话的消息按序到达。页面先经控制面 `open`（命中活着的 runtime 时先重放在途一轮的事件行，再重发未决请求，最后应答），再 `get_entries` 取快照；重放的行在快照之前到达；快照含已落盘的消息，页面按消息 `timestamp` 把它对回重放建出的行。常规消息不会经 `entry_appended` 二次到达。
- **命令的 `id`**：Pi 类型里可选，这里每条需要应答的命令都带，应答原样带回。路由负责跨 sheet 区分，`id` 只在 sheet 内做请求/应答配对。
- **`prompt` 的应答在受理时发出**，带 `disposition`，不等整轮结束；流式内容走事件。SDK 为此提供了 `PromptOptions.preflightResult` 钩子。被拒绝时（例如没有凭据）回失败应答。【源码】
- **`prompt` + `streamingBehavior` 是页面空闲岔的引擎裁决道**：引擎闲时字段被忽略照常开轮（`disposition:"started"`），引擎忙时入对应队列（`"steer"` 入引导道、`"followUp"` 入排队道，`disposition:"queued"`）。runtime 在 `queued` 时与 `steer`/`follow_up` 两道**对称入账本**（`ledger.track`/`trackFollowUp`，带图片）——否则 `rebuild` 的 replay 只重放账本记着的两道，入队的这条会被 `clearQueue` 抹掉且不放回（静默丢话丢图）。裸 `prompt`（不带字段）在引擎忙时被 SDK 拒绝，固定文案 `Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.`（@earendil-works/pi-coding-agent 1.5.0）——页面据此识别忙拒并升级接管；这条文案是页面耦合的 SDK 契约，SDK 升版本时需对一眼（与 `runtime.ts` 的 preflight 记账同一处）。
- **大历史**：`get_entries` 用 Pi 自带的 `since` 游标分页。
- **stdout 只有协议**，日志走 stderr。
- **stdin 结束即退出**。这是 Pi 的 RPC 模式自带的行为。
- **背压**：Pi 的 RPC 模式在 stdout 写不出去时会等。宿主读得慢，全部会话一起慢。

## 6. 与 Pi 自带 RPC 模式的差别

| | Pi 的 RPC 模式 | Steer |
|---|---|---|
| 一个进程的会话数 | 一个活动会话 | 多个，按信封上的 id 路由 |
| 寻址 | 无（单会话） | 路由层信封，负载不含地址 |
| 会话开/关、握手 | 无 | 控制路由 `/process` |
| 命令的 `id` | 可选 | 需要应答的命令必填 |
| 扩展界面请求（select/confirm 等） | 原样发给客户端 | 同左，原样透传；无自建审批门（Q44） |
| 扩展操作 | 没有 | `_zu/*` |

## 7. 示意

下面只示意形状，字段的取值以 Pi 的类型定义为准。

页面经宿主到后端（宿主加信封）：

```text
/process {"op":"hello"}
/process {"op":"open","id":"s1","cwd":"/work/proj"}
/sessions/s1 {"id":"3","type":"get_entries"}
/sessions/s1 {"id":"4","type":"prompt","message":"你好"}
```

后端到页面（复用器加信封）：

```text
/process {"op":"hello","ok":true,"piVersion":"1.5.0"}
/process {"op":"open","id":"s1","ok":true}
/sessions/s1 {"id":"4","type":"response","command":"prompt","success":true,"data":{"disposition":"…"}}
/sessions/s1 {"type":"turn_start"}
/sessions/s1 {"type":"message_update","usage":{},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"你"}}
```

注意 `/sessions/s1` 后面的 JSON 里没有任何 `sessionId` 或路由字段——地址全在信封上。

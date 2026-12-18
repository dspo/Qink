# 线协议

## 1. 定位

**负载就是 Pi 自带的 RPC 协议，一个字段不改；寻址放在负载之外的路由层。**

像网络分层那样把「信封」和「信纸」分开：信封是行首的地址，信纸是纯 Pi 的 JSON 行。命令、应答、事件、扩展界面的请求与应答都用 Pi 的定义。不引入 ACP、AG-UI、AHP 的事件和词汇，也不往 Pi 的 JSON 里塞 `sessionId`。

## 2. 分层与信封

### 2.1 线上格式

host↔backend 这条管道上，一行的样子：

```
<uuid> {"id":"4","type":"prompt","message":"你好"}
```

- 行首到第一个空格是**地址**（信封），就是**频道地址**——qink-plugin-shell 频道级句柄的 `address`，也就是 Pi 的会话 id：宿主铸的 uuid、子代理镜像的 `<captainId>/<runId>`，或者空。复用器解析它、按地址分发。
- 第一个空格之后是**纯 Pi RPC 的 JSON 行**（信纸），没有 `sessionId`、没有路由字段。
- **一行 = 地址 + 空格 + JSON**，不是地址、JSON 各占一行：保持「一行一帧」，不会因地址/负载配对错位而失步，解析就是按第一个空格切。会话 id 不含空格（镜像地址的两段也禁空格），切分无歧义。
- **没有空格的整帧地址为空**：公共频道，落到 `default` 会话（cwd 取进程工作目录）。Pi 自带的 `RpcClient` 不加修改就能驱动后端，单会话测试可以直接用它。
- **没有 `/sessions/` 前缀**（v3 起删除）：地址本身就是完整的寻址，不需要前缀来区分「会话行」与「控制行」——控制行的地址是 `/process`、`/host` 两个字面量，会话 id 是 uuid 或镜像地址，不会与它们相撞。

类型与分帧函数的事实源是 `framework/protocol/src/frame.ts`（`@steer/protocol`，`PROTOCOL_VERSION` 3；`contracts/src/frame.ts` 是它的 re-export 垫片）：`parseFrame` 按第一个空格切出 `{ kind: host | control | data, address, payload }`，`frameLine(address, payload)` 拼出站帧。

### 2.2 信封只在共享的那条管道上

信封只出现在 **宿主 ↔ 后端** 这一段，因为这是唯一被多个会话共用的通道，必须写地址。其余两段都是「专人专线」，不需要信封：

```
页面   ──纯JSON──▶  频道          每个 sheet 一个频道（WebAppSheet 声明、注册为 "channel"），频道即地址
频道   ──地址+纯JSON──▶  复用器    共享管道，必须写地址；宿主插件加/剥地址
复用器  ──纯JSON──▶  runtime      按地址分发，每个 runtime 独立
```

回程完全镜像。页面不感知 WebChannel：`@steer/plugin-shell` 把宿主注册的频道对象包成有类型的客户端（`send` / `establish` / `close` 与 `on("message" | …)`），页面只跟纯 Pi JSON 打交道。

### 2.3 归属靠通道身份，不靠解析负载

整条链上没有任何一环去解析 Pi JSON 来找地址：

| 环节 | 靠什么知道归属 |
|---|---|
| 后端复用器 | runtime 的身份：每个 runtime 有绑定地址的输出口，信从哪个口出来就是谁寄的 |
| 线上 | 信封上的地址 |
| 宿主 | 插件的频道表：地址 ↔ 频道句柄，1:1 |

两个关键点：

- **复用器绝不裸投。** 它给每条出站行加地址，而且加得上——因为它知道这条行来自哪个 runtime。前提是**不让 runtime 直接写共享 stdout**：Pi 的 `runRpcMode` 把 stdout 绑死在单会话上，多个会话都写同一个 stdout 就分不清了。所以入口自己写，给每个 runtime 一个独立的、绑定地址的输出口。
- **宿主一张频道表，双向都用。** 会话和 sheet 一对一（sheet id 去 kind 前缀就是频道地址），同一个地址去程是收信人、回程是寄信人，不需要两套编号。表在插件的进程级句柄里（`SidecarProcess`，条目存 `QPointer`，频道销毁即自动注销）；同一个地址只许一个活频道，第二个来登记会被拒并告警。

### 2.4 前端到后端 / 后端到前端

- **前端→后端**：页面把纯 JSON 发给自己的频道（客户端的 `send`）；宿主从频道知道地址，写在信封上；复用器看信封拆信，把纯 JSON 交给对应 runtime。
- **后端→前端**：runtime 吐纯 JSON 给自己绑定地址的输出口；复用器据此把地址写在信封上；宿主插件按地址查频道表，投给对应频道，页面经客户端的 `message` 事件收到。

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

类型名有一处例外：`get_commands` 应答里的命令项，SDK 1.10.0 根入口导出的名字是 `SlashCommandInfo`，不是 `RpcSlashCommand`，结构相同。【源码】

### 3.3 命令

33 种（Pi SDK 1.10.0 `RpcCommand` 的全集），协议原样使用。首版实现其中 18 种：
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

`get_state` 的应答里已经有：当前模型、思考档位、是否在流式输出、是否在压缩、会话文件与 id、会话名、消息数与排队数。harness 在它之上补一个 `cwd`（Pi 的 `RpcSessionState` 没有；真实会话与只读镜像都带，镜像在排队中不带）——页面的工作目录从这读，不再由宿主喂属性。`get_entries` 带 `since` 游标。

### 3.4 事件

后端把每个 `AgentSessionEvent` 经 `toJsonEvent` 转换后写出一行。`toJsonEvent` 是 Pi 自己的线上形式：`message_update` 只留 `usage` 和增量，去掉「到目前为止的完整消息」；`toolcall_start` 补上 `id` 和 `toolName`。所以不需要自己定「只转发增量」的规则。

用到的分两类：

- **事件流**：`turn_start`、`turn_end`、`message_start`、`message_update`、`message_end`、`tool_execution_start`、`tool_execution_update`、`tool_execution_end`、`agent_start`、`agent_end`、`agent_settled`、`queue_update`、`compaction_start`、`compaction_end`、`bash_execution_update`。
- **会话记录**：`entry_appended`。只对特殊条目发出（扩展追加的自定义条目、压缩边界草稿、上下文编辑、虚拟模型状态、缓存预热）；常规消息（用户、助手、工具结果）落盘不发，页面经 `get_entries` 读取。【源码】Pi SDK 1.10.0 `_handleAgentEvent`。

### 3.5 扩展界面请求

九种 `method`，原样使用。`confirm`、`select`、`input`、`editor` 需要应答；`notify`、`setStatus`、`setWidget`、`setTitle`、`set_editor_text` 是通知。

`select`、`confirm`、`input` 三种请求带可选的 `timeout`：Pi 的类型定义本来就有这个字段，它自带的 RPC 模式把调用方给的 `opts.timeout` 写进请求【源码】，我们一致——调用方传了就原样带上，没传就不带。超时的计时在 runtime 自己跑（到点按取消结算）；请求里的 `timeout` 给页面用：重载后重发的请求也带着它，页面据此呈现这枚请求的寿命。

Pi 的扩展调用 `ctx.ui.confirm` 这类接口时，请求经这条通道到达页面，应答回去后扩展继续。这是 Pi 自带的机制。

## 4. 路由层与控制面（我们补充的，不在 Pi 信纸里）

### 4.1 频道地址

信封上的地址就是**频道地址**——qink-plugin-shell 频道级句柄（`SidecarChannel`）的 `address`，也就是 Pi 的会话 id。它由宿主铸、落在 sheet id 里：对话 sheet 的 id 是 `session:<uuid>`（uuid 由插件 `mintAddress` 铸——QML 没有 uuid 函数），sheet id 落盘在前、开频道在后，所以重开应用后频道地址不变；通用 WebAppSheet 按「频道地址 = sheet id 去掉第一个 `:` 及之前的 kind 前缀」得到它，不另铸。复用器按地址把信纸交给对应 runtime；runtime 的出站行由复用器加上这个地址。频道的开/关不在这里，见 §4.2。

**含 `/` 的地址是只读镜像地址**：`<captainId>/<runId>` 把一个**子代理运行**当会话来读（`pi-harness/src/subagent-mirror.ts`，决策记录 Q46）。宿主侧零改动——子代理页签的 sheetId 是 `subsession:<captainId>/<runId>`，去掉前缀就是频道地址 `<captainId>/<runId>`，`channel.open` 的 `address` 同串。判别全在复用器：

- **硬闸**：任何含 `/` 的地址绝不递到 runtime 工厂——要么被认成镜像地址（恰好两段，段非空、不含空格、不是 `.` / `..`），要么 open 回 `invalid session id`。uuid 不含 `/`，所以这条判别是充分的。闸门是必需的：普通路找不到会话文件就 `SessionManager.create`，那会在默认会话根下造出一条**根本不存在的空会话**。镜像自己则永不 `create`。
- **只读**：放行的只有 `get_state`、`get_entries`、`get_messages`；其余（`prompt`、`steer`、`follow_up`、`abort`、`clear_queue`、`set_model`、`set_thinking_level`、`compact`、`set_session_name` 与全部 `_zu/*`）一律回 `success: false` + `error: "read-only subagent session"`。应答形状仍是标准 Pi 应答（带 `id`、`command`）。**`get_state` 诚实**：只带能证实的字段——`sessionId`、`sessionFile`、`messageCount`，只有 live 会话面才可能再带 `model`、`thinkingLevel`、`isStreaming`；文件快照没有这些现值就不带（页面按「没有事实就不画」降级：只读镜像页的页脚只在拿到
`model` 与 `thinkingLevel` 时才画「模型 · 档位」）。它还恒带 `readOnly: true`（镜像一处盖戳，不依赖数据源；真实会话不带这个字段）——页面据此走只读形态，不再由宿主喂 `readOnly` 属性。`get_entries` 与写面会话同形：`{ entries, leafId }`，条目是原样的 Pi 会话条目（支持 `since` 游标）；页面的富转录投影因此不用重写。
- **数据源三态**（`SubagentManager.mirrorSource()` 的三源裁决，给的是**原样会话面**；退役前的压扁通道 `_zu/subagents/transcript` 曾是同一套裁决的另一种投影，现已整条退役）：captain runtime 活着且该 run 有 live 子会话 → 直接读那个子会话并订阅它的事件；captain 不在或 run 已落定 → 按 `sessionPath`（索引丢了就按 `_<runId>.jsonl` 后缀）只读打开转录文件答快照，没有事件流；名册与文件都无证据 → open 显式失败并带上原因，绝不回一个空快照冒充成功。
- **不牵连**：转发的 Pi 事件只走这条镜像自己的出站口（信封上是镜像地址），绝不出现在 captain 的路由上，也不刷新 captain 的活动时刻。镜像的按需启动纪律：它只**查询**已活着的 captain，从不为「看一眼子代理」把 captain 拉起来；captain 休眠后镜像自动退回只读文件态。
- **世代随挂**：子代理的每次执行有自己的 `execution` 世代（§4.3、决策记录 Q45），`resume` 沿用 runId 换世代。镜像的订阅跟随**当前世代**，检测点搭在复用器每 1s 的状态拍上（`tickActivity`，就是 `channel.state` 的采样拍），不新增计时器：换代后事件流跟着新一代走，run 落定则摘掉已死订阅。重挂即弃旧一代的在途缓存，页面靠 `get_entries` 快照重建。
- **越界即失败**：解析出的转录文件必须按 canonical 路径落在 `subagentsRoot/<captainId>/` 之下（索引里的 `sessionPath` 可能被改过），越界与不可证一样显式失败；地址段不许是 `.`/`..`。
- **不回收，但计入活 runtime**：镜像表项不进 45s 空闲休眠与内存回收的候选（它是查看器，没有内存代价，休眠只会让只读页签在子代理长跑时莫名断流），但它**算一个活 runtime**——只要只读页开着，复用器就不自判空闲退出。这是失败安全而非资源偏好：只读页没有再发命令的通路（会话页靠用户下一次 `send` 触发重新附着、后端自动拉起），后端一退，页签就静默搁浅成打开那一刻的快照。释放只由宿主的 `channel.close` 驱动，close 也只摘镜像自己的订阅——不影响 captain，也不影响那条 run。

### 4.2 控制路由 `/process` 与宿主路由 `/host`

频道的建立/释放、进程握手是**宿主与复用器之间的事**，不是 Pi 会话操作（Pi RPC 是单会话的，`new_session` 也不接受客户端铸的 id 和 cwd）。它们不混进 Pi 数据面——就像网络层有自己的控制协议。线协议 v3 把它们分在两条路由上：

- **控制路由 `/process` 只剩 `hello`**：历史例外，Pi 现行握手词。
- **宿主路由 `/host`** 是 qink-plugin-shell 的频道 op（框架控制面，[subapp-framework.md](subapp-framework.md) §5.7；类型事实源 `framework/protocol/src/host.ts`）：开/关频道是宿主 → sidecar 的请求，应答与状态报告也从这里回。**sidecar-sdk 原生编排 open/close 的应答**——应用（复用器）只提供 `channels.open / close` 两个回调：resolve 即 `{ op, address, ok: true }`，抛错即 `ok: false` + `error` 原话；回调 resolve 之前写到同一频道上的行（重放、装载状态）先于应答出去。复用器自己不写应答。

| 操作 | 方向 | 负载 | 说明 |
|---|---|---|---|
| `hello` | 宿主 → 后端，`/process` | `{ op: "hello" }` | 返回 Pi 版本与协议版本。应答同时是「进程就绪」信号 |
| `channel.open` | 宿主 → 后端，`/host` | `{ op: "channel.open", address, params: { cwd? } }` | 按地址建立或附着会话 runtime。**幂等**：对已存在的会话再次 open 不重建，先按序重放在途一轮的事件行（从最近的 `agent_start` 到 `agent_settled`；缓存上限 8 MiB，超限放弃且不重放），再重发该会话未决的界面请求，最后 resolve 让 SDK 应答——宿主以那条应答为「会话就绪」，重放必须赶在它前面。页面重载后靠它重建流式中的那条消息、找回待应答的表单请求。`params.cwd` 缺省或空串时回退 `<状态根>/__chat__`（聊天容器的会话目录；状态根来自宿主注入的 `STEER_STATE_DIR`——聊天容器没有 cwd，宿主不替 sidecar 算）。已休眠的会话再次 open 以这次的 cwd 更新表项后重新附着。`address` 为镜像地址 `<captainId>/<runId>` 时建立的是**只读镜像会话**（§4.1）：不装配任何东西，因此没有 `loading` 状态；子会话不可证时回 `ok: false` 带原因，含 `/` 但不是这个形状的地址回 `invalid session id`。附着期间到达的信纸按序排队、在应答之前放行（它们的应答先于 `ok: true` 出去）；附着失败则每条排队信纸各回一条 Pi 形状的失败应答，再把原话交给应答 |
| `channel.close` | 宿主 → 后端，`/host` | `{ op: "channel.close", address, params: { graceMs? } }` | 释放会话 runtime，内存归还，会话文件保留。也就是「休眠」。`graceMs` 省略或 0 立即释放；大于 0 且会话 busy 时走优雅路径（终止契约，docs/sheet-termination-protocol.md）：先置 closing 拒新命令（期间到达的命令回 `session closing`），再 abort 在途 turn、级联打断子代理，宽限内等落定才释放，应答在完成后发出——宿主以这条应答为「后事办完」的凭据（插件的频道句柄等它才注销并发 `closed()`）。未知地址也回 `ok: true`（幂等）。对镜像地址，`close` 只摘镜像自己的订阅，**永不** abort 或级联那条子代理运行，也永不影响 captain 会话（§4.1） |
| `channel.state`（通知） | 后端 → 宿主，`/host` | `{ op: "channel.state", address, state, summary?, lastActiveAt?, data? }` | **频道状态报告**，取代 v2 的 `progress` 与 `activity` 两条通知。`state` 是封闭词汇 `loading / ready / running / waiting / error`；`summary`（一句话人话，宿主终止询问对话框直接用，空闲不带）与 `lastActiveAt`（epoch ms，最近一次活动时刻）是**框架级字段**，宿主消费；`data` 对宿主不透明，原样转交页面（装载清单、页脚从它派生）。只带在场的键，键序即上表的列序。三种来源见下 |
| `event`（通知） | 后端 → 宿主，`/host` | `{ op: "event", address?, name, summary?, data? }` | **框架级事件**（issues-1208 issue_7；类型事实源 `framework/protocol/src/events.ts`）：`name` 是封闭框架词汇 `steer.attention` / `steer.attentionCleared` / `steer.workCompleted` / `steer.workFailed`（或应用自定义名）；`address` 是来源频道地址（**须为本进程活频道**，缺省 = 进程级事件）；`summary` 人话（`workFailed` 带失败原因）、`data` 对宿主不透明。宿主入口盖戳 `time` 并补 `appId`（声明）。与 `channel.state` 的分工：状态是电平快照（SheetHandle 状态型 UI），事件是边沿事实（注意力消费者：toast / badge / 系统通知）。**同一观察窗先 `channel.state` 后 `event`**：waiting 上升沿（含首份快照即 waiting）→ `steer.attention`，回落 → `steer.attentionCleared`；一轮 turn 落定（`agent_settled`，非 aborted）→ `steer.workCompleted` / `steer.workFailed`（`waiting→error` 时先 cleared 后 failed）。只读镜像不发事件 |

应答形状统一是 `{ op, address, ok, error? }`，`op` 回显请求的 `channel.open` / `channel.close`。

`channel.state` 的三种来源：

1. **装载**（`state: "loading"` + `data.boot`）：attach 的各阶段完成即报，先于同频道的 open 应答。**每个会话独立装载**（User 定案：用户视角里每个对话都装载自己的资源，后端的进程复用与模型目录缓存是实现细节，不泄漏到协议——没有 new/resume 之分）——每次 attach 发 `models`（LLM 目录就绪；载荷 `providers`、`models`）与 `resources`（上下文 + 技能 + 扩展一次装完；载荷 `contextFiles`、`skills`、`skillWarnings`（结构化，带出错技能的 SKILL.md 路径）、`extensions`、`extensionErrors`、`trusted`，以及同一装载期发现的三面目录 `tools`、`mcps`、`subagents`），`boot` 是 `{ phase, elapsedMs, …载荷 }` 平铺，页面在加载屏画播报清单，已装载清单在 composer 页脚的「装载」弹层里（上下文、技能、扩展、MCP、子代理、工具六面；只读镜像页没有这个入口）。命中活 runtime 的幂等 open 不发（那种 open 只重放与重发，没有装载发生）。**`boot` 跨休眠保留**：复用器表项里留着最近一次附着的载荷（与活态快照同款），页面重载、后端休眠后装载清单仍在，重新 attach 时整体换新。
2. **活态**（`ready / running / waiting / error` + `data.live`）：复用器每 1s 对每个活 runtime 取一次快照（`tickActivity`），与上次推送比较，变化即发；`running` 时每 30s 心跳刷新 `lastActiveAt`（后台子代理长跑没有主事件也不至于显示成停滞）。`data.live` 是复用器的生命周期元数据：`running`（只折叠**物理在跑**的分量 turn / 后台 bash / 压缩 / live 子代理，**不含** pending 界面请求与待答提问——那两个是「等人」）、`turnRunning`、`bashRunning`、`compacting`、`pendingUICount`、`pendingAskCount`、`subagentRunning`、`lastTurnFailed`、`lastErrorMessage?`、`lastActiveAt`。`state` 是快照的优先级折叠（contracts `foldSessionState`，error > waiting > running > ready）：error = `lastTurnFailed`；waiting = `pendingUICount > 0 \|\| pendingAskCount > 0`（与页面 `waitingUser` 谓词同语义）；running = 物理在跑；否则 ready。复用器一处盖戳（真实 runtime、只读镜像与收口快照同盖），宿主四面（容器行/页签/composer/跨 sheet 注意力）直接消费。`lastTurnFailed` 只看主 agent 最后一轮：以最后一条 assistant `message_end` 的 `stopReason === "error"` 为准（error 置位、其余清位），`agent_start` 清位；aborted / length / 工具报错都不算。
3. **收口**：runtime 释放时补发一条活动全灭的快照（物理分量与 pending 全灭，`lastTurnFailed` 与 `lastActiveAt` 保留，人话退场）——展示态按折叠规则是 `ready`，最后一轮失败过的会话则是 `error`，失败红点不因休眠而丢。

**事件（边沿）不经 `channel.state`**：`steer.attention` / `steer.attentionCleared` / `steer.workCompleted` / `steer.workFailed` 走上表 `event` 行（attention 是对 `waiting` 电平的边沿，work* 来自 runtime 领域事实 `agent_settled`，不受 1s 采样影响；细节见 [subapp-framework.md](subapp-framework.md) §5.8）。

**去重口径**：展示态、`summary`、`lastActiveAt`、全部分量与随行的 `boot` 载荷都比——`boot` 按引用比较（载荷只在 attach 时整体换新，引用相等即同一份装载）；等值不重发。通知而非应答，不配对请求；宿主只用框架级字段推 sheet handle（`running` → busy、`waiting` → waiting、`error` 或 transport 失败 → failed、不可见时 turn 收尾或进入 waiting → unread、`lastActiveAt`），`data` 原样交给页面。`subsession` 镜像地址的快照同样从运行记录现算：`running` = 该 run 在飞（`queued`/`running` 且未落定），`turnRunning` 同义，`bashRunning`/`compacting` 恒 false，`pendingUICount`/`pendingAskCount` 恒 0，`subagentRunning` 恒 false（子会话不能再派发，两级规则）；`lastTurnFailed` = `run.status === "failed"`，`lastActiveAt` = `settledAt ?? startedAt`（镜像没有自己的事件驱动活动时刻，心跳的 `markActive()` 对它是空操作——查看器开着不等于子代理在动）。

**`status` 查询已删除。** v2 的终止裁决靠控制面 `status` 现算一次活态；v3 改读频道最近一次状态快照（`docs/sheet-termination-protocol.md` §5.1），理由三条：

- **快照最多晚 1 秒**（1s 一拍、变化即推），而容器行/页签的 busy / waiting 画的就是同一份快照——裁决与展示同源，不会出现「行里没在跑、询问却说在跑」。
- **崩溃路径同结果**：后端在跑时退出，`exited` 把 transport 标失败，但频道里最后一份快照仍是 `running`，裁决照旧问用户（与旧 status 查不到后端按 busy 的 failure-safe 同结果），close 发给已退出的进程不拉起、立即收口；空闲退出前复用器补发收口快照，裁决是 `needsTime`。
- **少一次往返就少一个超时**：旧 status 的 1.5s 兜底与「超时按 busy」随之不需要。

残余时滞如实记：开跑不到 1 秒就点关闭会按 `ready` 走 `needsTime`——close 仍带宽限走优雅路径（abort + 级联 + 宽限内等落定），只是少了那一次询问。

`/process` 与 `/host` 的应答由宿主（`SidecarRuntime` / 插件）自己处理，不投给任何 sheet；`channel.state` 宿主消费（框架级字段）也转交（`data` 给页面）。

宿主每次拉起后端都先发 `hello`，并校验 `protocolVersion`；不匹配时关停进程，本次运行内不再自动重启，见[传输](pi-harness-transport.md) §6。宿主只对运行中的进程发 `channel.close`：后端按需启动，不为「释放」把它拉起来。

会话在信封上但从未 open 过的 `<address>` 行：按 Pi 的应答形状回一条 `success: false`（`session not opened`），不自动新建，因为复用器不知道它的 cwd。两个例外：已休眠的会话——复用器保留它的地址和 cwd，命令到达时按同一个地址重新附着；空地址——公共频道的 cwd 已知（进程工作目录），允许自动附着。

这取代了早先设想的 `_zu/session/ensure`、`_zu/session/release`、`_zu/hello`——那些是把控制混进了 Pi 信纸；v1–v2 的 `/process` open / close / status / progress / activity 五个 op 也已退役（开关归 `/host` 频道 op，状态归 `channel.state`，`status` 删除）。

### 4.3 扩展 `_zu/*`

 的扩展是点名要带的 add-on，它们的操作不是 Pi 基础命令，保留 `_zu/*`（Q12 定的命名空间），作为明确标记的扩展层，走频道地址：

| 命令 | 用途 |
|---|---|
| `_zu/subagents/list`、`dispatch`、`abort` | 子代理的名册、派发、中止。**每次执行有自己的 `execution` 世代（Q45）**：`runId` 在 resume 时沿用，所以 `abort` 可选带 `execution`（取自 `list` 的 `stopControl`）——不匹配则不中止、不改状态，按本仓库错误应答风格回 `success: false` + 原因原话（`stale execution for run <runId>: expected <期望值>, live <现值>`）；不带则保持旧行为（兼容旧页面）。`list` 的 live 行只给「这一代此刻可停」的 `stopControl{runId, execution}` 能力位：它是**投影字段不是持久字段**（现算于 live 表，绝不落 `subagents/index.json`，落定行一律不带），页面据它画不画 Stop 钮并把两个值带回 `abort`。名册刷新仍不造命令（`zu.dispatch`/`zu.delivery` 条目，两者的 data 都带 `execution`） `dispatch` 可选带 `model`（`provider/model-id`）/ `thinking`（档位词表同 loadout override）＝**本次派发**的覆写，只作用于这一个运行、优先于本对话 override；坏值与目录外的模型（照 `set_model` 口径）回 `success: false`，不受理、不起运行。 |
| `_zu/todos/list`、`write` | 待办计划的读写。`write` 带 `runId`（可选 `execution` 世代）＝写那条**在飞运行**自己的计划：后端只收 `add`，落定/未知回 `run is not live`，世代不符按原话拒绝且什么都不改，子会话已建时给它发一条 plan note 引导（页面往某个 agent 的计划里追加走这条） |
| `_zu/ask/pending`、`answer` | 模型发起的结构化提问：拉取待答、回答 |
| `_zu/files/suggest` | composer `@` 文件补全的候选：以**会话 cwd**（`channel.open` 的 `params.cwd` 带入，命令不携带）枚举子树文件——git 仓库走 `git ls-files`（gitignore-aware），非仓库走带忽略启发式的遍历（条目 20000 / 深度 12 上限，超限应答标 `truncated`）；进程内 per-cwd 缓存 + 30s TTL（无 watcher）。入参 `{query, limit?}`，模糊匹配与排序（basename 命中 > 目录段命中 > 纯子序列，缺省 limit 50）在后端做，应答 `{paths: string[], truncated}` 为相对路径（POSIX 分隔符）。P1 只做会话 cwd 子树；`@/`/`@~` 绝对路径模式与 watcher 不做 |
| `_zu/tasks/list`、`read`、`stop` | 后台 bash 任务（`pi-harness/src/bgtasks.ts`；模型的入口是 `background_bash` / `task_output` / `task_stop` 三个工具，不经这里）。`list` 回 `{tasks: ZuBackgroundTask[]}`（最近的在前）；`read` 入参 `{taskId, offset, maxBytes?}`，从输出文件的字节偏移读最多 `maxBytes`（缺省 32 KiB、封顶 256 KiB）个**原始字节**，回 `{taskId, status, size, chunk, nextOffset, exitCode, truncated}`——`chunk` 是 base64（输出不是合法 UTF-8、或多字节字符被偏移切断时也不坏，页面用流式 TextDecoder 解），`size` 是当前文件字节数，`truncated` = 曾有输出超出 16 MiB 上限被丢弃；未知 taskId 走 `success: false`。`stop` 入参 `{taskId}` 回 `{task}`，已在终态的原样返回（不发信号）。任务不跨 sidecar 进程存活、不计入会话的「忙」；`task_stop` 终止整棵进程树（Windows 上是 `taskkill /F /T`）；shell 退出后 stdio 至多再等 8 秒排空，到点按 shell 的退出码落定（Q50）。主会话前台 `bash` 到预算自动转后台的进程也进同一管理器（Q51；`fg-M` 未公告 → promote 领 `bg-N`），页面用同一张后台卡渲染。 |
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

（issues-1208 issue_7）`/host` 的 `event` 是给**宿主**的框架级事实（注意力 / 工作落定），不替代这里的页面级通知；notify / status 等页面通知不变。

## 5. 规则

- **分帧**：一行一帧。数据行是「地址 + 空格 + JSON」，控制行是「`/process` 或 `/host` + 空格 + JSON」。UTF-8，单行上限 32 MiB。
- **无空格的行**：整行是负载，地址为空——公共频道，落到 `default` 会话（cwd 取进程工作目录，允许自动附着）。这样 Pi 自带的 `RpcClient` 不加修改就能驱动后端，单会话测试可以直接用它。
- **顺序**：同一个会话的消息按序到达。页面接上通道后先 `establish`（= `channel.open`；命中活着的 runtime 时先重放在途一轮的事件行，再重发未决请求，最后应答），再 `get_entries` 取快照；重放的行在快照之前到达；快照含已落盘的消息，页面按消息 `timestamp` 把它对回重放建出的行。常规消息不会经 `entry_appended` 二次到达。
- **命令的 `id`**：Pi 类型里可选，这里每条需要应答的命令都带，应答原样带回。路由负责跨频道区分，`id` 只在频道内做请求/应答配对。
- **`prompt` 的应答在受理时发出**，带 `disposition`，不等整轮结束；流式内容走事件。SDK 为此提供了 `PromptOptions.preflightResult` 钩子。被拒绝时（例如没有凭据）回失败应答。【源码】
- **`prompt` + `streamingBehavior` 是页面空闲岔的引擎裁决道**：引擎闲时字段被忽略照常开轮（`disposition:"started"`），引擎忙时入对应队列（`"steer"` 入引导道、`"followUp"` 入排队道，`disposition:"queued"`）。runtime 在 `queued` 时与 `steer`/`follow_up` 两道**对称入账本**（`ledger.track`/`trackFollowUp`，带图片）——否则 `rebuild` 的 replay 只重放账本记着的两道，入队的这条会被 `clearQueue` 抹掉且不放回（静默丢话丢图）。裸 `prompt`（不带字段）在引擎忙时被 SDK 拒绝，固定文案 `Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.`（@earendil-works/pi-coding-agent 1.10.0）——页面据此识别忙拒并升级接管；这条文案是页面耦合的 SDK 契约，SDK 升版本时需对一眼（与 `runtime.ts` 的 preflight 记账同一处）。
- **大历史**：`get_entries` 用 Pi 自带的 `since` 游标分页。
- **stdout 只有协议**，日志走 stderr。
- **stdin 结束即退出**。这是 Pi 的 RPC 模式自带的行为。
- **背压**：Pi 的 RPC 模式在 stdout 写不出去时会等。宿主读得慢，全部会话一起慢。

## 6. 与 Pi 自带 RPC 模式的差别

| | Pi 的 RPC 模式 | Steer |
|---|---|---|
| 一个进程的会话数 | 一个活动会话 | 多个，按信封上的地址路由 |
| 寻址 | 无（单会话） | 路由层信封，负载不含地址 |
| 频道开/关 | 无 | 宿主路由 `/host` 的 `channel.open` / `channel.close`（宿主 ↔ 复用器，不混进 Pi 信纸） |
| 握手 | 无 | 控制路由 `/process` 的 `hello` |
| 状态报告 | 无 | `/host` 的 `channel.state`（装载与运行态；`data` 对宿主不透明） |
| 框架级事件 | 无 | `/host` 的 `event`（attention / attentionCleared / workCompleted / workFailed；§5.8） |
| 命令的 `id` | 可选 | 需要应答的命令必填 |
| 扩展界面请求（select/confirm 等） | 原样发给客户端 | 同左，原样透传；无自建审批门（Q44） |
| 扩展操作 | 没有 | `_zu/*` |

## 7. 示意

下面只示意形状，字段的取值以 Pi 的类型定义为准；`<uuid>` 是频道地址。

页面经宿主到后端（宿主加地址；hello 与频道 op 由宿主自己发）：

```text
/process {"op":"hello"}
/host {"op":"channel.open","address":"<uuid>","params":{"cwd":"/work/proj"}}
<uuid> {"id":"3","type":"get_entries"}
<uuid> {"id":"4","type":"prompt","message":"你好"}
```

后端到宿主（复用器加地址；装载状态先于 open 应答，同一 stdout 顺序天然成立）：

```text
/process {"op":"hello","ok":true,"piVersion":"1.10.0","protocolVersion":3}
/host {"op":"channel.state","address":"<uuid>","state":"loading","data":{"boot":{"phase":"models","elapsedMs":12,"providers":["anthropic"],"models":7}}}
/host {"op":"channel.state","address":"<uuid>","state":"loading","data":{"boot":{"phase":"resources","elapsedMs":48,"contextFiles":["/work/proj/AGENTS.md"],"skills":[],"skillWarnings":[],"extensions":[],"extensionErrors":[],"trusted":true}}}
/host {"op":"channel.open","address":"<uuid>","ok":true}
<uuid> {"id":"4","type":"response","command":"prompt","success":true,"data":{"disposition":"…"}}
<uuid> {"type":"turn_start"}
<uuid> {"type":"message_update","usage":{},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"你"}}
/host {"op":"channel.state","address":"<uuid>","state":"running","summary":"正在运行 turn","lastActiveAt":1734518400000,"data":{"boot":{…},"live":{"running":true,"turnRunning":true,"bashRunning":false,"compacting":false,"pendingUICount":0,"pendingAskCount":0,"subagentRunning":false,"lastTurnFailed":false,"lastActiveAt":1734518400000}}}
```

注意 `<uuid>` 后面的 JSON 里没有任何 `sessionId` 或路由字段——地址全在信封上；`/host` 行的 `data` 里是复用器自己的元数据，宿主只认 `state` / `summary` / `lastActiveAt` 三个框架级字段。

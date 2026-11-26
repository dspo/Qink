# 线协议

## 1. 定位

**线协议就是 Pi 自带的 RPC 协议，经 stdin 与 stdout 承载。**

命令、应答、事件、扩展界面的请求与应答，都用 Pi 的定义，一个字段不改。只补充两处：多会话的路由字段、`_zu/*` 扩展。不引入 ACP、AG-UI、AHP 的事件和词汇。

## 2. Pi 的 RPC 协议

### 2.1 它本来就是 stdio 上的 JSON 行【源码】

Pi 的 `modes/rpc` 模块注释原文：

> Headless operation with JSON stdin/stdout protocol. Used for embedding the agent in other applications.

它用 `attachJsonlLineReader` 读 stdin，用 `serializeJsonLine` 写 stdout。stdin 结束时释放资源并退出。包的入口导出了全部类型和一个参考客户端 `RpcClient`。

### 2.2 五种消息

| 消息 | 类型名 | 形状 |
|---|---|---|
| 命令 | `RpcCommand` | `{ id, type, …参数 }` |
| 应答 | `RpcResponse` | `{ id, type: "response", command, success, data }`，失败时是 `error` |
| 事件 | `JsonAgentSessionEvent` | Pi 的事件，经 `toJsonEvent` 转换 |
| 界面请求 | `RpcExtensionUIRequest` | `{ type: "extension_ui_request", id, method, …参数 }` |
| 界面应答 | `RpcExtensionUIResponse` | `{ type: "extension_ui_response", id, value 或 confirmed 或 cancelled }` |

### 2.3 命令

34 种，原样使用：

| 类别 | 命令 |
|---|---|
| 对话 | `prompt`、`steer`、`follow_up`、`abort`、`clear_queue`、`bash`、`abort_bash` |
| 会话 | `new_session`、`switch_session`、`fork`、`clone`、`get_fork_messages`、`set_session_name` |
| 模型与档位 | `get_available_models`、`set_model`、`cycle_model`、`get_available_thinking_levels`、`set_thinking_level`、`cycle_thinking_level` |
| 队列策略与自动化 | `set_steering_mode`、`set_follow_up_mode`、`set_auto_compaction`、`set_auto_retry`、`abort_retry` |
| 压缩 | `compact` |
| 状态与历史 | `get_state`、`get_session_stats`、`get_entries`、`get_tree`、`get_messages`、`get_last_assistant_text`、`get_commands`、`export_html` |

`get_state` 的应答里已经有：当前模型、思考档位、是否在流式输出、是否在压缩、会话文件与 id、会话名、消息数与排队数。`get_entries` 带 `since` 游标。

### 2.4 事件

后端把每个 `AgentSessionEvent` 经 `toJsonEvent` 转换后写出一行。`toJsonEvent` 是 Pi 自己的线上形式：`message_update` 只留 `usage` 和增量，去掉「到目前为止的完整消息」；`toolcall_start` 补上 `id` 和 `toolName`。所以不需要自己定「只转发增量」的规则。

用到的分两类：

- **事件流**：`turn_start`、`turn_end`、`message_start`、`message_update`、`message_end`、`tool_execution_start`、`tool_execution_update`、`tool_execution_end`、`agent_start`、`agent_end`、`agent_settled`、`queue_update`、`compaction_start`、`compaction_end`、`bash_execution_update`。
- **会话记录**：`entry_appended`。Pi 每追加一条会话记录就发一次。

### 2.5 扩展界面请求

九种 `method`，原样使用。`confirm`、`select`、`input`、`editor` 需要应答；`notify`、`setStatus`、`setWidget`、`setTitle`、`set_editor_text` 是通知。

Pi 的扩展调用 `ctx.ui.confirm` 这类接口时，请求经这条通道到达页面，应答回去后扩展继续。这是 Pi 自带的机制。

## 3. 我们补充的部分

### 3.1 多会话的路由字段

Pi 的 RPC 模式一个进程只有一个活动会话：`runRpcMode` 把进程的 stdin 与 stdout 绑在一个会话上。Steer 一个进程承载多个会话，所以：

- 每条会话级消息带 `sessionId`。命令、应答、事件、界面请求都是。
- `sessionId` 缺省时落到默认会话。这样 Pi 自带的 `RpcClient` 不加修改就能驱动后端，单会话的测试可以直接用它。
- 命令的 `id` 在 Pi 的类型里是可选的。这里每条需要应答的命令都带，应答原样带回。Pi 的参考客户端也是这么做的。

### 3.2 `_zu/*` 命令

Pi 的 RPC 没有的操作放进 `_zu/*`，形状沿用 `RpcCommand` 和 `RpcResponse`：

| 命令 | 用途 | 原型 |
|---|---|---|
| `_zu/hello` | 进程级，不带 `sessionId`。返回 Pi 版本、协议版本、后端具备的能力。应答同时是「进程就绪」的信号 | MCP、LSP 的 `initialize` |
| `_zu/session/ensure` | 按 `sessionId` 和 `cwd` 建立或附着会话。新会话的 id 由客户端铸 |  的会话建立（客户端铸 id） |
| `_zu/session/release` | 释放会话，内存归还，会话文件保留。也就是「休眠」 |  的会话释放 |
| `_zu/set_approval_policy` | 审批策略：`ask`、`auto`、`read-only` |  的审批策略 |

Pi 自带的 `new_session`、`switch_session` 假定进程里只有一个活动会话，且新建时不接受客户端铸的 id。多会话按 id 附着、以及铸 id 新建，是 Pi RPC 没有的，所以用 `_zu/session/ensure` 补上。
| `_zu/subagents/list`、`transcript`、`dispatch`、`abort` | 子代理的名册、转录、派发、中止 |  |
| `_zu/todos/list`、`write` | 待办计划的读写 |  |
| `_zu/ask/create`、`pending`、`answer` | 模型发起的结构化提问 |  |

`_zu/session/ensure` 要处理 Pi 的一个行为：Pi 在首条消息之前不落盘，附着一个空会话会失败，这时按同一个 id 新建。

### 3.3 审批用 Pi 的 select

不引入 ACP 的权限请求。审批就用 Pi 自带的 `select`：

- 权限门是一个 Pi 扩展，挂在 `tool_call` 钩子上。需要审批时它调用 `ctx.ui.select`，产生一条标准的 `extension_ui_request`（`method` 为 `select`），选项是「允许一次」「始终允许」「拒绝」。
- 页面把它渲染成审批卡。用户选择后经 `extension_ui_response`（`value` 为选中的字符串）送回，扩展继续。
- 「始终允许」按工具记在权限门内部，不上线。
- 页面把审批卡对到那个已发出 `tool_execution_start`、还没 `tool_execution_end` 的工具调用。Pi 先发 `tool_execution_start`，再进入工具准备（权限门在这一步），所以审批到达时工具调用部件已经在。【源码】

 的权限门实际就是三个选项，这里保持一致。

### 3.4 应用级通知不另造消息

状态文字、工作指示、标题、提示这类通知，走 Pi 扩展界面请求里现成的 `notify`、`setStatus`、`setWidget`、`setTitle`。审批策略变更由 `_zu/set_approval_policy` 的应答确认，页面自己知道新值。所以不需要新造一种后端到页面的通知消息。

## 4. 规则

- **分帧**：一行一个 JSON，UTF-8。单行上限 32 MiB。
- **顺序**：同一个会话的消息按序到达。页面先 `_zu/session/ensure`，再 `get_entries` 取快照；快照的应答之后到达的 `entry_appended` 都是新增。同一条消息会经 `message_end` 和 `entry_appended` 到达两次，按 id 去重。
- **大历史**：`get_entries` 用 Pi 自带的 `since` 游标分页。
- **stdout 只有协议**，日志走 stderr。
- **stdin 结束即退出**。这是 Pi 的 RPC 模式自带的行为。
- **背压**：Pi 的 RPC 模式在 stdout 写不出去时会等。宿主读得慢，全部会话一起慢。

## 5. 与 Pi 自带 RPC 模式的差别

| | Pi 的 RPC 模式 | Steer |
|---|---|---|
| 一个进程的会话数 | 一个活动会话 | 多个，按 `sessionId` 路由 |
| 命令的 `id` | 可选 | 需要应答的命令必填 |
| 握手 | 没有 | `_zu/hello` |
| 审批 | `select` / `confirm` | `select`，三个选项 |
| 扩展操作 | 没有 | `_zu/*` |

## 6. 示意

下面只示意形状，字段的取值以 Pi 的类型定义为准。

页面到后端：

```json
{"id":"1","type":"_zu/hello"}
{"id":"2","sessionId":"s1","cwd":"/work/proj","type":"_zu/session/ensure"}
{"id":"3","sessionId":"s1","type":"get_entries"}
{"id":"4","sessionId":"s1","message":"你好","type":"prompt"}
```

后端到页面：

```json
{"id":"1","type":"response","command":"_zu/hello","success":true,"data":{"piVersion":"1.5.0"}}
{"id":"2","sessionId":"s1","type":"response","command":"_zu/session/ensure","success":true}
{"id":"4","sessionId":"s1","type":"response","command":"prompt","success":true,"data":{"disposition":"…"}}
{"sessionId":"s1","type":"turn_start"}
{"sessionId":"s1","type":"message_update","usage":{},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"你"}}
```

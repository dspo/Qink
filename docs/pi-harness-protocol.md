# 线协议

## 1. 定位

**ACP 的信封，Pi 原生事件做负载。**

信封、握手、会话方法、权限请求、表单请求都取自 ACP。流式负载不再是 ACP 的类型化块，而是 Pi 的事件原样转发。它与 ACP 只差这一处，所以它不是合规的 ACP agent，标准 ACP 客户端看不懂它的事件流。

## 2. 设计点与原型

| 设计点 | 做法 | 原型 |
|---|---|---|
| 分帧 | 一行一个 JSON，UTF-8，单行上限 32 MiB | ACP 和 MCP 的 stdio 传输； `acp.rs` 的上限 |
| 信封 | JSON-RPC 2.0：请求、应答、通知 | ACP、MCP、AHP、LSP |
| 会话寻址 | 每条会话级消息的 `params.sessionId` | ACP |
| 握手 | `initialize` 返回协议版本、能力、名称与版本；随后发 `initialized` 通知；版本不符即断 | `initialize` 来自 ACP；`initialized` 来自 MCP 和 LSP；版本不符即断来自 AHP |
| 会话生命周期 | `session/new`、`load`、`resume`、`close`、`list`、`set_title` | ACP |
| 发消息 | `session/prompt`，返回 `stopReason` | ACP |
| 取消 | `session/cancel` 通知 | ACP |
| 事件流 | `session/update` 通知，种类是 `_zu/event`，负载是 Pi 事件 | 通知外壳来自 ACP；「原样转发原生事件」的原型是 AG-UI 的 `RAW` 事件；自定义种类的命名原型是  的 `_zu/session_banner` |
| 序号与恢复 | 每条更新带 `seq`；`session/resume` 可带 `lastSeenSeq`，后端选择重放或给快照 | AHP 的 `reconnect` |
| 历史加载 | `session/load` 先按序重放会话记录，再应答 | ACP 对 `load` 的规定 |
| 审批 | `session/request_permission` 请求 | ACP |
| 表单 | `elicitation/create` 请求 | ACP 和 MCP |
| 标题与通知 | `session_info_update`、`notice` | ACP |
| 配置 | `session/set_config_option`、`session/set_mode`，以及对应的更新通知 | ACP |
| 扩展方法 | 下划线命名空间 `_zu/*` | ACP 的扩展约定； 的 `_zu/*` |
| 错误 | JSON-RPC 错误码，`data` 里放字符串错误码 |  的 `errors.ts` |

AG-UI 和 AHP 只作为原型引用，不引入它们的依赖。

## 3. 消息目录

### 3.1 握手

页面先发请求：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}
```

后端应答 `protocolVersion`、`agentCapabilities`、`agentInfo`（`name` 和 `version`）。页面再发通知 `initialized`，之后才能发其他消息。

### 3.2 会话

| 方法 | 参数 | 说明 |
|---|---|---|
| `session/new` | `cwd`；客户端铸的会话 id 放在 `_meta.sessionId` | 新建会话。应答带 `sessionId`、`modes`、`configOptions` |
| `session/load` | `sessionId`、`cwd` | 打开已有会话。先按序重放会话记录，再应答 |
| `session/resume` | `sessionId`、`cwd`，可选 `lastSeenSeq` | 恢复休眠的会话，不重放。带了 `lastSeenSeq` 时，后端补发之后的更新，或回一份快照 |
| `session/close` | `sessionId` | 释放会话。会话文件保留 |
| `session/list` | 无 | 列出会话 |
| `session/set_title` | `sessionId`、`title` | 改标题 |

Pi 在首条消息之前不落盘。恢复一个空会话会得到「会话不存在」，这时按同一个 id 走 `session/new` 原地重建。

### 3.3 命令

| 方法 | 参数 | 说明 |
|---|---|---|
| `session/prompt` | `sessionId`、`prompt`（文本块数组） | 开始一轮。应答带 `stopReason` |
| `session/cancel` | `sessionId` | 通知，没有应答。打断当前轮，待应答的审批和表单回 `cancelled` |
| `session/set_config_option` | `sessionId`、`configId`、`value` | `configId` 是 `model` 或 `thought_level` |
| `session/set_mode` | `sessionId`、`modeId` | 取值 `ask`、`auto`、`read-only` |

### 3.4 事件流

后端到页面的所有事件都是 `session/update` 通知：

```json
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"…","seq":42,"update":{"sessionUpdate":"_zu/event","event":{"type":"text_delta","contentIndex":0,"delta":"你好"}}}}
```

`event` 是 Pi 的事件，字段名取自 `@earendil-works/pi-coding-agent` 的类型定义，一个都不改。用到的分两类：

- **事件流**：`turn_start`、`turn_end`、`message_start`、`message_update`、`message_end`、`tool_execution_start`、`tool_execution_update`、`tool_execution_end`、`agent_start`、`agent_end`、`agent_settled`、`queue_update`、`compaction_start`、`compaction_end`、`bash_execution_update`。
- **会话记录**：`entry_appended`。Pi 每追加一条会话记录就发一次。

Pi 的事件里没有、仍然用 ACP 标准种类的只有四样：`available_commands_update`、`config_option_update`、`current_mode_update`、`notice`。

### 3.5 转发规则

1. **`message_update` 只转发增量。** Pi 的这个事件除了增量 `assistantMessageEvent`，还带「到目前为止的完整消息」`message`。长消息流下来是平方级的字节数，而宿主侧的编码开销与字节数成正比。`message` 去掉，完整的消息等 `message_end` 再发。所有流式协议都只发增量：ACP 的 `agent_message_chunk`、AG-UI 的 `TEXT_MESSAGE_CONTENT`、AI SDK 的 `text-delta`。
2. **序号单调递增。** 每个会话一条序号，从重放的第一条开始。页面发现跳号就发 `session/resume` 带 `lastSeenSeq`。
3. **大会话内容走引用。** 见[传输](pi-harness-transport.md) §4。
4. **日志不进 stdout。** stdout 只有协议。

### 3.6 审批与表单

两者都是后端发给页面的请求，页面的应答要带同一个 `id`。

**审批**用 `session/request_permission`。参数带 `toolCall`（`toolCallId`、`title`、`kind`、`rawInput`）和 `options`。选项的 `kind` 是四选一：`allow_once`、`allow_always`、`reject_once`、`reject_always`。应答是 `{ outcome: { outcome: "selected", optionId } }` 或 `{ outcome: { outcome: "cancelled" } }`。

**表单**用 `elicitation/create`。参数是 `message` 和 JSON Schema 形式的 `requestedSchema`。应答是 `action`（`accept`、`decline`、`cancel`）加 `content`。

Pi 扩展的四个界面调用都映射到表单请求：`confirm`、`select`、`input`、`editor`。项目信任的询问在 `session/new` 进行中就会发生。

这两种请求在 Pi 那边是阻塞调用。页面不应答，这一轮就一直停着。

### 3.7 扩展方法

沿用  的名字和形状：

| 方法 | 方向 | 用途 |
|---|---|---|
| `_zu/subagents/list`、`transcript`、`dispatch`、`abort` | 页面到后端 | 子代理的名册、转录、派发、中止 |
| `_zu/todos/list`、`write` | 页面到后端 | 待办计划的读写 |
| `_zu/ask/create` | 后端到页面 | 模型发起的结构化提问 |
| `_zu/ask/pending`、`answer` | 页面到后端 | 重启后取回未答的提问；提交答复 |

## 4. 错误

JSON-RPC 的错误对象。数字码沿用  的取值，`data.code` 里放字符串错误码：

| 数字码 | 含义 |
|---|---|
| `-32700` | 解析失败 |
| `-32600` | 请求不合法 |
| `-32601` | 方法不存在 |
| `-32602` | 参数不合法 |
| `-32603` | 内部错误 |
| `-32800` | 请求已取消 |
| `-32002` | 资源不存在，例如会话不存在 |

## 5. 大小与限制

- 单行上限 32 MiB，超过即视为失步。
- 不支持 JSON-RPC 的批量数组。
- stdout 只写协议。

## 6. 待确认：命令用哪套名字

上面的命令用的是 ACP 的方法名，这是已接受的定位。

核对 Pi 1.5.0 的发布包时发现，Pi 自带的 RPC 模式有一套自己的命令词汇。它的传输是 HTTP，所以传输不能照搬，但命令名是 Pi 上游的词汇：

`prompt`、`steer`、`follow_up`、`abort`、`compact`、`set_model`、`set_thinking_level`、`get_commands`、`get_state`、`get_tree`、`get_entries`、`get_messages`、`get_session_stats`、`new_session`、`switch_session`、`set_session_name`、`extension_ui_request`、`extension_ui_response` 等。

两套名字的比较：

| | ACP 的方法名（现方案） | Pi 自带 RPC 的命令名 |
|---|---|---|
| 与  现有代码的关系 | 它的后端和前端已经按这套名字实现 | 要重新对一遍 |
| 与 Pi SDK 的关系 | 请求要翻译一次才调到 SDK | 与 SDK 的方法一一对应 |
| 审批 | 有结构化的权限请求 | 走通用的 `extension_ui_request` |
| ACP 没有的操作（`steer`、`follow_up`、`compact`） | 需要另起名字 | 直接可用 |

无论选哪套，`steer`、`follow_up`、`compact` 这几个 ACP 没有的操作都按 Pi 的叫法，放在 `_pi/*` 下。

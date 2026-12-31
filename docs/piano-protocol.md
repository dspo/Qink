# Piano sidecar 线协议

> 事实基线：`piano-harness`（`@earendil-works/pi-durable` 1.12.0）与宿主 `PianoLink`
> 之间的线协议。本文是双方唯一的契约事实源；TS 侧实现 `piano-harness/src/server/`，
> C++ 侧实现 `src/backend/piano/`，两边的测试都对照本文。

## 1. 原则

- **QML 适应 durable，不是 durable 适应 QML。** 命令名、视图形状、字段名一律用
  durable 的词汇（`submit` / `configure` / `compact` / `pi.inbox` / `pi.live` …），
  不为迁就任何一方的旧形状做改名或转接。宿主 C++ 只做协议客户端必须做的事：
  分帧路由、把视图增量应用到模型上、以 Qt 模型和类型化属性暴露给 QML。
- 线上只有 durable 的提交态。没有「事件词汇」层：UI 看到的是 `ConversationView`
  及其增量，不是翻译过的事件流。

## 2. 分帧与路由

- stdin/stdout，换行分帧，帧体 = `<address> <payload>`，payload 为单行 JSON。
- `/process`：进程级控制路由。hello 握手与全部进程级请求/应答、进程级事件。
- `/host`：框架路由（sidecar-sdk 的 `channel.open` / `channel.close`），不承载应用语义。
- 其他 address：**频道**。一个频道对应一个已附着（attach）的会话。地址由宿主铸造
  （`SidecarProcess::mintAddress()`），随 `channel.open` 告知 sidecar。
- 协议版本：`@steer/protocol` 的 `PROTOCOL_VERSION`（频道化信封，与 `zu` 同版）。

## 3. 消息形状

每个 payload 都是 JSON 对象，带 `op` 字段。

```
请求   { "op": "<name>", "id": <n>, ...args }
应答   { "op": "<name>", "id": <n>, "ok": true, ...result }
       { "op": "<name>", "id": <n>, "ok": false,
         "error": { "name": "<类名>", "message": "<说明>" } }
推送   { "event": "<name>", ... }
```

- `id` 由请求方分配，应答原样带回；同一方向上 `id` 不必全局唯一，但同一
  `op` 的在途请求之间不得重复。
- `error.name` 是 durable/pi-ai 抛出的错误类名（`ConversationBusy`、
  `ConversationIdle`、`ReadOnlySession`、`StorageRequestError` …），未知时为
  `Error`。宿主按名字分支，不解析 message。
- `ok: false` 之外的一切服务端→宿主消息都是 `event`。

## 4. 进程级操作（路由 `/process`）

| op | 参数 | 结果 |
| --- | --- | --- |
| `conversations.list` | `includeChildren?: boolean` | `conversations: ConversationSummary[]` |
| `conversations.create` | `cwd, title?, model?` | `conversation: ConversationSummary` |
| `conversations.setTitle` | `conversationId, title` | — |
| `conversations.graph` | `conversationId` | `nodes: ConversationSummary[]`, `edges: GraphEdge[]`（§12） |
| `models.list` | — | `providers: ProviderSummary[]`, `report: CatalogReport` |
| `login.providers` | — | `providers: LoginProviderSummary[]` |
| `login.start` | `provider, method: "oauth" \| "api_key"` | `loginId` |
| `login.answer` | `loginId, promptId, value: string` | — |
| `login.cancel` | `loginId` | — |
| `login.logout` | `provider` | — |
| `usage` | — | `UsageState`（`harness.usage()` 原样） |
| `usage.go` | — | `{ available, reason?, rolling?, weekly?, monthly?, fetchedAt }`（§12） |
| `selfcheck` | — | 见 spike 报告 |
| `economizer.status` | `cwd` | repo 级 economizer 状态（`piano.economizer.repo` 快照：microskills facts / toolprune 证据与决策 / loopguard envelope） |
| `economizer.restoreTool` | `cwd, tool` | `{ restored: boolean }`——恢复被剪工具（追加新决策快照；`restored` 后不再自动剪） |
| `economizer.forgetFact` | `cwd, factId` | `{ forgotten: boolean }`——忘记一条 micro-skill fact（进 forgotten，后续新会话不再注入） |

`ConversationSummary`：

```
{ id, title, key?, cwd, model?: { provider, modelId }, parent?: { conversationId, at },
  forkOrigin?: { conversationId, entryId, reason },   // 仅分叉会话带（§5 fork / §12）
  newestEntryId?: number, busy: boolean,
  child?: true, parentConversationId?: number }   // 仅子会话带末尾两字段（§11）
```

- `title` 取自会话文档 `piano.meta`（§7）；没有时用首条用户输入的文本截断。
- `key` 是宿主铸造的稳定会话键（`piano:<containerId>-<n>`，§5/§7）：会话身份
  归宿主，数值 `id` 只作 sidecar 内部/诊断。创建提交写入 piano.meta 后不变；
  fork 默认无键，调用方给 `options.key` 才有。
- `busy` 即该会话 `pi.live.run` 是否在场。列表按 `newestEntryId` 降序。
- `conversations.list` 缺省排除子会话（`child` 在场的，§11）；`includeChildren: true`
  才包含。

`ProviderSummary`：

```
{ id, name, auth: ("oauth" | "api_key")[], credential?: { type },
  models: [{ id, type, name, contextWindow, maxTokens, reasoning, input: string[],
             cost: { input, output, cacheRead, cacheWrite } }] }
```

`LoginProviderSummary`（`login.providers`，登录入口用）：

```
{ id, name, auth: ("oauth" | "api_key")[], credential?: { type } }
```

与 `models.list` 的 ProviderSummary 区别：不带 `models`，并且**不限于模型目录里
已注册的 provider**——还会列出 pi-ai 内置目录里的其余 provider（如未登录的
`opencode-go`），保证每个可登录的 provider 都有登录入口（否则登录卡只能列
目录里已有凭据的 provider）。顺序：目录已注册者在前，其余内置按内置目录顺序。

`models[].type` 是模型面类型（"chat" 为缺省；分类器 "classifier" 不进这个
清单，见 `report.classifiers`）——`PianoModelModel::resetFromProviders` 只收
`type == "chat"`。

`CatalogReport`（`models.list` 的 `report`）：agentDir 实况诊断。providers 为空
时宿主 UI 不该只说「没有可用模型」——用它说明真实原因与确切路径（空清单也要
如实报出诊断，不要含糊地声称「models.json 不存在」）。

```
{
  agentDir: string,                  // pi 配置目录（缺省 ~/.pi/agent）
  injected?: true,                   // Models 由调用方注入（测试形态）；
                                     // 其余字段仍按 agentDir 实况如实报告
  auth: {
    path: string,                    // <agentDir>/auth.json
    exists: boolean,
    readable: boolean,
    error?: string,                  // 凭据清单读不出来（如 auth.json 非合法 JSON）
    providers: string[]              // 有凭据的 provider id（credentials.list()）
  },
  modelsJson: {
    path: string,                    // <agentDir>/models.json
    exists: boolean,
    error?: string,                  // 装载错误（读不到/JSON 坏/结构坏）
    warnings: string[]               // 结构性问题逐条（不认识的 api、跳过的条目…）
  },
  settings: {
    path: string,                    // <agentDir>/settings.json
    exists: boolean,
    error?: string,                  // 坏文件说明；在场时不给默认项
    defaultProvider?: string,        // 只取这三个字符串字段（pi CLI 约定）
    defaultModel?: string,
    defaultThinkingLevel?: string,   // 原值；非法档位不会进 userDefaults
    modelMissing?: boolean           // 声明了默认模型但没解析出用户默认
                                     // （目录里没有，或 provider/model 字段不全）
  },
  classifiers?: {                    // 目录里可用的 classifier 模型面
    count: number,                   // 鉴权已配置（可用）的 classifier 模型数
    providers: string[]              // 有可用分类器的 provider id（升序去重）
  }                                  // Models 未传入（如注入测试未给）时整个字段缺席
}
```

字段含义：`auth.exists/readable` 是该路径上文件的 fs 实况（injected 时同样
如实报告，`injected: true` 提醒宿主这不是权威清单）；`modelsJson.warnings`
含 models.json 装载与注册两个阶段合流的警告；`settings.defaultThinkingLevel`
是原值，解析后的生效默认见下。`classifiers.count/providers` 是目录里鉴权已
配置的 classifier 模型面——classifier 不进 `providers[].models`（那是 chat
视图），宿主从这里读分类器装载实况。

用户默认（pi settings）：sidecar 打开时读 `<agentDir>/settings.json` 的
`defaultProvider` / `defaultModel` / `defaultThinkingLevel`（pi CLI 约定），
解析成生效默认——`defaultModel` 只有在 `defaultProvider` 也在场且该模型在
`models.list` 目录里时才生效；`defaultThinkingLevel` 只收 durable/pi-ai 的
合法档位（off/minimal/low/medium/high/max/xhigh）。宿主不需要自己解析
settings.json；`models.list` 的 `report.settings` 给原值与解析失败原因。

登录是双向的：`login.start` 之后 sidecar 在 `/process` 上推送

```
{ "event": "login.notify", "loginId",
  "notify": { type: "info" | "auth_url" | "device_code" | "progress", ... } }
  // pi-ai notify 事件原样；负载键叫 notify——事件名与负载同名在 JSON 上是
  // 重复键（后者胜出，事件名会丢），实现时已改名
{ "event": "login.prompt", "loginId", "promptId",
  "prompt": { type: "text" | "secret" | "select" | "manual_code", message, ... } }
{ "event": "login.done", "loginId", "ok": true }
{ "event": "login.done", "loginId", "ok": false, "error": { name, message } }
  // 流程终态：成功或 provider 侧失败；宿主自己 login.cancel 的不推 done
```

宿主以 `login.answer` 回答 prompt、以 `login.cancel` 中止（sidecar 据此 abort）。
`login.start { method: "api_key" }` 的 prompt 必有一条 `type: "secret"`。

进程级事件还有 `{ "event": "report", "report": Report }`（`HarnessOptions.onReport` 原样）。

## 5. 频道操作（路由 = 频道地址）

频道上的第一条请求必须是 `attach`；此后该频道的所有请求都作用于附着的会话。

| op | 参数 | 结果 |
| --- | --- | --- |
| `attach` | `conversationId` **或** `key, cwd?, model?, window?: { from?, min?, max? }` **或** `key, conversationId` | `conversation: ConversationRecord & { key? }, summary: ConversationSummary, view: ConversationView` |
| `detach` | — | — |
| `submit` | `submission: SubmissionDraft & { images?: ImageInput[] }, requestId?` | `submission: { id }` |
| `submissionAbort` | `submissionId` | `result` |
| `abort` | `background?: boolean` | `ConversationAbortResult`（`withdrawn` 等） |
| `configure` | `change: AgentChange` | — |
| `compact` | `instructions?` | `taskId` |
| `reset` | `handoff?` | — |
| `fork` | `at, options?: ConversationCreateOptions & { key?, reason?, then? }` | `conversation: ConversationSummary, thenError?: string`（then 提交失败但 fork 已提交时携带，§5） |
| `entries` | `query, limit, cursor?` | `Page<EntryRecord, Cursor>` 原样 |
| `rewind.list` | `at` | `{ files: [{ path, hasPreImage, currentChanged, skipped? }] }`（§12） |
| `rewind.apply` | `at, paths?: string[], force?: boolean` | `{ restored: string[], skipped: [{ path, reason }] }`（§12） |
| `agent` | — | `Agent` |
| `inbox` | `edits: InboxEdit[]` | — |
| `todo` | — | `{ items: TodoItem[] }`——会话文档 `piano.todo` 的快照（`todo_read`/`todo_write` 工具写的同一份；自定义文档不进 `ConversationView.docs`，宿主读清单走这里；从未写过/分叉空白回空数组） |
| `economizer` | — | `{ notice: LoopGuardNotice \| null, judge: JudgeVerdict \| null }`——对话级 loop guard 状态（二次卡死提示 / 最近 judge verdict）；repo 级状态与 restore/forget 走 `/process` `economizer.*` |
| `setTitle` | `title` | `summary: ConversationSummary` |
| `ask.answer` | `callId, response: AskResponse` | `{ delivered: boolean }`——向待答提问投递用户应答／忽略；无匹配待答项幂等回 `false`（§13） |

`abort` 的 `background?: boolean` 透传 durable 的 `ConversationAbortOptions`：缺省 /
`false` 是 Stop 语义（只停当前轮普通任务，后台作业与持久 shell 存活）；`true` 跨
background 边界级联中止子会话与后台任务，并等待 reached task 的 abort handler 收尾
（对话拉起的持久 shell 的 conversation-owned `piano.shellSession` task 会 cancelJob /
shell.abort 清理整棵进程树）。`/quit` 使用 `{background:true}`；会话历史、转录与
durable 记录保留（不删除），共享 MCP / codemode 资源不随单对话退出拆除。

`attach` 的寻址（会话身份归宿主）：给 `conversationId`（数值，诊断/工具路径）
按 id 附着；给 `key` 则按 piano.meta.key 寻址——键已存在就附着既有会话（恢复
路径：宿主重放同一 sheet id）；不存在而给了 `cwd` 就以该键新建（`model?` 可
一并给）再附着；两者皆无应答 `ok:false`，`error.name = "NotFound"`。
`key` 与 `conversationId` **同给**是绑定：把宿主键系到既有会话（fork 出的新会话
进新 sheet、从列表重开历史——sheet 的键由宿主铸造，会话却先于 sheet 存在）。
会话尚无键则写入 piano.meta.key，此后重放同键即续上；会话已有别的键、或键已被
别的会话占用应答 `Conflict`；同键同会话幂等。
`conversations.create` 也可带 `key`（测试/工具路径可省）；键已存在应答
`ok:false`，`error.name = "Conflict"`。应答的 `conversation` 在会话有键时带上
`key`。`summary` 与 `conversations.list` 对该会话的条目逐字段一致
（`id, key?, title, cwd, model?, parent?, newestEntryId?, busy`，子会话另有
`child` / `parentConversationId`，§11）——piano.meta
不是挂载视图文档，标题/cwd/model 宿主从视图流里读不到，attach/setTitle
随应答带全量摘要，免得为刷新标题再走一次 list。键 → 会话 id 由 sidecar
进程内索引（首用扫描一次建立，create/fork 登记），attach 不扫描。

**创建时的用户默认（pi settings，§4）**：`conversations.create` 与 attach
按键新建（`key` 未命中 + `cwd`）在宿主未显式给 `model` 时应用用户的默认
模型（`defaultProvider`/`defaultModel`，且该模型在 `models.list` 目录里才
生效），`defaultThinkingLevel` 同理进会话 agent——新建会话的 `summary.model`
即默认模型。显式 `model` 优先于默认；默认指向目录里没有的模型时会话保持
无模型（`report.settings.modelMissing` 说明原因）。fork 继承来源会话的
agent，不应用默认。

**fork 的 reason 与 then（§12 分叉图）**：`options.reason` ∈ `"fork" | "retry" |
"edit"`（缺省 `"fork"`），随 fork 的创建提交落 `piano.meta.forkOrigin =
{ conversationId: 来源会话, entryId: at, reason }`——每次分叉都写（graph 的
fork 边人类标签），摘要 `ConversationSummary.forkOrigin` 随应答带出。
`options.then` 在 fork 之后立即向**新会话**提交（受理级，应答不等运行结束）：
- `{ type: "continue" }`——重试几何：fork at 本轮 `pi.user` 条目（历史含该输入），
  新会话立即续跑。
- `{ type: "edit", text }`——编辑重发几何：fork at 本轮 `pi.user` 条目（含），
  sidecar 在新会话上先 `reset`（活动上下文切到空白）再 `send` text。模型上下文
  恰为「system + 新文本」；原输入与 `pi.reset` 留在条目历史里（转录如实可见）。
  at 取本轮首条 `pi.user` 而非「它之前那条」——durable 的 `at` 必须是真实条目，
  第一轮之前没有条目可用，这样第一轮也能编辑。
- `{ type: "send", text }`——fork 后直接 send（不改上下文；历史含原输入）。

then 缺席时 fork 出的会话保持闲置（宿主经 `forked(id,title)` 开新 sheet 绑键，
§5 attach 绑定）。非法 `reason` / `then` 形状应答 `ok:false`（`Error`）。
then 本身提交失败（durable 内部错误）**不回滚已提交的 fork**：应答仍为 `ok:true`
并带 `conversation`，另附 `thenError`（错误消息）——宿主照常开新 sheet，并经
`commandFailed("fork-then", "Error", …)` 提示「已分叉，自动提交失败」。

`SubmissionDraft`、`AgentChange`、`ConversationCreateOptions`、`EntryQuery`、
`ConversationAbortResult` 均为 durable 类型原样（JSON 表示）。

`ImageInput`：`{ path, mimeType? }` 或 `{ dataBase64, mimeType }`。sidecar 在提交前
经 pi-durable 的 `fitImages` 按会话模型的输入上限归一化，结果作为图片内容块并入
`content`（`content` 为字符串时先转成 `[{ type: "text", text }]`）。

`InboxEdit`（**一次提交**内按序应用，原子）：

```
{ "op": "move",    "id", "beforeId"?: SubmissionId }   // 移到 beforeId 之前；缺省移到末尾
{ "op": "setMode", "id", "mode": "steer" | "followUp" }
{ "op": "remove",  "id" }                               // 撤回：unanswered/aborted
```

实现依据：边界放置按 `pi.inbox.items` 的数组顺序（durable `applyBoundary`），
`InboxDoc` 为包根导出；三类编辑都在 `harness.commit` 内改该文档，提交在会话
线程上串行，所以不会与边界交错。此行为须由 `piano-harness` 的测试钉住
（重排后放置顺序、跨队列迁移、撤回）。

`requestId` 原样进入 durable 的 `requestId`：同 `requestId` 重试返回同一提交。
`submissionAbort` 的参数叫 `submissionId`（原 `id` 与请求相关 id 在同一对象上
撞名——契约修订，2026-12-28 实现时订正）。

## 6. 视图流

`attach` 应答携带首个完整 `ConversationView`（entries 窗口 + `docs`）与
`ask: { pending: PendingAsk | null }`（`piano.ask` 文档初始快照，§13）。此后每次
提交推送

```
{ "event": "view", "ops": Op[] }      // 增量
{ "event": "view", "value": ConversationView }   // 整体替换（窗口重置/超过上限时）
```

`Op` 是 Chord 的 op 数组原样（不使用 `WireOp` 的路径引用压缩），路径为全路径：

```
["r", value]                          整体替换
["s", path, value]                    赋值
["d", path]                           删除（目标是数组元素时 splice 出去，后续下标前移）
["a", path, string]                   字符串追加
["t", path, number]                   字符串截断：path 处的串变为其 slice(n)（保留从 n 起的
                                      尾段；输出窗口丢弃头部时用，chord 1.12.0 语义）
["p", path, index, removeCount, values[]]   数组拼接（增删）
["m", path, permutation[]]            数组重排
path: (string | number)[]             对象键或数组下标；s/d/a/t 不作用于根
```

流式回答是 `["a", ["docs","pi.live","generation","message","content",i,"text"], "…"]`
一类的增量；提交节流间隔由 durable 的 `settings.progress` 决定（缺省 100 ms）。

频道事件还有：

```
{ "event": "settled", "submissionId", "status": "done" | "unanswered", "reason"? }
{ "event": "ask", "pending": PendingAsk | null }   // piano.ask 文档变化（§13）
```

对应 `Submission.wait()` 的落定，宿主据此做未读与提示。

## 7. Piano 自有文档

`piano.meta`（`defineDoc`，scope `conversation`，`history: "latest"`，
`fork: "initial"`）：`{ title?: string, key?: string,
forkOrigin?: { conversationId, entryId, reason } }`。会话标题、宿主会话键与
fork 来源标注的唯一存放处；`key` 在创建提交写入（`fork: "initial"` 的分叉起
空白，默认无键），此后只读不改；`forkOrigin` 由 fork 的创建提交写入（每次
分叉都写，reason 见 §5），此后只读不改。

`piano.ask`（`defineDoc`，scope `conversation`，`history: "latest"`，
`fork: "initial"`）：`{ pending: PendingAsk | null }`。待答提问的唯一存放处
（§13）；新会话/分叉随创建提交物化初值（`pending: null`），分叉不继承父会话
的待答项。

## 8. 会话存储

- SQLite：`<STEER_STATE_DIR>/piano/sessions.sqlite`。状态根由宿主注入的
  `STEER_STATE_DIR` 派生（每个 sidecar 都带，见 `SidecarProcess` 的环境注入）；
  无该环境变量时（直跑/开发）回落 `~/.local/share/steer/piano`。
  `openNodeSqliteStorage`。
- 单进程单写者：一个 sidecar 进程承载全部会话。打开即 `resume()`；宿主退出时
  关 stdin，sidecar 走 `harness.close()`。

## 9. 语义备忘

- 关闭 sheet = 脱离（`detach` 或直接关频道），运行继续；显式 Stop 才 `abort`
  （缺省 `background:false`，后台作业按既有设计存活）。
- `/quit` = 显式退出当前对话：频道发 `abort {background:true}`（停当前轮、后台工具、
  子会话与对话拉起的持久 shell/后台作业），宿主随后关闭页签；**保留会话历史**，
  之后可从历史列表重新附着继续。`abort {background:true}` 的应答返回时 reached task
  已终态（abort handler 已执行）。
- `submit` 在忙碌时默认 follow-up；`whenBusy: "steer"` 为引导；`onAbort: "keep"`
  的条目在 `abort` 后保留，并与下一条输入同批放置。
- 进程设置 `steeringMode: "all"`、`followUpMode: "all"`：边界到达时一次放置全部
  同类条目。
- `pi.live.run` 在场即忙碌；`pi.live.tools` 为本轮工具槽；`pi.live.generation.message`
  为流式半成品；`pi.live.runFailure` 为最近一次未回答的原因。
- 无模型的会话仍接受 `submit`，但运行立即失败：提交 `unanswered`，原因
  `runFailure.reason = "no_model"`（detail "No model is configured"）。宿主
  必须在发送前拦住（依据 `models.list` 与用户默认判断会话有无可用模型），
  不能指望 submit 报错。

## 10. 录制素材（QML 侧 mock 基准）

`piano-harness/mock/<scenario>.json` 是真实协议服务（faux provider）录制的频道
帧序列：`{ scenario, attach: {conversation, summary, view}, events: [...] }`——宿主
QML 测试与台架回放直接吃它；`<scenario>.requests.json` 列出产生录制的请求
（用户「输入了什么」）。重录：`bun run record-mock`（`src/server/record.ts`
里加场景）。录制不是逐字节可重现的（faux 分块大小随机、消息 id 带时间戳、
workspace 为临时目录、节流时序随负载变化）——测试断言语义（收尾条目数、
busy/streaming 落点），不硬编码事件数或文本分块。

## 11. 子会话（subagent 派生）

`subagent` 工具为每次调用建一个**完整独立会话**（独立上下文），提交 prompt 并
等其收束后把最终回答还给父会话的模型。隔离级别按宿主决策（子会话侧页签）：

- **归属与父子关系持久化**：子会话 `ownership = { kind: "task", taskId }`（创建它的
  工具调用任务），`ConversationRecord.owner` 在场 ⇒ 子会话；`owner.conversationId`
  是父会话。子 agent 继承父会话的 model（可被参数覆盖）/thinkingLevel/extensions/
  cwd/maxTurns；tools 去掉 `subagent`（一层隔离，子会话不可再派生）。父会话
  `abort {background:true}`（`/quit`）的 ownership 级联会一并中止子会话及其 shell /
  后台作业；普通 Stop（缺省 `abort {}`）不跨越 background 边界。
- **列表过滤**：`conversations.list` 缺省排除子会话，`{ includeChildren: true }`
  才包含；子会话不进宿主主列表。
- **summary 字段**：仅子会话带 `child: true` 与 `parentConversationId`（父会话 id）；
  非子会话两字段都省略（既有录音 mock 不受影响）。attach / setTitle 随应答的
  `summary` 同样带——宿主据此对子会话开只读页签（父级只显示摘要行）。
- **只读语义**：子会话不进主列表、用户不能向其输入。频道对子会话的
  `submit` / `submissionAbort` / `abort` / `configure` / `compact` / `reset` /
  `fork` / `setTitle` 一律应答 `ok:false`，`error.name = "Forbidden"`，消息
  「子会话只读」；`detach` / `entries` / `agent` / `inbox` 照常（只读页签要读
  转录与 agent）。进程级 `conversations.setTitle` 对子会话同样 Forbidden。
- **工具结果 details**（宿主 ToolCard 消费）：

  ```
  { kind: "subagent", conversationId: number, title: string,
    status: "done" | "error" | "aborted" | "unanswered",
    durationMs?: number, usage?: { input, output, cacheRead, cacheWrite } }
  ```

  工具建成子会话后先以 `status: "running"` 报中间 details（边跑边开只读页签），
  最终结果只落四态：正常回答 `done`；子会话被中止 `aborted`；其余未回答
  （模型错误、轮数上限等）`unanswered`；派发失败（含子会话再派生的守卫拒绝）
  `error`。非 `done` 一律 `isError: true`；守卫拒绝发生在建子会话之前，无
  conversationId 可指，details 省略。
- **等待是 durable 的**：工具 park 在 `SubmissionSettled` 信号上（提交时带
  `notify`），不占长 invocation；sidecar 重启后凭 memo/checkpoint 续结，子会话
  照常跑完。宿主侧表现即：父会话 busy 直到子会话收束、工具结果落转录。

## 12. 前镜像回卷 / 分叉图 / Go 用量

### 前镜像回卷（rewind）

重试 / 回卷 / 编辑重发都走 fork 开新 sheet（§5 fork 的 reason/then）；文件回卷
用**前镜像**——write / edit / ast_edit 真正改过的文件，改之前的现有内容快照。
**bash 等其他工具的改动不在回卷范围**（UI 明示这一限制）。

- **捕获**：sidecar 进程内扩展 `piano-rewind`，在工具任务钩子上
  （`beforeTool` / `afterTool`）看 `arguments.path` 为非空字符串的 write /
  edit / ast_edit 调用——模型直发与 codemode 嵌套调用都看到（钩子按解析后的
  工具名）。路径按会话 cwd 解析为绝对路径；调用前是普通文件则读字节存前镜像，
  不在场（ENOENT）记 `exists: false`（回卷 = 删除该文件）；超过 5 MiB 或前 8 KiB
  含 NUL（二进制）只记 `skipped: "skipped:large" | "skipped:binary"`、不存字节；单会话
  `.pre` 总量超过 64 MiB 时最旧的 `.pre` 被清理并改记 `skipped: "skipped:evicted"`
  （meta 保留，`rewind.list` 如实报 `hasPreImage: false`）。
  调用前是其他形态（目录、FIFO、socket、末段符号链接）记
  `skipped: "skipped:not-file"`、不存字节——回卷对这些路径永不触碰（`exists: false`
  专指 ENOENT：把现存链接 / 管道记成「不存在」会在回卷时删掉它们；末段符号链接按
  `lstat` 判定，捕获跟链接读而写回 `rename` 会盖掉链接本身）。
  钩子幂等（同键不覆盖——唤醒/重启恢复会重放钩子）且绝不抛错（捕获失败不打
  断工具调用）。
- **落盘**：`<STEER_STATE_DIR>/piano/rewind/<conversationId>/<sha1(callId)>/<sha1(absPath)>.pre`
  （前镜像字节）与同名 `.meta.json`（`callId` 是模型 / 供应商给的 toolCall id，外部
  输入，只经 sha1 作目录段；原值留在 meta 的 `callId` 字段供诊断）：

  ```
  { path, absPath, exists, size?, hash?, postHash?, capturedAt, skipped?, callId }
  // path = 调用参数原样；absPath = 解析后的绝对路径
  // hash = 前镜像 sha256；postHash = 工具成功落定后的 sha256（afterTool 补，
  //   rewind.list 的 currentChanged 判据；≤5 MiB 才算，与捕获同界）
  ```

  `.pre` 先落、meta 后落（meta 在场即 .pre 在场）；两写都临时文件 + rename
  原子落。
- **`rewind.list`（频道 op）**：`at` = 本轮首条 `pi.user` 条目 id。一轮 = 从
  `at` 到下一条 `pi.user` 之前（或末尾）。扫轮内 `pi.assistant` 条目的
  toolCall 块（callId = 块 id）与 `pi.tool-result` 条目的 `nestedCalls.calls`
  （codemode 嵌套调用，callId = 嵌套调用 id，钩子看到的就是它），按
  `(conversationId, callId, absPath)` exact 键查 meta；未命中回退到同会话同
  absPath 的最新捕获（钩子捕获失败等落空的兜底）。应答按轮内首次出现顺序：

  ```
  { files: [{ path, hasPreImage, currentChanged, skipped? }] }
  // hasPreImage = 有可回卷记录（exists:false 也算——回卷 = 删文件）
  // currentChanged = postHash 已知且（文件没了 或 当前 sha256 ≠ postHash）
  // skipped 在场 = 该调用捕获被跳过（值即 skipped 标记）
  ```

- **`rewind.apply`（频道 op）**：`paths` 缺省 = 轮内全部；每条路径——无可回
  记录（捕获跳过 / meta 缺席 / 路径不在轮内）→ `skipped` reason
  `"noPreImage"`；`currentChanged` 且未 `force` → reason
  `"changedAfterTurn"`；否则回卷（`exists: false` 删文件，否则把 `.pre` 原子
  写回；写失败 → reason `"ioError"`）并进 `restored`（值为调用参数里的
  path）。应答 `{ restored: string[], skipped: [{ path, reason }] }`。
- **子会话只读**：两个 op 都进频道对子会话的只读守卫（§11，Forbidden）。
  子会话内的文件改动捕获在它自己的会话目录下，附着会话的 rewind 不覆盖。
- **状态根**：`<STEER_STATE_DIR>/piano/rewind/`（与 §8 同根）；sidecar 开
  harness 时由 `piano-rewind` 扩展登记，rewind 双 op 同根（单进程单写者）。

### 分叉图（conversations.graph）

`{ conversationId }` → `{ nodes: ConversationSummary[], edges: GraphEdge[] }`：
沿 parent 边上溯到根，再收全部后代（家族闭包），节点按 id 升序。边：

```
{ from, to, kind: "fork" | "subagent", at? }
// fork：from = 来源会话，to = 分叉会话，at = 分叉点条目 id（§5）
// subagent：from = 父会话，to = 子会话（§11 owner 边），无 at
```

fork 边的人类标签（reason）在节点的 `summary.forkOrigin` 上（§7）。未知
conversationId 应答 `NotFound`。家族覆盖多级分叉与「分叉再派子代理」等混合
形态（闭包迭代到不动点）。

### Go 用量（usage.go）

进程 op `{}` → 用存储的 `opencode-go` 凭据（`CredentialStore.read`；api_key
取 `key`，oauth 取 `access`）请求 opencode 端点
`GET {origin}/zen/go/v1/usage`（`Authorization: Bearer`，10 s 超时）。origin
缺省 `https://opencode.ai`，env `STEER_OPENCODE_CONSOLE_ORIGIN` 可覆盖（测
试）。opencode 还发 `x-opencode-org-id` 头；我们没有 org id，先不带试（凭据
元数据也无 org id 可补，不重试）。

```
{ available: true,  rolling?, weekly?, monthly?, fetchedAt }   // 每窗 { percent, limited, resetsAt? }
{ available: false, reason, fetchedAt }
// reason: "no-credential"（无凭据/空令牌）| "no-go"（403，无 Go 订阅）
//        | "http-<status>"（其余非 2xx）| "unavailable"（网络失败/超时）
//        | "invalid-response"（2xx 但 usage 三窗形状都不合）
```

测试不打网络：`fetch` 可注入（faux fetch），origin 可注入或 env 覆盖。


## 13. 结构化提问（ask_user_question）

模型经 `ask_user_question` 工具发起 1–4 道结构化提问（每题 1–4 个选项，
`header` ≤16、`question` ≤500、`label` ≤60、`description` ≤400、
`recommendedReason` ≤160）；工具基于 durable 的 **park + signal** 实现，不占进程、
无墙钟超时、重启后可续：

- **参数**：`{ questions: [{ question, header, multiSelect?, options: [{ label,
  description?, recommendedReason? }] }] }`。保留标签（`Other`、`Chat about this`、
  `Discuss this...`、`None of these`、`Next →` 等）fail-closed 回错误结果；子会话
  （`owner` 在场）无该工具且工具内再加守卫。`executionMode: "sequential"`、
  `callers: ["model"]`、`replay: "safe"`。
- **park**：fresh `execute` 在**一个提交**里写 `piano.ask.pending =
  { callId, taskId, questions, createdAt }`，返回 `{ kind: "sleep", signals:
  [AskAnswerSignal.key("ask:<callId>")] }`（不设 `until`）。答案信号
  `defineSignal({ name: "piano.ask.answer", version: 1 })`，值 = `AskResponse`：
  `{ action: "accept", answers: AskAnswer[] }` | `{ action: "cancel" }` |
  `{ action: "supersede" }`。
- **答案**：频道 `ask.answer` 校验 `response` 形状后，在一个提交里
  `tx.signal(...)` 并清 `pending`（原子）；信号结果 `delivered`/`duplicate` 回
  `delivered: true`，`closed`/`not_found` 清陈旧 pending 并回 `false`，无匹配
  `callId` 幂等回 `false`；畸形响应 / `accept.answers` 长度不等于
  `pending.questions` 长度一律 `Error`（不把协议 bug 伪装成用户跳过）。工具
  wake 后读信号、按答案渲染
  envelope（与旧 pi-harness 同措辞）并保证清掉自己的 pending（幂等）。
- **结果 details**（宿主结果卡消费）：
  - `{ kind: "answers", answers: AskAnswer[] }`——`answers` 与 `questions` 等长；
    `option` 空 `labels` 且无 `text` 表示未答；`text` 为补充文字；`custom` 自由输入；
    `discuss` 暂仅兼容解析/回执（本版 UI 不产出）；
  - `{ kind: "cancelled" }`——用户「忽略」；
  - `{ kind: "ack" }`——用户直接发新消息让位（工具带 `control: { terminate: true }`，
    新输入接管下一轮）；
  - `{ kind: "error" }`——保留标签 / 无 UI 等失败。
- **让位**：频道 `submit` 收到 `type: "input"` 时，先查 `piano.ask.pending` 并投
  `supersede` 信号（工具回 ack + terminate），再受理提交；`continue` 等非输入提交不
  触发。
- **abort**：park 中被 abort（Stop / 会话中止）不投信号，调度器跑工具 `cancel`
  钩子清 pending（幂等）；重启时 parked 任务与 pending 文档一起持久化，重开后
  照常可答。
- **只读**：子会话的 `ask.answer` 与其它写 op 一样回 `Forbidden`。
- **协议面**：`attach` 应答带 `ask.pending` 初始快照；`piano.ask` 文档变化经
  `watchDoc` 推 `{ event: "ask", pending }`（与 `todo` 不同：提问需要即时反应，
  所以有推送，不是纯拉取）。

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
| `models.list` | — | `providers: ProviderSummary[]`, `report: CatalogReport` |
| `login.start` | `provider, method: "oauth" \| "api_key"` | `loginId` |
| `login.answer` | `loginId, promptId, value: string` | — |
| `login.cancel` | `loginId` | — |
| `login.logout` | `provider` | — |
| `usage` | — | `UsageState`（`harness.usage()` 原样） |
| `selfcheck` | — | 见 spike 报告 |
| `economizer.status` | `cwd` | repo 级 economizer 状态（`piano.economizer.repo` 快照：microskills facts / toolprune 证据与决策 / loopguard envelope） |
| `economizer.restoreTool` | `cwd, tool` | `{ restored: boolean }`——恢复被剪工具（追加新决策快照；`restored` 后不再自动剪） |
| `economizer.forgetFact` | `cwd, factId` | `{ forgotten: boolean }`——忘记一条 micro-skill fact（进 forgotten，后续新会话不再注入） |

`ConversationSummary`：

```
{ id, title, key?, cwd, model?: { provider, modelId }, parent?: { conversationId, at },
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
  models: [{ id, name, contextWindow, maxTokens, reasoning, input: string[],
             cost: { input, output, cacheRead, cacheWrite } }] }
```

`CatalogReport`（`models.list` 的 `report`）：agentDir 实况诊断。providers 为空
时宿主 UI 不该只说「没有可用模型」——用它说明真实原因与确切路径（历史教训：
上一个 Thinking subapp 死于宿主只拿到空清单，UI 却声称「models.json 不存在」）。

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
  }
}
```

字段含义：`auth.exists/readable` 是该路径上文件的 fs 实况（injected 时同样
如实报告，`injected: true` 提醒宿主这不是权威清单）；`modelsJson.warnings`
含 models.json 装载与注册两个阶段合流的警告；`settings.defaultThinkingLevel`
是原值，解析后的生效默认见下。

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
| `abort` | — | `ConversationAbortResult` |
| `configure` | `change: AgentChange` | — |
| `compact` | `instructions?` | `taskId` |
| `reset` | `handoff?` | — |
| `fork` | `at, options?: ConversationCreateOptions & { key? }` | `conversation: ConversationSummary` |
| `entries` | `query, limit, cursor?` | `Page<EntryRecord, Cursor>` 原样 |
| `agent` | — | `Agent` |
| `inbox` | `edits: InboxEdit[]` | — |
| `todo` | — | `{ items: TodoItem[] }`——会话文档 `piano.todo` 的快照（`todo_read`/`todo_write` 工具写的同一份；自定义文档不进 `ConversationView.docs`，宿主读清单走这里；从未写过/分叉空白回空数组） |
| `economizer` | — | `{ notice: LoopGuardNotice \| null, judge: JudgeVerdict \| null }`——对话级 loop guard 状态（二次卡死提示 / 最近 judge verdict）；repo 级状态与 restore/forget 走 `/process` `economizer.*` |
| `setTitle` | `title` | `summary: ConversationSummary` |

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

`attach` 应答携带首个完整 `ConversationView`（entries 窗口 + `docs`）。此后每次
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
```

对应 `Submission.wait()` 的落定，宿主据此做未读与提示。

## 7. Piano 自有文档

`piano.meta`（`defineDoc`，scope `conversation`，`history: "latest"`，
`fork: "initial"`）：`{ title?: string, key?: string }`。会话标题与宿主会话键
的唯一存放处；`key` 在创建提交写入（`fork: "initial"` 的分叉起空白，默认无
键），此后只读不改。

## 8. 会话存储

- SQLite：`<STEER_STATE_DIR>/piano/sessions.sqlite`。状态根由宿主注入的
  `STEER_STATE_DIR` 派生（每个 sidecar 都带，见 `SidecarProcess` 的环境注入）；
  无该环境变量时（直跑/开发）回落 `~/.local/share/steer/piano`。
  `openNodeSqliteStorage`。
- 单进程单写者：一个 sidecar 进程承载全部会话。打开即 `resume()`；宿主退出时
  关 stdin，sidecar 走 `harness.close()`。

## 9. 语义备忘

- 关闭 sheet = 脱离（`detach` 或直接关频道），运行继续；显式停止才 `abort`。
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
  abort 的级联会一并中止子会话。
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

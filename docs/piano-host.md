# Piano 宿主控制器（`src/backend/piano/`）

> C++ 侧的协议客户端实现说明与 QML API 参考。线契约的事实源是
> [piano-protocol.md](piano-protocol.md)；TS 侧实现见 `piano-harness/`。

## 1. 分层

```
QML（下一块）          PianoLink 单例 + Sheet 入口
PianoLink              进程装配层（QML 单例）：piano sidecar 进程句柄 +
                       /process 进程级 op + login/report 事件投影 +
                       会话频道装配 + 两张目录模型
PianoSidecarTransport  PianoChannelTransport 的真实实现（频道地址写进程句柄）
PianoConversation      单会话频道控制器：一命令一 op 的异步请求帧，
                       视图树投影为 Qt 模型与类型化属性
PianoEntryModel        视图窗口 + earlier 页 → 条目行（typed roles）
PianoToolCallModel     转录 + pi.live.tools + 流式半成品的 toolCall 块 → 工具调用行
PianoToolCallRef       按 callId 指进工具调用行的类型化引用（随模型变化重读）
PianoInboxModel        pi.inbox.items → 排队提交行
PianoAskController     待答提问卡状态机（分页/草稿/键盘/预览/提交 payload）
PianoAskResult         已落定提问结果解析（回执卡数据面）
PianoWire / PianoDiff  Chord op 应用器（纯函数）/ id 身份差分
```

控制器不含进程装配：`PianoConversation::setTransport()` 注入非拥有的
`PianoChannelTransport`（`sendChannelRequest(payload)`，payload 为单行 JSON）。
真实实现是 `PianoSidecarTransport`（`SidecarProcess::sendToChannel` 按频道地址
写帧；分帧与地址前缀归通用层）；测试用录制假传输。

## 2. 生命周期与 attach

构造即待附着（`attached == false`）。附着有两种形态（2026-12-28 契约增补：宿主
铸造的稳定会话键）：

- **按 key**：`key`（`piano:<containerId>-<n>`）设好后 `attach(window)` 发
  `{op:"attach", id, key, cwd?, window?}`。sidecar 按 `piano.meta.key` 附着既有
  会话；不存在且带了 `cwd` 则按该 key 创建；两者皆无 → `ok:false`，错误名
  `NotFound`。恢复描述符重放同一 key，会话续上。
- **按 conversationId**：`conversationId`（十进制串）设好后发
  `{op:"attach", id, conversationId, window?}`（测试/工具面；子代理只读页签经
  `PianoLink.attachObserved` 走这一形态——只观察、不绑宿主键，服务端不写
  `piano.meta.key`、不占键位，同一子会话可被多个只读页签附着，关闭重开也不撞
  「会话已有异键」的 `Conflict`）。

attach 的 ok 应答以 `view` 初始化整棵视图树，`conversation` 的 `key`（若带）回存
到属性、数值 `id` 回填 `conversationId`（诊断用），随后 `attached == true`。
`cwd` 属性附着前可设（按 key 创建随请求携带），附着后从 `pi.agent.cwd` 派生。

## 3. 命令面（一命令一 op）

| QML 调用 | op | 备注 |
| --- | --- | --- |
| `send(text, images)` | `submit` | `whenBusy` 缺省（durable 默认 follow-up） |
| `steer / followUp` | `submit` | 显式 `whenBusy` |
| `interruptAndSend(text)` | `abort` → `submit` | abort 的应答回来才 submit（链上不乱序） |
| `continueRun()` | `submit` | `type:"continue"` |
| `abort()` | `abort` | |
| `compact(instructions)` | `compact` | |
| `reset(handoff)` | `reset` | |
| `forkFrom(entryId)` | `fork` | `at` 为数值条目 id；无 options（reason 服务端缺省 `fork`） |
| `retryFrom(userEntryId)` | `fork` | 四期：`options.reason = "retry"`、`then: {type:"continue"}`——fork 后新会话立即续跑；`at` = 本轮首条 `pi.user` |
| `editFrom(userEntryId, text)` | `fork` | 四期：`options.reason = "edit"`、`then: {type:"edit", text}`——sidecar 在新会话上先 `reset` 再 send；`at` = 本轮首条 `pi.user`（durable 的 at 须是真实条目，第一轮亦可编辑） |
| `rewindList(at)` | `rewind.list` | 四期：应答 `rewindListReply(at, files)`，`files = [{path, hasPreImage, currentChanged, skipped?}]` |
| `rewindFiles(at, paths, force)` | `rewind.apply` | 四期：应答 `rewindApplied(at, {restored, skipped})`；`force` 覆盖轮后又改的文件 |
| `setModel / setThinkingLevel` | `configure` | `AgentChange` 原词 |
| `setTitle(title)` | `setTitle` | |
| `queueRemove / queueSetMode / queueMove` | `inbox` | 一次提交一编辑（数值 id） |
| `sendNow(id)` | `inbox` → `submit`（忙碌 `abort` → `submit`） | 暂存行「立即发送」：先撤回该条；忙碌立即打断当前轮（abort 应答后 submit），空闲直发；文本与图片一并重发；write / 空内容忽略 |
| `loadEarlier()` | `entries` | 见 §5 |
| `ask.answer`（内部） | `ask.answer` | `PianoAskController::submitRequested/cancelRequested` 自动发出；`{callId, response}`，`delivered:false` 复位 submitting，失败走 `commandFailed` |

`submit` 的 `requestId` 每次调用新铸 UUID（帧级 + draft 内各带一份）。`images`
是 `QVariantList`（`{path, mimeType?}` 或 `{dataBase64, mimeType}`），原样透传给
op，归一化（fitImages）在 sidecar。请求 `id` 是会话内计数器。

入站帧 `handleFrame(msg)`：应答按 `id` 匹配在途请求，`ok:false` 弹出在途项并发
`commandFailed(op, errorName, message)`（`errorName` 是 durable/pi-ai 错误类名，
宿主按名字分支，不解析 message）；事件 `view` 应用 ops 或整值替换，`settled`
转发为 `settled(submissionId, status, reason)` 信号。id 不在途的应答按协议外帧
忽略。

## 4. 状态投影

三模型（`entries` / `toolCalls` / `inbox`，CONSTANT）每批视图变化后按 id 重差分。
`toolCalls` 的行源三合一：assistant 条目的 toolCall 块、`pi.tool-result` 条目
（按 toolCallId 并入）、`pi.live.tools` 槽（按 callId 增强 status/output/details）；
**流式半成品**（`pi.live.generation.message`）里尚未提交的 toolCall 块也造行
（`entryId` 空 = 流式中），assistant 条目提交时同 callId 的行原位匹配，不闪。
转录 delegate 与流式尾巴用 `PianoToolCallRef { model: conversation.toolCalls;
callId: block.id }` 把一个 toolCall 块绑到调用行的类型化属性
（`status` / `output` / `isError` / `hasResult` / `resultText` / `resultImages` /
`details`），随模型任何插入/删除/dataChanged 重读并按字段 NOTIFY——QML 里按主键
找模型行没有声明式写法，这就是那个写法。
派生属性等值守卫发 NOTIFY，全部读自视图树：

- `busy` = `pi.live.run` 在场；`streaming` = `pi.live.generation` 在场；
  `streamingText` / `streamingReasoning` 拼自 `generation.message.content` 的
  text / thinking 块；`generationAttempt` 即 `generation.attempt`。
- `runFailureReason` / `runFailureDetail` 读 `pi.live.runFailure`（run 重启即清，
  与 durable 的树语义一致）；`compacting` = `pi.live.compactions` 非空。
- agent 面：`modelProvider` / `modelId` 读 `pi.agent.model`；`thinkingLevel` 缺省
  `"off"`（durable 的 Agent 解析同款）；`maxTurns` 缺省 0（未设上限）。
- 用量面：`pi.usage.models` 各桶（`"provider/modelId"`）求和——`inputTokens` /
  `outputTokens` / `cacheReadTokens` / `cacheWriteTokens` / `reasoningTokens`
  （`reasoning` 为可选计数，缺省 0）/ `costUsd`（`cost.total` 求和）。
- `contextTokens`：当前上下文占用（tokens）。`pi.live.contextTokens` 在场优先；否则
  取当前上下文（最近 `head` / `edits` / `pi.reset` / `pi.compaction` 边界之后）最近一条
  有效 assistant usage——`totalTokens || input+output+cacheRead+cacheWrite`（跳过
  `aborted` / `error` 与全零 usage）；边界后尚无回复为 0。
- 待答提问：`attach` 应答的 `ask.pending` 与 `{event:"ask"}` 事件经
  `PianoAskController::setPending()` 投影；控制器持当前题、逐题草稿与预览态
  （`pending / callId / total / page / previewMode / canPrev / lastQuestion /
  answeredCount / previewItems / submitting` 与 `pickOption / moveActive /
  focusOther / setOtherText / next / prev / back / ignore / submit / editQuestion /
  handleKey`）。`latestEntryId` 为转录最后一行（跳过不自成行的 `pi.tool-result`），
  供回执卡判断「最后一行默认展开」。
- `title` 视图不携带（`ConversationRecord` 无 title；`piano.meta` 不在视图挂载面），
  来源是会话摘要（契约 §5 `ConversationSummary`）：attach / setTitle 应答各带一份，
  `PianoLink` 每次 `conversations.list` 刷新后把同键行的标题推给活会话——三处同走
  `PianoConversation::applySummary()`。首条输入落定后的缺省标题（服务端按首条用户
  输入截断）由此到位。

## 5. 翻页（`entries` op）

视图窗口只持最新一段（`ConversationWindow`），窗口前的更早条目经 `loadEarlier()`
翻页：以「模型持有最老条目 id − 1」为 `query.maxEntryId`、`order: "descending"`、
`limit: 50` 发 `entries`，页（降序）反转后经 `PianoEntryModel::setEarlier` 升序
前置。`canLoadEarlier`：视图带 `before` 即 true；页无 `next` 即到底置 false。
**根替换**（attach、整值 `view` 事件）时丢弃已取前置页并按新视图 `before` 重置
——reset/fork 可能改写历史，前置页不可跨根替换保留。

### 5.1 待答提问卡与回执卡

- `AskCard.qml`：挂在 `PianoSheet` 的 `QueuePanel` / `Composer` 上方（不是对话框），
  左缘 3px `Theme.warn` 色条。头部 `<` / `>` 线性翻题（首题禁用，末题 `>` 主色
  高亮 = 预览入口），题页与预览页共用同一张卡；单选点选自动进下一题（末题进预览），
  多选切换不推进；Other 单选互斥 / 多选叠加；键盘 `↑↓/Tab/Space/Enter/←→/Esc`
  经 `PianoAskController::handleKey` 处理（IME 组合期不抢键）；只读子会话隐藏（组件实例仍在、`visible` 关，无作答面）。
- `AskResultCard.qml`：工具结果落定后替换 `ToolCard` 的通用摘要行；折叠态标题 +
  状态 + 首题摘要，展开态逐题答案 chip / 补充文字 / 自由文本 / 未回答；非答案终态
  （跳过 / 让位 / 未完成）走安静一行式。最后一行回执默认展开（`PianoMessageBlocks`
  依 `conversation.latestEntryId` 与 block 位置注入，沿用 pi-app 规则），用户手点后
  由 timeline 的展开记忆接管。
- `PianoAskResult` 防御性解析 `arguments.questions` + `details`，畸形数据落回
  「未完成」态，不把裸 JSON / 英文 envelope 画进转录。

## 6. 录制回放

`loadRecording(file)` 吃 `piano-harness/mock/<scenario>.json`（真实协议服务的频
道帧录制）：立即就位 attach 视图并进入回放模式——传输为无操作汇，命令照常受理
但不产帧；`replayStep()` 应用下一事件（`view` ops / 整值 / `settled` 原样过
`handleFrame`），`replayAll()` 到底，`replayRemaining` 供进度显示。QML 测试与
台架直接吃录制，无需 sidecar 进程。

## 7. PianoLink（QML 单例）

`import Steer` 后以 `PianoLink` 引用（`QML_SINGLETON`；`create()` 经引擎
AppRegistry 单例查 appId `piano` 的 sidecar 声明装配，manifest 未注册时仍创建，
`status="failed"` + `statusError` 说明缺声明）。它持有一个 piano sidecar 进程
句柄（`SidecarProcess` headless 直驱），驱动进程级操作、会话频道与两张目录模型。

### 属性

| 属性 | 类型 | 语义 |
| --- | --- | --- |
| `ready` | bool | hello 握手 ok。false 时命令仍可发（排队 + 懒启动） |
| `status` | string | `idle` \| `starting` \| `ready` \| `failed`：首帧前 idle；任一命令触达（`attach` / `refresh*` / `login*` / 频道 open）即 `starting`；握手 ok → `ready`；非 0 退出或启动失败 → `failed`；`shutdown()` 的干净退出（code 0）回 `idle` |
| `statusError` | string | failed 的人话（进程退出带退出码；启动失败带原因）；未失败为空串 |
| `conversations` | `PianoConversationListModel` | 会话列表行模型（CONSTANT，对象身份恒定） |
| `models` | `PianoModelModel` | 模型目录扁平模型（CONSTANT 同上） |
| `helloReply` | var（map） | 最近一次 hello 应答原样（`protocolVersion` / `pianoProtocol` / `pianoDurableVersion` …；进程退出不清） |
| `forkGraph` | var（map） | 四期：最近一次 `conversations.graph` 应答 `{nodes, edges}`（信封键已剥；`ForkGraphLayout.projectNodes` 投影 → `layoutWithSize` 布局）；未请求为空 map |
| `goUsage` | var（map） | 四期：最近一次 `usage.go` 应答原样；文案经 `ModelPickerLogic.goUsageLines` |

### Invokables

| 签名 | 语义 |
| --- | --- |
| `attach(key, workspaceRoot, conversationId = "") → PianoConversation*` | 取/建会话（§8）。`workspaceRoot` 空串 = 不带 `cwd` 附着——服务端对「无此 key 且无 cwd」应 `NotFound`，表现为会话的 `commandFailed("attach", "NotFound", …)`。`conversationId` 非空 = 把宿主键绑到既有会话（fork 进新 sheet / 从列表重开历史：`ShellStore.instantiate("piano", nid, { workspaceRoot, conversationId })` 后 SheetHost 把 `frame.seed.conversationId` 注入 sheet）；服务端对已有异键的会话应 `Conflict`。活会话按键命中时该参数忽略。会话对象立即返回，附着在 channel.open 应答之后异步完成 |
| `attachObserved(slotKey, conversationId) → PianoConversation*` | 只读观察（子代理只读页签，二期 #2）：按 conversationId 附着既有会话，协议 attach 不带 key——不向子会话写 `piano.meta.key`。`slotKey` 只是宿主侧槽位身份（频道装配 / 活会话复用按它索引；PianoSheet 以页签 id 充当），与协议 attach 的 key 无关。任一参数为空 → `commandFailed("attach", "Error", …)` 返回 null |
| `conversationForKey(key) → PianoConversation*` | 活会话查找（无则 null） |
| `refreshConversations()` | 发 `conversations.list`，应答重建 `conversations` 模型 |
| `refreshModels()` | 发 `models.list`，应答重建 `models` 模型（只收 `type == "chat"` 条目；`report.classifiers` 是分类器面） |
| `refreshGraph(conversationId)` | 四期：发 `conversations.graph`，应答落 `forkGraph`（`{nodes, edges}`） |
| `refreshGoUsage()` | 四期：发 `usage.go`，应答落 `goUsage`（`{available, reason?, rolling?, weekly?, monthly?}`；不可用也是合法载荷，不走 commandFailed） |
| `saveTextFile(path, text) → bool` | 四期：原子写 + 建父目录；失败 `commandFailed("saveFile", "Error", …)` 回 false |
| `saveDataUrl(path, dataUrl) → bool` | 四期：`data:<mime>;base64,…` 解码后同 saveTextFile |
| `exportPath(cwd, title) → QString` | 四期：`/export` 缺省落点 `<cwd>/<yyyyMMdd-HHmm>-<slug>.md`（纯函数） |
| `exportConversation(conversation, path) → {ok, path}` | 四期：`path` 空取 exportPath；落盘 `conversation.exportMarkdown()` |
| `loginStart(provider, method)` | method 为 `"oauth"` \| `"api_key"`；loginId 从后续事件取 |
| `loginAnswer(loginId, promptId, value)` | 应答 prompt（secret/text/select/manual_code 同一入口） |
| `loginCancel(loginId)` | 中止流程（宿主自己 cancel 的不发 `loginDone`） |
| `loginLogout(provider)` | 注销凭据；应答后自动 `refreshModels()` |
| `shutdown()` | 主动停（app quit 路径）：关 stdin → 宽限杀进程组 |

### 信号

| 签名 | 语义 |
| --- | --- |
| `commandFailed(op, errorName, message)` | **link 级**进程 op 的 `ok:false`（conversations/models/login 族 + `attach` 装配失败 + `saveFile` / `export` 落盘失败）。与 `PianoConversation::commandFailed`（频道级）区分 |
| `loginNotify(loginId, type, message, url, userCode, verificationUri)` | `login.notify` 投影。type ∈ `info` \| `progress` \| `auth_url` \| `device_code`：info/progress → `message`；auth_url → `url`；device_code → `userCode` + `verificationUri`（pi-ai 事件的 `user_code` / `verification_uri` 字段） |
| `loginPrompt(loginId, promptId, type, message, options, defaultValue)` | `login.prompt` 投影（prompt 原词） |
| `loginDone(loginId, ok, error)` | 流程终态；`error` 仅 ok=false 携带（error.message）。成功后自动 `refreshModels()` + `refreshConversations()`（凭据/凭据类型就位） |
| `report(report)` | `report` 事件原样转发（map） |

## 8. 生命周期

- **懒启动**：宿主不主动拉起进程；第一条帧触达（`SidecarRuntime` 懒启动语义）
  才拉起，hello 握手 ok 后排队帧按序写出。所以 `attach()` 后 `ready` 与
  `attached` 都是异步到位。
- **崩溃/重启恢复**：进程退出（`exited`）/启动失败（`startFailed`）→ `ready`
  翻 false、`status`/`statusError` 表态、全部会话 `markDetached`（attached 翻
  false，视图数据保留）。频道句柄仍在进程表里（established 已翻 false）；下一
  条请求重启进程，`ready` 后对每个活会话**重发 channel.open** → 应答 →
  `conversation->attach(重放窗口)`。键是宿主铸造的稳定身份（piano.meta.key），
  服务端按 key 附着既有会话。channel.open 有在途标记（`openSent`）：懒启动排队
  的 open 与 ready 后的重发不会重复发帧。
- **关闭 sheet = 脱离**：QML 只需松开对 `PianoConversation` 的引用——对象由
  PianoLink 按会话键持有到进程生命周期结束，侧栏与重开的 sheet 读到的是活状态
  （运行继续，服务端侧不脱离；显式停止才 `conversation.abort()`）。重开 sheet
  再调 `attach(同一 key, 同一 root)` 返回**同一对象**。

attach 装配序（QML 不需要感知，写测试/排查用）：

1. `attach(key, workspaceRoot)`：会话对象立即创建（key/cwd 就位），铸频道地址
   → `getChannel` 登记 → 传输注入 → 发 `channel.open`（/host）。
2. sidecar 应答 channel.open → `conversation->attach({})`（契约 §5 首请求必须
   是 attach；按 key+cwd 寻址，键已存在附着既有会话，否则带 cwd 新建）。
3. attach 应答 → `attached=true`，视图树初始化（`entries` / 派生属性刷新）。

活会话刷新 `conversations` 列表行的时机：`settled` / `commandFinished("setTitle")`
/ `busyChanged`。

## 9. 两张目录模型

**PianoConversationListModel**（`PianoLink.conversations`）：行源是
`conversations.list`（`newestEntryId` 降序原序，全量快照重建）。

| 角色 | 类型 | 语义 |
| --- | --- | --- |
| `conversationKey` | string | 宿主会话键（无键会话为空串） |
| `conversationId` | string | 数值 id 的十进制串 |
| `title` | string | piano.meta 标题（无则首条用户输入截断） |
| `cwd` | string | 工作目录 |
| `busy` | bool | `pi.live.run` 在场 |
| `modelProvider` / `modelId` | string | summary.model 原词 |

**PianoModelModel**（`PianoLink.models`）：行源是 `models.list` 的 providers ×
models 展平（一行一模型；credential / oauth 是 provider 级字段投影到每行）。

| 角色 | 类型 | 语义 |
| --- | --- | --- |
| `provider` / `providerName` | string | provider.id / provider.name |
| `modelId` / `modelName` | string | model.id / model.name |
| `contextWindow` / `maxTokens` | int | tokens |
| `reasoning` | bool | 模型推理开关 |
| `credentialType` | string | `"api_key"` \| `"oauth"`；provider 无凭据为空串 |
| `supportsOauth` | bool | provider.auth 含 `"oauth"` |

`models[].type` 非缺省的条目（`classifier` 等）不入表——分类器面在
`PianoLink.modelsReport.classifiers`（`{count, providers[]}`）。

**WorkspaceFileIndex**（四期 `@` 文件补全真源；`QML_ELEMENT`，Composer 持一份）：

| 成员 | 语义 |
| --- | --- |
| `rootDir` | string，工作区根（绝对路径）。置值即异步重建；置空清空（`ready` 回 true、空集） |
| `ready` | bool，重建完成（空集也算就绪）；重建中为 false |
| `count` | int，行数 |
| `query(q, cap) → list` | `SuggestSources::fileItemsFrom` 同形条目（label = 相对路径 / detail = 目录 / kind `"file"` / ranges / rich / score），模糊内核同一份；`cap ≤ 0` 取 200 |
| 角色 `path` / `relativePath` / `name` | 绝对路径 / 相对 rootDir / basename |

git 仓库内用 `git ls-files -co --exclude-standard`（tracked + untracked-not-ignored），
否则有界走查（跳隐藏目录与 `node_modules` / `build` / `dist` / `target`，20000 文件、
12 层封顶）。重建在 worker 线程（QtConcurrent），`rootDir` 在途中变更时旧结果按代际
号丢弃。

## 10. 环境变量与状态根

| 变量 | 语义 |
| --- | --- |
| `STEER_PIANO_HARNESS` | piano sidecar 程序路径覆盖键（manifest runtime.envOverride；绝对路径原样用）。未设时按 `<源码根>/piano-harness/dist/piano-harness` 候选（SidecarRuntime devPath，本机源码树不存在即无害）。测试夹具另有 `STEER_PIANO_FIXTURE`（piano_link_test 专用，不进生产 manifest） |
| `STEER_PIANO_STATE_DIR` | piano 状态根覆盖（会话库 sessions.sqlite + daemon lock/socket 所在目录）。开发多实例 / 隔离验收用：指向临时目录即可与已安装版的 `~/.steer/piano` 隔离；未设时取 `<STEER_STATE_DIR>/piano`（宿主注入）或 `~/.local/share/steer/piano` |
| `STEER_STATE_ROOT` | 宿主状态根（不设回落 `~/.steer`）。宿主经 `STEER_STATE_DIR` 注入给 sidecar |
| `STEER_PI_NO_LOGIN_ENV` | 设 1 全局关登录 shell 环境叠加（测试快路径） |
| `STEER_ECONOMIZER_MICROSKILLS` | TokenEconomizer micro-skills 模式：`off`（缺省）/ `envfacts` / `distiller` / `envfacts+distiller` |
| `STEER_ECONOMIZER_TOOLPRUNE` | 工具剪裁开关（`on`/`off`，缺省 on）；等价于 `<agentDir>/economizer.json` 的 `toolprune` |
| `STEER_ECONOMIZER_LOOPGUARD` / `STEER_ECONOMIZER_JUDGE` | loop guard / 其后台 judge 开关（`on`/`off`，缺省 on） |

状态根（协议 §8）：sidecar 的会话库落 `<STEER_STATE_DIR>/piano/sessions.sqlite`
（`STEER_STATE_DIR` 由宿主按 `stateRoot()` 每次冷启前注入；无注入时
piano-harness 回落 `~/.local/share/steer/piano`）。单进程单写者：一个 sidecar
进程承载全部会话。

## 11. manifest 声明（下一块的登记面）

PianoLink 的 `create()` 按 §7 的查找约定读 manifest 的 `runtime` 块，需要：

```ts
runtime: {
    type: "sidecar",
    binary: "piano-harness",        // bun compile 产物名（dist/ 内）
    distDir: "piano-harness/dist",  // 开发树产物目录（相对仓库根）
    envOverride: "STEER_PIANO_HARNESS",
    protocolVersion: 3,             // 频道化信封（@steer/protocol，与 zu 同版）
    singleton: true,                // 一个进程服务全部会话（宿主监管）
    // framing 缺省 newline（换行分帧，协议 §2）
}
```

未注册时 PianoLink 仍创建（`status="failed"`、`statusError` 说明 manifest 缺
声明）——manifest 落地后同一进程内的 `attach` / `refresh*` 自然恢复，QML 无需
处理该分支之外的事情。

## 12. 录制回放（QML 台架/mock 基准）

`piano-harness/mock/<scenario>.json` 是真实协议服务（faux provider）录制的频道
帧序列：`{ scenario, attach: {conversation, view}, events: [...] }`。QML 台架
不依赖 sidecar 进程即可驱动完整 UI：

```qml
// 回放模式下传输为无操作汇：命令照常受理但不产生帧，事件由回放驱动
Component.onCompleted: {
    conversation.loadRecording("file:///…/piano-harness/mock/chat.json")  // true = 成功
    conversation.replayAll()   // 或按帧 replayStep()（replayRemaining 递减）
}
```

`loadRecording` 后会话即 `attached`（视图就位），`replayRemaining` 给出待回放
事件数。素材现算可用：`chat`（12 事件，收尾 3 条转录、busy/streaming 落
false）、`tools`、`queue`、`failure`、`images`。

# Piano economizer（TokenEconomizer 三板斧的 durable 移植）

本目录把 [TokenEconomizer](https://github.com/microsoft/TokenEconomizer)（Microsoft，MIT）的
三个机制移植到 Piano 的 `@earendil-works/pi-durable` 扩展机制与 `sessions.sqlite` 文档上：

| 文件 | 职责 |
| --- | --- |
| `config.ts` | 配置与默认值（对齐原仓 plugin 默认：microskills off / toolprune on / loopguard on） |
| `docs.ts` | durable 文档：session 级 per-repo 状态（`piano.economizer.repo`）与 conversation 级状态（`piano.economizer.conv`） |
| `transcript.ts` | durable entries → 归一化工具调用视图 |
| `microskills.ts` | envfacts（FormRepair / AbsentTool / EnvValue / Boundary / EmptyProbe）、lifecycle、proposer 输出处理、渲染 |
| `toolprune.ts` | 原仓 repo 级证据门槛（p/m/s）、protected/ever-used/restored、冷边界判定与请求级工具声明过滤 |
| `loopguard.ts` | SpiralState、rules（gate / is_stuck / backstop）、per-repo envelope、nudge 文本、judge 解析 |
| `tasks.ts` | `FoldRunTask` / `RecordNoticeTask` / `DispatchJudgeTask` / `JudgeTask` / `ProposeFactsTask` |
| `../extensions/economizer.ts` | durable extension 装配（section / beforeRequest / afterTool / afterTools / afterRun） |

## 配置面

优先级：默认值 < `<agentDir>/economizer.json` < `STEER_ECONOMIZER_*` 环境变量 <
`openPianoHarness({ economizer })` 显式 options。

- `economizer.json` 字段与 `EconomizerOptions` 同形：`microskills`（`off | envfacts |
  distiller | envfacts+distiller`）、`toolprune`、`loopguard`、`loopguardJudge`、各阈值与
  `toolpruneProtect` / `cacheRetention` 等；坏文件/坏字段只告警并忽略。
- 环境变量：`STEER_ECONOMIZER_MICROSKILLS`、`STEER_ECONOMIZER_TOOLPRUNE`、
  `STEER_ECONOMIZER_LOOPGUARD`、`STEER_ECONOMIZER_JUDGE`（`on/off/1/0/true/false`）。
- 管理面：`/process` `economizer.status` / `economizer.restoreTool` /
  `economizer.forgetFact`，频道 op `economizer` 读 loop guard notice/judge。

## 与原仓的差异（Piano 适配）

- 状态存储从 `~/.tokeneconomizer` 的 JSON 文件改为 durable 文档（`sessions.sqlite`，事务化）。
- **tool pruning 遵守缓存优先底线**：不修改 `pi.agent` / 不追加 `pi.system`，也不后台定时
  执行；在 `beforeRequest` 里按消息时间戳 + 模型 `promptCache` TTL 判定冷边界（首次上下文、
  沉寂超 TTL、换 provider/model、`retention=none`），只对该次请求过滤 `messages` 中
  system 消息的工具声明；同一活跃期用同一 `boundaryAt` 选同一份决策快照，保持缓存粘性。
- **micro-skills 注入冻结**：section 在会话内按 conversation 创建时点冻结（首次 fold 时
  把渲染文本存入 `piano.economizer.conv`），repo 后续变化不打断已有会话的 prompt cache。
- **loop guard** 的 judge 走 durable 后台任务（conversation-owned + background），不阻塞
  工具轮次；redirect 在 `afterTool` 里追加到工具结果文本，二次卡死只写 notice，绝不 abort。
  envelope 同时记录 ended-green 的 turn 长度样本与 SpiralState 信号快照，阈值自适应对齐
  原仓 `EnvelopeTracker.thresholds`（turn-scale + 信号门槛取 max(base, p90+1)）。
- 每个 run 的 loop guard 状态由 `RunInvocationTracker` 增量折叠（只增量读新 entries，
  只累计已有 result 的调用；重启后从 run.first 重建），不在每次 afterTool 重扫全 run。
- 付费调用（proposer / judge）通过当前会话模型执行，usage 记入 `pi.usage.tools`。

## License / attribution

移植的规则阈值、nudge 文本、judge prompt、envfacts/lifecycle 结构与部分正则来自
TokenEconomizer（Copyright (c) Microsoft Corporation，MIT License）。原许可证见同目录
`LICENSE.tokeneconomizer`。

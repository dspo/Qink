# thinkingjs 接线方案（P0：harness 运行时集成）

> 状态：提案（待评审）。上游事实基线：`main @ 01c283a`；thinking 吸收提交 `9a47f84`。
> **UI 扩展篇见 [thinking sheet UI 方案.md](thinking%20sheet%20UI%20方案.md)**——本方案的事件契约、control 通道与持久化回放均以该篇的 UI 需求为消费方；两篇互为引用，评审时成对阅读。
> 实验证据基线：worktree `feat/pr_qml_ui_lab`（`/Users/chenzhongrun/projects/dspo/Steer.app.worktrees/pr_qml_ui_lab/lab/`），三轮 10 组实验全部磁盘/目视验收。

## 0. 现状与缺口（已核实）

| 项 | 现状 | 证据 |
|---|---|---|
| 链接 | `thinkingjs::harness` 已链入 Steer，但 `src/backend/**` 零引用 | CMakeLists.txt:411；grep 为空 |
| 事件 | `Session.events` 批式缓冲（`vector<pair<type,payload>>`），**无订阅回调** | harness.h:116；capabilities.cpp:167-173 |
| 驱动 | `Engine::RunFile/EvalModule/RunEntry(config)` + `HotReload`；Session 由 Worker 持有 | harness.h:341-367 |
| 执行世界 | `ExecutionWorld` seam（`kExecutionWorld`），同步 `std::expected` 接口、**要求线程安全**（多 Worker + exec 线程并发）；默认 `LocalExecutionWorld`；Sandbox 写围栏经 `ExecOptions::writable_roots` | exec_world.h:8-10,38-68 |
| 业务事件词汇 | Pi 同构：`agent_start/turn_start/message_start/message_update{text_delta,thinking_delta}/message_end/tool_execution_start/update/end/turn_end/agent_end/usage/compaction` | business/src/agent.ts |
| 交互队列 | **steering/follow-up 双队列已存在**（安全边界 drain：工具批落盘后、下次模型请求前） | agent.ts:943-954,1126 |
| 取消 | RunScope/AbortController 每 run 一个；abort 分类守卫（01c283a；SDK 1.6+ 原生按 signal 分类后已退役，见 docs/pi-harness-decisions.md Q52） | control.ts:170-256 |
| 持久化 | pi 格式 append-only JSONL v3；`engine:jsonl` 原语；`loadContext` resume 桥 | business/src/session.ts:5-20 |
| 后端概念 | **subagent.ts 已存在**（UI 下钻卡有后端支撑；todo.ts 已于 Round 27 移除）；workflow(dwf) 无 | business/src/ 目录 |
| 审批 | **无交互式 permission 通道**（sandbox 围栏内自动放行；plugin manifest.permissions 仅插件面） | grep 无 control_request/elicitation 实现 |
| 边界 | `script/check-thinking-boundary.sh`：thinking 无 Qt/Steer 依赖；Steer 仅经 `harness/` 公开头 | 提交 9a47f84 |
| 交付态 | 双态构建：开发 .js / 交付 .qbc（§8.2）；LLM wire 下沉 C++（§15.7） | architecture.md |

缺口归纳：**G1 事件流式出口**、**G2 交互式会话驱动（含 steer/queue/abort 的宿主入口）**、**G3 Steer 执行世界 provider**、**G4 会话生命周期 ↔ sheet 契约**、**G5 回放/恢复**、**G6 审批 control 通道（P3 门禁）**。

## 1. 目标 / 非目标

目标：
- 进程内驱动 thinking 会话，事件实时到达 UI（流式转录），替换路径与 sidecar 共存可切换。
- fs/process 围栏到 Steer workspace；线程安全；abort/drain 与 sheet 终止契约对齐。
- JSONL v3 回放恢复会话转录；steering/follow-up 宿主可注入。
- 全程过边界守卫与许可证红线；`.scripts/bundle-mac -i -o` 不受影响。

非目标：
- 不改 thinking 业务语义（agent loop/compaction/providers 不动）。
- 不在本方案做 UI（见 UI 篇）；不做远程 ExecutionWorld（seam 已预留）。
- 不引入 ACP/AG-UI 等新线协议（docs/pi-harness-protocol.md 决策沿用：进程内直接事件，无信封）。

## 2. 架构总览

```
Steer QML sheet(kind=thinking, hosting=qml)          ← UI 篇
        │  QML 单例 ThinkingLink（属性/信号/命令方法）
src/backend/ThinkingLink.{h,cpp}  ── 队列信号 marshaling + 40ms 合帧
        │  仅 #include "harness/…" 公开头
harness::Engine ── Session ── Worker(uv_loop + QuickJS ctx)
        │  emit(type,payload) → EventSink（worker 线程回调）
        │  PostCommand(json) → control dispatcher（JS）
business/*.ts（agent loop / session JSONL / steering 双队列 / subagent / todo）
        │  engine:fs / engine:process
SteerExecutionWorld : harness::ExecutionWorld（seam Install，workspace 围栏）
```

sidecar 共存：`PiSessionLink`（现有 QML 单例 + 行路由）保留；UI 篇的行模型对两种后端同构（Pi 事件词汇），切换 = 换 Link 实现，UI 零改动。

## 3. 公开 API 扩展（thinking 侧，过边界守卫）

### 3.1 EventSink（G1）

```cpp
// harness.h 新增（公开头，无 Qt 类型）
using EventSink = std::function<void(std::string_view type, std::string_view payload)>;
struct SessionOptions { EventSink sink; /* 可选，缺省仍批式缓冲 */ };
// Engine::RunEntry / 会话创建入口接受 SessionOptions；
// capabilities.cpp emit()：若 sink 存在则同步回调（worker 线程），同时保留 events 缓冲（CLI/测试兼容）。
```

约束：sink 内**不得**回入 JS、不得抛异常穿越 C 边界；Steer 侧实现只做 MPSC 入队 + `uv_async`/`QMetaObject::invokeMethod(Qt::QueuedConnection)` 唤醒主线程。回调在 worker 线程 → 所有 UI 消费经队列信号（线程模型见 §7）。

### 3.2 交互式会话驱动（G2）

现状 `RunEntry` 为「跑入口到结束」语义；交互会话需要长活 Session + 宿主注入。设计：
- 公开 `SessionHandle`（id + 状态查询 + `PostCommand(std::string json)` + `RequestAbort(reason)`），由 Engine 创建并持有所有权语义文档化（worker 线程亲和）。
- business 入口新增 control dispatcher：`{cmd:"user_message"|"steer"|"follow_up"|"abort"|"approve", ...}` → 复用现有双队列与 RunScope（agent.ts:943-954 已具备 drain 语义，**不新造队列**）。
- `user_message` 空闲态开新 turn；运行态按 pi 语义入 follow-up/steering（UI 篇 queue 面板消费）。
- 会话结束/abort 经 sink 发 `agent_end`/`error`（分类沿用 01c283a abort 守卫）。

### 3.3 审批 control 通道（G6，P3 门禁）

现状 sandbox 围栏内自动放行。交互式审批卡需要：business 工具执行前发 `control_request{kind:"permission", tool, input摘要, id}` 经 sink → UI 卡 → `PostCommand{cmd:"approve", id, decision}` → JS promise resolve。**本项单独 PR（P3a）**，P0/P1 期间围栏内自动放行并在 UI 明示「sandbox 自动放行」徽标（不假装有人工审批）。

## 4. SteerExecutionWorld（G3）

- 实现 exec_world.h 全接口；**线程安全**（mutex 保护围栏状态；fs/process 原语本身可并发）。
- 围栏：路径 canonicalize 后必须落在 workspace root（+ 显式白名单，如临时目录）；越界返回 `std::unexpected` 错误文案（与 fs_ops.h 语义一致）。写围栏继续经 `ExecOptions::writable_roots` 传递，不另造机制。
- `Exec`：阻塞 `/bin/sh -c` 语义不变（thinking 侧在 exec 线程调用）；超时/abort 语义透传 `ExecResult`。
- `Spawn`：长活子进程句柄 `shared_ptr<SpawnedProcess>` 所有权交调用方；sheet 终止时由 ThinkingLink 登记清单统一 kill 进程组（graceful drain → force）。
- 安装：`seam::Install(kExecutionWorld, provider)` 于 ThinkingLink 初始化；诊断名 "steer-workspace"。
- 测试：围栏越界/并发/abort 三类 ctest 用例（Steer 侧 selftest 或 thinking tests 经公开头）。

## 5. 会话生命周期 ↔ sheet 契约（G4）

登记 `SheetRegistry.qml`：`case "thinking": { hosting:"qml", restore:"auto", termination:"graceful", graceMs:8000 }`（docs/sheet-termination-protocol.md / canvas-persistence.md 沿用）。
- body：UI 篇 `ThinkingSheet.qml`；SheetHandle 上报：busy=`agent_start..agent_end`、unread=后台 sheet 的 `message_end`、failed=`error`/abort 分类。
- 终止处理器：graceful = `RequestAbort("sheet_close")` + drain 等待 `agent_end`；forceHook = Worker 回收 drain_timeout 强制取消（harness.h:196-209 语义）+ Spawn 清单 kill。
- 恢复：restore auto → 描述符 params.sessionId → §6 回放。

## 6. 持久化与回放（G5）

- 落盘：business session.ts 既有 JSONL v3（`engine:jsonl`），路径约定 `<appdata>/sessions/<id>.jsonl`（Steer provider 围栏内）。
- 恢复：`loadContext` resume 桥续跑；**转录快照** = 读 JSONL entries → UI 篇归约器同一 reduce 路径重放（实时与快照单出口，pi-app transcript.ts 语义镜像）。
- compaction 条目 → UI 篇 note 行（「上下文已压缩」徽标）。

## 7. 线程与背压

- worker 线程 sink → 无锁 MPSC 队列 → 主线程 queued signal；**40ms 合帧**在 ThinkingLink 侧（text_delta 累积、每 tick 每行单次模型更新——UI 篇 profiler 根因修正的后端 halves）。
- 背压：队列上限（如 4096 事件）溢出丢 delta 保状态事件（upsert/end 类不可丢）+ 计数告警；UI 断档走快照 resync（UI 篇 projection store 语义）。
- Session 销毁竞态：sink 生命周期绑定 SessionHandle；teardown 期 sink 失效后入队丢弃（harness.h tearing_down 语义对齐）。

## 8. 边界与许可证守卫

- `check-thinking-boundary.sh` 扩展：新增公开头符号白名单（EventSink/SessionHandle/PostCommand）；Steer 侧 include 审计不变。
- SPDX：thinking 全链 MIT（quickjs-ng/libuv/simdjson/xxHash 已核）；Steer 侧新增零第三方依赖（Qt 既有）。
- 双态：交付态 .qbc 入口经 RunEntry 配置切换；HotReload 与长活会话的 drain 交互列入 P0b 测试（在途会话先 drain 再切换，harness.h:357-367 语义）。

## 9. PR 拆分与验收

| PR | 内容 | 验收 |
|---|---|---|
| P0a | EventSink + SessionHandle/PostCommand 公开 API + control dispatcher（user_message/steer/follow_up/abort）+ thinking ctest 新增 | ctest 51+ 绿；边界守卫绿；sink 线程安全测试 |
| P0b | SteerExecutionWorld + ThinkingLink + sheet kind 登记 + 生命周期/终止 + Spawn 清单 | 围栏/并发/abort ctest；headless 驱动一轮真实对话（selftest）；`make lint`；bundle-mac 完整构建 |
| P0c | JSONL 回放/恢复 + 合帧/背压 + resync + HotReload drain 测试 | 恢复快照与实时转录逐行一致；断档 resync 用例 |
| P3a | 审批 control 通道（G6） | 审批卡端到端（UI 篇 P3） |

每 PR 独立 worktree、squash 进 main、CI 绿才合并（AGENTS.md 约定）。

## 10. 风险与残差

- 长活 Session 的 QuickJS ctx 内存增长（模块缓存只增不减 → Recycle 语义已备）；监控 obs::Metrics 接入 SheetHandle 诊断。
- sink 同步回调若宿主实现阻塞会拖 worker——契约禁止 + 测试覆盖。
- 审批通道缺位期间「自动放行」必须 UI 明示，避免安全错觉。
- steering 安全边界语义（工具批落盘后 drain）不可被宿主注入时序破坏——dispatcher 只入队不直插。

## 11. 对 UI 篇的契约输出

### 冻结契约：ThinkingPort QML API 表面（UI 与 P0b-2 共同遵守，总装时 mock→real 互换）

单例 `ThinkingPort`（UI 期 mock 实现；总装后委派 C++ ThinkingLink，API 不变）：
- 信号：`event(type: string, payload: var)`（Pi 事件词汇 JSON，§0 表）；`snapshotReady(sessionId: string, entries: var)`（JSONL 回放快照，blockId 确定性重建）；`stateChanged(busy: bool, unread: bool, failed: bool)`；`commandsReady(list: var)`（suggest `/` 源：{name, detail, args?}）；`filesReady(query: string, list: var)`（suggest `@` 源：{path, kind}）。
- 方法：`open(sessionId, workspaceRoot)`（null=新会话）；`sendUser(text, quotes)`（quotes schema 见 UI 篇 §10）；`steer(text)`；`followUp(text)`；`abort(reason)`；`approve(id, decision)`（P3a 前 no-op + 自动放行徽标）；`requestCommands()`；`requestFiles(query)`；`close()`。
- 语义：event 经 40ms 合帧（接线篇 §7）；断档 UI 走 `open` 重取 snapshot resync；mock 实现须覆盖 lab 四场景（tour/stream/stress/long）事件时间线。
- **修订（会话串台修复）**：单例信号无会话归属、命令投给「最后 open 的会话」，与 SheetHost 多 sheet 常驻（跨容器 / 分屏）冲突——别的会话的事件会广播进本 sheet 的转录、在非活跃 sheet 输入会落到别的会话。接线面改为**每会话端点** `ThinkingSession`（C++ 契约类，`src/backend/ThinkingSession.h`）：sheet 经 `ThinkingPort.attach(sessionId, workspaceRoot)` 取得端点并注入子件（Composer / TranscriptView / RowActions / ToolCard / SuggestTriggers），端点的信号恒属本会话、方法恒投递本会话（`close` / `forceClose` 只回收本会话）。上文五信号 + 方法面逐字保留在端点上；单例 `ThinkingPort` 退化为端点工厂（mock 返回自身）+ 遗留面（绑定最近一次 attach 的会话，仅供自检 / 契约测试 / 台架观测）。

事件词汇表（§0）、合帧/背压/resync 语义（§7）、审批通道时序（§3.3）、回放快照单出口（§6）、subagent/todo 后端概念存在性（§0）——UI 篇据此设计行模型、queue 面板、审批卡与下钻卡；**UI 篇反向要求**：稳定块 ID（锚定）、permission 卡 payload schema、quote payload 随 `user_message` 注入格式，见 [thinking sheet UI 方案.md](thinking%20sheet%20UI%20方案.md) §3/§4/§10。
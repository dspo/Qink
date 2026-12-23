# Harness Runtime Engine 架构与技术方案

> 状态：**M1–M23 全部交付并验收；M24（todo 工具）已于 Round 27 移除**（C++20/23 harness + QuickJS TS 业务；ctest **69/69**（monorepo 根构建 thinking 块），ASan/UBSan/TSan 绿）；架构见下文，里程碑见 §19，**前缀缓存硬不变量见 §20**（全程未破坏，cache_stability/warming/prompt/subagent 回归守门）。M16 四项（cache warming / 子代理委派 / 多模态 / durable 任务图）全部交付；多模态像素 resize 延后（host-provided，无新原生依赖）。
> 日期：2026-12-02
> 本文已收敛全部讨论，为**唯一设计文档**（演进归纳见附录 B，参考项目见附录 A）。
>
> 本文是 harness runtime engine 的完整架构与技术方案。文中标注 **修正①–⑧** 的条目为对专家初稿的修正；
> 涉及 QuickJS C API 的细节已对照 quickjs-ng master 头文件核对，版本相关差异在文中显式标注。
>
> **Round 2 修订（2026-12-01）**：纳入专家四点防坑补充（§3.4 / §3.5 / §4 / §5.3 / §7.4）与三项开放项建议决策（§14）；
> 并修正 `JSInterruptHandler` 签名（quickjs-ng 为 `JSContext*`，见 §5.2）。
>
> **Round 3 决策（2026-12-01，已确认）**：支持不可信第三方插件 → 混合两层隔离；核心单进程多 Worker + 插件沙箱子进程池；
> LLM 三大 wire 适配器下沉 JS 业务层。详见 §15（取代 §14.2 建议），并更新 §6.2 / §12 / §13。
>
> **Round 4（2026-12-01）**：调研 pi 与 Steer.app（§16 / 附录 C），收敛文档，实现 MVP（§17）；
> 据 v0.18.0 实测修正两处 API 细节：eval 沙箱机制（§5.3）与 Promise 引用所有权（§3.2）。
>
> **Round 5（2026-12-01）**：vibe-coding-sdk.md 细化 LLM 分层——标准 3 wire 解析下沉 C++ SDK、厂商方言留 JS（§15.7 ADR）；
> 纠正协议认知（Pi 原生 RPC，**非 ACP**，§16）；重述会话持久化边界（§15.9）。
>
> **Round 6（2026-12-01）**：会话持久化决策为 A 落盘、面向 pi 会话格式（§15.9）；定义 MVP 完整能力规格（§18）。
>
> **Round 7（2026-12-01）**：交付 MVP——C++20（Steer 升级同步）、MVP wire 仅 Anthropic Messages；
> 实现 LLM SDK（SSE 解析 + curl 传输 + 异步迭代器）、pi 格式持久化 + resume、会话 CLI、真实 agent 业务；三套测试全过（§17）。
>
> **Round 8（2026-12-01）**：CLI flags 配置 + 真实端点联调修正（stream:true / 空 delta marshaling / 孤儿消息合并），真实工具循环跑通（§17.7）。
>
> **Round 9（2026-12-01）**：研读参考项目，确立引擎/业务迭代提炼边界 + Pi 不变量 + 工具原语预置；规划迭代里程碑 M1–M8（§19，参考要点附录 D）。
>
> **Round 10（2026-12-01）**：澄清 v3 = Pi session schema 版本（非 JSONL 版本）；M1 持久化重构获认可；工具原语提前（M2/M3 互换，执行序 M1→M2 工具→M3 hook）。
>
> **Round 11（2026-12-01）**：权限仅 Full/Sandbox 两态（M2 Full Access 无审批，Sandbox 延后 M8）；工具实现定为 C++ 移植自有仓库设计（不静态链接 Rust）。
>
> **Round 12（2026-12-01）**：制定 AGENTS.md + 委托协作机制（worktree/squash/验收）；**M1 交付**（M1-a engine:jsonl + M1-b pi 持久化迁 JS），harness 升 C++23。
>
> **Round 13（2026-12-01）**：M2-a1/a2 交付（engine:fs 文件操作 + 工具框架 + FS tools）；**放弃字节码，业务用 TS 编译为可执行 JS（形态一，§8.2）**，TS 管线委托中。
>
> **Round 14（2026-12-01）**：改为**双态**——开发态 .js（源码加载，可调试）/ 交付态字节码 .qbc（冷启动快，M6 补加载器 + 版本校验，仅可信第一方）。§8.2 / §7.3 / M6 更新。
>
> **Round 15（2026-12-01）**：**M2 完整交付**（engine:fs 文件操作 + 工具框架 + FS tools + hashline Edit CORE + Bash/engine:process）；TS 管线落地（业务 TS authored）；DAG 调度/per-file 锁/tool hook 并入 M3。
>
> **Round 16（2026-12-01）**：**M3 完整交付**（HookBus 五分发模式 + 工具拦截 + agent 生命周期 hook + DAG 批调度 + per-file 锁）；request-error/system-prompt/llm-stream hook 延后；启动 M4（Codemode/ToolsPipe）。
>
> **Round 17（2026-12-01）**：**M4 完整交付**（Codemode 隔离沙箱 + 跨运行时工具桥 + sibling adapter + TS codemode 工具）；启动 M5（engine:net/crypto/json + OpenAI 两 wire）。
>
> **Round 18（2026-12-01）**：**M5 完整交付**（engine:net/crypto/json + OpenAI Chat/Responses 两 wire，三 wire 统一 StreamEvent）；启动 M6（字节码交付 / 多 Worker / 热更新）。
>
> **Round 19（2026-12-01）**：**M6 完整交付**（字节码交付 + 多 Worker 池 + 双缓冲热更新 + Worker 回收）；启动 M7（第三方插件隔离：子进程 + 能力 RPC + OS 沙箱）。
>
> **Round 20（2026-12-01）**：**M7-a 交付**（插件子进程 + 能力 RPC + manifest 权限 + 崩溃遏制；接手停滞 subagent 并修复 4 处 bug）；续 M7-b（OS 沙箱）/ M7-c（插件 SDK）。
>
> **Round 21（2026-12-01）**：**M7 完整交付**（子进程隔离 + RPC + manifest + OS 沙箱 + engine:plugin + TS SDK + agent 集成）；启动 M8（可观测 + 加固 + Sandbox 访问，最终里程碑）。
>
> **Round 22（2026-12-01）**：**M8 完整交付**（OTel 可观测 + Sandbox 访问模式 + 编译加固 + sanitizer）。**M1–M8 全部完成**。
>
> **Round 23（2026-12-01）**：梳理本仓与 Pi 的 **harness 核心差距**（机制底座局部领先；差距集中在 loop 韧性/上下文管理/会话保真/生态接入）；
> 拆解 **M9–M16**（§19.2/§19.5）；确立**前缀缓存高效+稳定为全程硬不变量**（§20，M9 地基先行）；
> 确立 **Clean-Room 隔离墙**（AGENTS.md：主 agent 见过 Pi 源码→只产抽象规格、不实现；subagent 未见源码→原创实现；自有 port 例外不变）。

---

## 0. 设计目标与约束

| 维度 | 目标 |
|---|---|
| 交付速度 | Agent 业务用 TS/JS 编写，周级迭代；C++ 底座月级稳定 |
| 隔离性 | 单租户/单会话脚本崩溃、死循环、内存泄漏不拖垮宿主 |
| 并发模型 | 无锁 Share-Nothing，Session 亲和路由 |
| 可插拔 | 能力（网络/进程/存储/LLM）以插件注册，业务按需 import |
| 热更新 | 业务字节码双缓冲切换，长会话优雅 drain |
| 可观测 | TraceID 贯穿 C++ ↔ JS ↔ 外部工具调用 |
| 冷启动 | 新会话 < 5ms（字节码预编译 + Context 预构建），**非**百微秒级 |

**修正①（冷启动 SLA）**：原讨论"冷启动百微秒级"仅指纯字节码反序列化。Agent 会话需要初始化
Context、注入能力模块、建立 LLM 连接、加载系统 Prompt，实际端到端在 **1–10ms** 量级。本方案以此为准做 SLA 设计。

---

## 1. 架构全景（修正版四层）

原讨论是三层，本方案增加一层 **Session Manager**，因为 Agent 是有状态长生命周期实体，不能简单等同于"请求-响应"。

```
┌─────────────────────────────────────────────────────────────────┐
│  L4  Business Layer (TS/JS, ES Modules)                         │
│  Agent 编排 / 工具路由 / 记忆管理 / 多轮状态机                      │
│  import { net, llm, state, runtime } from "engine:*"            │
├─────────────────────────────────────────────────────────────────┤
│  L3  Session & Sandbox Layer (C++)                              │
│  SessionManager: 生命周期 / 亲和路由 / 上下文预构建 / 双缓冲热更新   │
│  Sandbox: MemoryLimit / InterruptHandler / 能力白名单 / 异常边界    │
├─────────────────────────────────────────────────────────────────┤
│  L2  Bridge Layer (C++)                                         │
│  Promise 桥接 / Marshal / Zero-Copy Buffer / Opaque Handle GC     │
│  engine:* 原生模块注册 / engine.d.ts 类型契约生成                   │
├─────────────────────────────────────────────────────────────────┤
│  L1  Core Engine (C++)                                          │
│  Reactor Event Loop (per-worker) + Background I/O Pool            │
│  Capability Plugins: net / process / kv / timer / llm-stream      │
│  Observability: Trace / Metrics / Structured Log                │
└─────────────────────────────────────────────────────────────────┘
```

**为什么加 Session Manager？**
Agent 会话 ≠ HTTP 请求。一个会话可能持续数分钟、跨数十轮工具调用、持有流式连接和中间状态。如果按"请求"粒度做
Context 管理和热更新 drain，会导致：

- 会话中途被切换版本，状态不一致；
- PendingPromise 计数无法准确反映"会话是否还在活跃"；
- 一致性哈希按 SessionID 路由后，Context 复用策略失效。

Session Manager 以 **SessionID 为一等公民**，管理 `Session → Worker → JSContext` 的绑定关系，热更新以 Session 为 drain 单位。

---

## 2. 线程与并发模型

### 2.1 Share-Nothing Reactor（保留原设计，补充细节）

```
                    ┌──────────────────────────┐
                    │   Acceptor / Router      │
                    │  (SessionID → WorkerID)  │
                    └────────────┬─────────────┘
                                 │ consistent hash
              ┌──────────────────┼──────────────────┐
              ▼                  ▼                  ▼
     ┌────────────────┐ ┌────────────────┐ ┌────────────────┐
     │  Worker 0      │ │  Worker 1      │ │  Worker N-1    │
     │  EventLoop     │ │  EventLoop     │ │  EventLoop     │
     │  JSRuntime     │ │  JSRuntime     │ │  JSRuntime     │
     │  SessionTable  │ │  SessionTable  │ │  SessionTable  │
     └───────┬────────┘ └───────┬────────┘ └───────┬────────┘
             │                  │                  │
             └──────────────────┼──────────────────┘
                                ▼
                   ┌────────────────────────┐
                   │  Background I/O Pool   │
                   │  (HTTP/LLM/Process/KV) │
                   │  per-worker MPSC queue │
                   └────────────────────────┘
```

**关键约束：**

- 每个 Worker 独占 1 个 `JSRuntime` + 1 个 Event Loop（libuv `uv_loop_t`）。
- **同一 Session 的所有 JS 执行、Promise resolve、定时器回调都在同一 Worker 线程**，无需任何锁。
- Background Pool 只做 I/O 和重计算，**绝不触碰 JSValue / JSContext**。
- 完成通知通过 **per-worker MPSC 无锁队列** + `uv_async_send` 唤醒，避免全局队列竞争。

**Worker 定义（Round 3 澄清）**：Worker = 引擎进程内的一个 **OS 线程**（不是进程，也不是 Web Worker），
独占 1 个 event loop + 1 个 JSRuntime + 1 张 SessionTable。4–8 Worker 共享进程地址空间但 JS 层面 share-nothing。
线程共享地址空间只适合可信代码——不可信第三方插件须进程隔离，见 §15。

**修正②（队列拓扑）**：原讨论"线程安全队列通知原 Event Loop"未指定队列拓扑。全局 MPMC 队列在高并发下会成为瓶颈。
改为 **per-worker MPSC**：每个 Worker 只消费自己的队列，唤醒用 `uv_async_t`，O(1) 无竞争。

### 2.2 Worker 数量策略

- 默认 `N = min(物理核数, 8)`。Agent 场景 I/O 密集，CPU 不是瓶颈。
- 支持运行时动态扩缩：新增 Worker 需重建哈希环，已有 Session 不迁移，新 Session 路由到新 Worker。
- 单 Worker 内并发 Session 数上限可配（如 256），超限拒绝或排队。

---

## 3. 异步桥接：Promise 生命周期（核心心脏）

这是整个系统最容易出 bug 的地方，给出完整状态机和代码骨架。

### 3.1 PendingPromise 状态机

```
  JS call engine.net.fetch(req)
         │
         ▼
  ┌─────────────┐   JS_NewPromiseCapability
  │  CREATED    │──────────────────────────► return promise to JS
  └──────┬──────┘
         │ 接管 resolving_funcs（owned 引用，勿 Dup）
         │ submit AsyncTask to I/O Pool
         ▼
  ┌─────────────┐
  │  PENDING    │◄─── JS thread continues other coroutines
  └──────┬──────┘
         │ I/O complete → MPSC queue → uv_async wake
         ▼
  ┌─────────────┐   JS_Call(resolve/reject)
  │  RESOLVING  │──────────────────────────► JS_ExecutePendingJob loop
  └──────┬──────┘
         │ JS_FreeValue(resolve), JS_FreeValue(reject)
         ▼
  ┌─────────────┐
  │  COMPLETED  │   PendingPromise count-- (for drain)
  └─────────────┘

  异常路径：
  PENDING ──(Context teardown / timeout / cancel)──► CANCELLED
           JS_FreeValue(resolve/reject), reject with AbortError
           count--
```

### 3.2 C++ 桥接骨架

```cpp
// bridge/promise_bridge.h
struct PendingPromise {
    JSContext* ctx;
    JSValue resolve;
    JSValue reject;
    std::atomic<bool> cancelled{false};
    uint64_t trace_id;
    std::chrono::steady_clock::time_point created_at;
};

// 在 JS 绑定函数中调用
JSValue BridgeAsync(JSContext* ctx, JSValueConst this_val,
                    int argc, JSValueConst* argv,
                    std::function<void(PendingPromise*)> submit) {
    JSValue resolving_funcs[2];
    JSValue promise = JS_NewPromiseCapability(ctx, resolving_funcs);
    if (JS_IsException(promise)) return promise;

    auto* pp = new PendingPromise{
        .ctx = ctx,
        .resolve = resolving_funcs[0],  // 接管 owned 引用（Dup 会泄漏原引用）
        .reject  = resolving_funcs[1],
        .trace_id = CurrentTraceId(ctx),
        .created_at = std::chrono::steady_clock::now()
    };

    // 注册到 Session 的 pending 计数（用于 drain）
    SessionManager::CurrentSession(ctx)->IncPending();

    submit(pp);  // 投递到 I/O Pool，立即返回
    return promise;
}

// I/O 完成后，在 Worker 线程的 Event Loop 回调中执行
void ResolveOnWorker(PendingPromise* pp, JSValue result) {
    if (pp->cancelled.load()) {
        JS_FreeValue(pp->ctx, result);
        delete pp;
        return;
    }
    JSValue ret = JS_Call(pp->ctx, pp->resolve, JS_UNDEFINED, 1, &result);
    JS_FreeValue(pp->ctx, ret);
    JS_FreeValue(pp->ctx, result);
    JS_FreeValue(pp->ctx, pp->resolve);
    JS_FreeValue(pp->ctx, pp->reject);

    // 关键：排空微任务，确保 .then()/await 链在当前 tick 推进
    JSContext* ctx1;
    while (JS_ExecutePendingJob(JS_GetRuntime(pp->ctx), &ctx1) > 0) {}

    SessionManager::CurrentSession(pp->ctx)->DecPending();
    delete pp;
}
```

**引用所有权（v0.18.0 实测修正）**：`JS_NewPromiseCapability` 的 `resolving_funcs` 是 **owned 引用**，
直接接管即可；若 `JS_DupValue` 而不释放原引用会泄漏（MVP 曾因此触发 `JS_FreeRuntime` 的 `gc_obj_list` 断言）。

**修正③（cancel 路径）**：原讨论未提及 cancel。Agent 场景中用户中断、超时、热更新 drain 都需要取消在途 Promise。必须：

1. `PendingPromise` 带 `cancelled` 原子标志；
2. I/O 层支持 cancel（如 curl multi remove handle、关闭 socket）；
3. Context teardown 时遍历所有 pending，标记 cancel + reject(AbortError) + 释放引用；
4. **I/O 回调到达时检查 cancelled，避免 use-after-free**。

### 3.3 微任务排空的陷阱

`JS_ExecutePendingJob` 循环必须在 **每次 JS_Call 之后** 立即执行，不能攒到 Event Loop 下一轮。否则：

- `await` 链断裂，业务逻辑时序错乱；
- 多个 Promise 同时 resolve 时，微任务交错顺序不确定。

但也要防止 **微任务饥饿**：如果业务代码写了 `Promise.resolve().then(() => Promise.resolve().then(...))` 无限递归，会饿死 Event Loop。对策：

- 单次排空设上限（如 10000 个 job），超限触发 InterruptHandler 熔断；
- 或分帧排空：每轮 Event Loop 最多排空 N 个 job，剩余留到下一轮（牺牲少量延迟换取公平性）。

### 3.4 未捕获 Promise 拒绝追踪（P0 标配）

Agent 业务常并发调多个工具，其中一个 Promise 静默失败若无全局捕获，线上排查极痛苦。
**P0 阶段即在 JSRuntime 上挂载** `JS_SetHostPromiseRejectionTracker`（签名已核对）：

```cpp
// typedef void JSHostPromiseRejectionTracker(JSContext* ctx, JSValueConst promise,
//     JSValueConst reason, bool is_handled, void* opaque);
static void OnPromiseRejection(JSContext* ctx, JSValueConst promise,
                               JSValueConst reason, bool is_handled, void*) {
    if (is_handled) return;  // 拒绝已被处理，不重复计数
    auto* sess = SessionManager::CurrentSession(ctx);
    TraceLog(sess->trace_id, "unhandled_rejection", reason);
    Metrics::Inc("js.unhandled_rejection");
    // 可选：标记会话 degraded / 上报告警，但不主动销毁会话
}
```

注意 `is_handled` 语义：同一拒绝可能先以 `false` 上报、后被 `.catch` 处理再以 `true` 上报，
计数只统计 `false`，避免重复告警。

### 3.5 Context 销毁时序与再入安全（防坑规范）

**严禁在 `JS_Call` / `JS_ExecutePendingJob` 调用栈深处直接 `JS_FreeContext`。**
若业务在 await 唤醒后的同步逻辑里调用 `engine.runtime.exit()` 或触发致命错误，立即销毁 Context
会造成 use-after-free / 引擎状态损坏。规范：

1. 维护 per-worker `js_exec_depth` 计数器：进入 JS 执行 +1，退出 -1。
2. 销毁请求只标记 `pending_destroy` 并把 `JSContext*` 入 per-worker teardown 队列，**立即从路由摘除**（不再派发新工作）。
3. teardown 队列仅在 `js_exec_depth == 0` 时排空，真正执行 `JS_FreeContext`。
4. 触发机制：入队时 `uv_async_send` 唤醒 loop，在 async 回调的安全点排空。
   **不要只依赖 `uv_check_t`**——check handle 本身不保证把 poll 超时压到 0，loop 可能阻塞在 poll 而延迟销毁；
   `uv_idle_t` 虽能强制非阻塞但会 busy-spin。专用 async 唤醒最稳妥。
5. 同一规则适用于 `JS_FreeRuntime`（须在所有 Context 销毁后）以及**可能触发 finalizer 跑 JS 的 `JS_FreeValue`**。

```cpp
void RequestDestroy(Session* s) {
    s->state = DRAINING;
    router.Remove(s->session_id);      // 立即摘除路由
    teardown_queue.Push(s->ctx);       // 延迟销毁
    uv_async_send(&teardown_wakeup);   // 保证及时唤醒，不阻塞在 poll
}
// async 回调中：
void DrainTeardown() {
    if (js_exec_depth != 0) return;    // 仍有 JS 在栈上，下一轮再试
    while (auto* ctx = teardown_queue.Pop()) JS_FreeContext(ctx);
}
```

---

## 4. 跨语言数据交换

保留原讨论的三级规范，补充 **Agent 场景特化**：

| 数据类型 | 传递方式 | Agent 场景示例 |
|---|---|---|
| 标量/短字符串 | JSValue 直接映射 | tool_name, status, token_count |
| 大文本（Prompt/Response） | Zero-Copy ArrayBuffer + 所有权转移回调 | LLM 完整响应、长系统 Prompt |
| 二进制流 | Opaque Handle (Stream class) + finalizer | SSE token 流、文件上传 |
| 结构化 JSON | **新增：SharedBuffer + 懒解析** | 工具调用参数、多轮消息历史 |

**新增设计：懒解析 JSON（解析一次 + 批量提取）**
Agent 场景中大量 JSON（消息历史、工具 schema）在 JS 侧只需读取部分字段。全量 `JSON.parse` 浪费 CPU 和内存。
但要注意 **FFI 摊销成本**：每次 `engine.json.get()` 跨边界调用 + 构造返回 JSString 都有桥接开销，
高频逐字段 `get()` 反而可能慢于一次性 `JSON.parse`。方案：

- **解析策略**：默认用 simdjson **DOM**（一次性 SIMD 解析成 tape，~GB/s，支持随机访问），以 Opaque Handle 暴露；
  on-demand 是**前向只读游标**，适合"只需文档前缀/少量已知字段"的流式场景，不适合任意多路径随机访问。
- **批量提取 API**：`engine.json.extract(handle, ["$.status", "$.next_cursor", "$.items[0].id"])`
  一次跨边界拿回所有字段，摊销 FFI 成本；高频复用路径可预编译。
- **逃生舱**：`engine.json.materialize(handle)` 一次性物化为完整 JS 对象（dense 遍历时用）。
- **边界**：大 JSON 取 2–3 个字段 → 懒解析完胜；需遍历几十个字段 → materialize 一次再 JS 侧读。
  小 JSON（< 64KB）直接 `JSON.parse` 更快。

**修正④（Zero-Copy 内存所有权 + 版本差异）**：原讨论只提到 `JS_NewArrayBuffer` 配 `JSFreeArrayBufferDataFunc`。
两点必须澄清：

1. **所有权不变量**：传入的内存必须在堆上分配，且其释放完全托付给 GC 回调；不能传 stack 内存或 `shared_ptr` 管理的内存。
2. **API 版本差异（已核对 quickjs-ng master）**：原版 QuickJS / 早期 quickjs-ng 的签名为
   `JS_NewArrayBuffer(ctx, buf, len, JSFreeArrayBufferDataFunc*, opaque, is_shared)`；
   **当前 quickjs-ng master 已改为 realloc 语义**：

   ```c
   JSValue JS_NewArrayBuffer(JSContext *ctx, uint8_t *buf, size_t len,
                             size_t max_len,
                             JSReallocArrayBufferDataFunc *realloc_func,
                             void *opaque, bool is_shared);
   ```

   因此具体包装代码必须以 **pinned 版本的头文件为准**。这也是"引擎版本与字节码版本强绑定"的一个具体例证。
   下面给出早期 free-func 形式作为模式示意（机制不变，回调签名随版本适配）：

   ```cpp
   // 模式示意（free-func 形式，早期 quickjs-ng / 原版 QuickJS）：
   auto* buf = new std::vector<uint8_t>(std::move(data));
   JSValue ab = JS_NewArrayBuffer(ctx, buf->data(), buf->size(),
       [](JSRuntime*, void* opaque, void* ptr) {
           delete static_cast<std::vector<uint8_t>*>(opaque);
       }, buf, /*is_shared=*/false);
   // 当前 master 需改用 realloc_func + max_len，释放语义以头文件为准。
   ```

---

## 5. 沙箱与多租户隔离

### 5.1 防线层次

```
┌─ L1: JSRuntime 级 ─────────────────────────────────┐
│  JS_SetMemoryLimit(rt, 256MB)                      │
│  JS_SetMaxStackSize(rt, 1MB)                       │
│  JS_SetInterruptHandler(rt, InterruptHook, ...)    │
├─ L2: JSContext 级 ─────────────────────────────────┤
│  JS_NewContextRaw + 选择性 intrinsic（白名单构建）    │
│  独立 globalThis，原型链隔离                         │
│  能力白名单注入（非全量注册）                         │
│  Per-context 内存统计（MemoryLimit 是 rt 级，        │
│    context 级需自行跟踪 malloc hook）                │
├─ L3: 能力级 ───────────────────────────────────────┤
│  engine:net → 域名白名单 / 速率限制                  │
│  engine:process → 命令白名单 / 资源 ulimit           │
│  engine:state → namespace 隔离 / TTL                │
└────────────────────────────────────────────────────┘
```

### 5.2 InterruptHandler 实现

```cpp
static int InterruptHook(JSContext* ctx, void* opaque) {  // quickjs-ng: 参数为 JSContext*
    auto* guard = static_cast<ExecutionGuard*>(opaque);
    // 周期性采样检查（QuickJS 在解释器回边/调用处触发）
    if (++guard->tick % 1024 != 0) return 0;

    auto elapsed = std::chrono::steady_clock::now() - guard->start;
    if (elapsed > guard->sla) {  // 如 200ms
        return 1;  // 触发 InternalError: interrupted
    }
    if (guard->memory_used > guard->memory_limit) {
        return 1;
    }
    return 0;
}
```

**修正⑤（中断时机语义）**：原讨论"每次进入 JS 执行周期前记录时间戳"不够精确。InterruptHandler 是在
**字节码执行过程中** 被周期性调用的（解释器循环回边与函数调用处），不是在"进入时"。正确做法是在 `JS_Call` / `JS_Eval`
前设置 guard 的 start 时间，handler 内部按步数采样检查。另外中断检查作用于解释器循环，**单个长耗时 native 调用
（如大 JSON parse）不会被中断**，需要在 native 绑定层自行分片。另注意 quickjs-ng 的 `JSInterruptHandler`
签名为 `int (JSContext* ctx, void* opaque)`（原版 QuickJS 为 `JSRuntime*`），绑定代码以 pinned 版本为准。

### 5.3 白名单式 Context 构建（已核对 quickjs-ng API）

**澄清（v0.18.0 实测修正）**：quickjs-ng **没有** `JS_SetEvalDisabled` 开关。且须区分两件事：

- `JS_AddIntrinsicEval` 设置 `ctx->eval_internal`，是**引擎自身 `JS_Eval` 的前提**——不装它，连模块求值都会报
  `TypeError: eval is not supported`。所以**必须安装**它。
- **全局 `eval` 函数**由 `JS_AddIntrinsicBaseObjects` 安装。要阻断业务直接 eval，应在装好 intrinsic 后
  **中和全局 eval 属性**（置 undefined 或删除），而非省略 `JS_AddIntrinsicEval`。

```cpp
// Agent 业务标准 intrinsic 基线（固定 profile，避免逐个挑选漏装）
static void InstallAgentIntrinsics(JSContext* ctx) {
    JS_AddIntrinsicBaseObjects(ctx);   // 必须最先（会安装全局 eval，稍后中和）
    JS_AddIntrinsicDate(ctx);
    JS_AddIntrinsicRegExp(ctx);        // 正则字面量 /abc/ 必需
    JS_AddIntrinsicJSON(ctx);
    JS_AddIntrinsicMapSet(ctx);        // Map/Set 及其 for..of 迭代必需
    JS_AddIntrinsicTypedArrays(ctx);   // ArrayBuffer/Uint8Array 视图必需
    JS_AddIntrinsicPromise(ctx);       // async/await、AsyncIterator 必需
    JS_AddIntrinsicBigInt(ctx);        // 视业务需要
    JS_AddIntrinsicEval(ctx);          // 引擎 JS_Eval 必需（设置 eval_internal）
}

JSContext* BuildSandboxedContext(JSRuntime* rt, const CapabilityPolicy& policy) {
    JSContext* ctx = JS_NewContextRaw(rt);   // 空全局，无内置对象
    InstallAgentIntrinsics(ctx);
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "eval", JS_UNDEFINED);  // 中和全局 eval，保留引擎内部 eval
    JS_FreeValue(ctx, global);
    for (auto& cap : registry.All())
        if (policy.Allows(cap->GetModuleName()))
            cap->OnContextInit(ctx);
    return ctx;
}
```

**intrinsic 隐性依赖陷阱（Round 2 补充）**：quickjs-ng 头文件未文档化 intrinsic 间依赖，但实践上
`BaseObjects` 必须最先安装；`Promise` **不会**自动带入 `RegExp`/`MapSet`——业务用到正则字面量、
`for..of` 遍历 Map/Set、AsyncIterator 底层原型时，漏装对应 intrinsic 会在执行到该字节码时报诡异的
`TypeError: not a function` / `InternalError`。对策：用上面**固定基线 profile** 统一安装，并在 P0 加一个
冒烟测试覆盖正则字面量、Map/Set 迭代、async generator，尽早暴露漏装。

**诚实的局限**：移除 `eval` 后，`Function` 构造器仍可动态编译代码（它属于 base objects）。QuickJS 不提供
完全密闭的不可信代码沙箱。对**不可信**业务代码，必须叠加进程级隔离（独立进程 + cgroup/seccomp）兜底；
对**可信第一方**业务代码，白名单 intrinsic + 能力策略 + 内存/指令熔断已足够。

---

## 6. 能力插件体系

### 6.1 接口定义（扩展原设计）

```cpp
class ICapabilityModule {
public:
    virtual ~ICapabilityModule() = default;
    virtual std::string_view GetModuleName() const = 0;

    // 注册 JS 绑定
    virtual bool OnContextInit(JSContext* ctx) = 0;

    // 取消该 Context 所有在途任务
    virtual void OnContextTeardown(JSContext* ctx) = 0;

    // 新增：健康检查 / 指标导出
    virtual HealthStatus GetHealth() const { return HealthStatus::OK; }
    virtual void CollectMetrics(MetricsSink& sink) const {}

    // 新增：声明依赖的其他能力（用于拓扑排序初始化）
    virtual std::vector<std::string_view> GetDependencies() const { return {}; }
};
```

### 6.2 内置模块规划（Agent 特化）

| 模块 | 核心 API | 说明 |
|---|---|---|
| `engine:runtime` | `sleep(ms)`, `now()`, `traceId()`, `log(level, msg)` | 基础原语 |
| `engine:net` | `fetch(req)`, `sse(url, opts)` → AsyncIterator | HTTP + SSE 流式 |
| `engine:llm` | `chat(model, messages, opts)` → AsyncIterator\<StreamEvent\> | **C++ SDK（Round 5）**：三大标准 wire 解析 + 传输背压 + extraHeaders/extraBody/raw 逃生舱；厂商方言在 JS；见 §15.7 |
| `engine:process` | `spawn(cmd, args, opts)` → ProcessHandle | 受控子进程 |
| `engine:state` | `get(ns, key)`, `set(ns, key, val, ttl)`, `incr(ns, key)` | 跨会话 KV |
| `engine:crypto` | `randomBytes(n)`, `sha256(data)`, `hmac(...)` | 安全原语 |
| `engine:fs` | `read(path)`, `write(path, data)` | **受限**：仅允许沙箱目录 |

**修正⑥（缺 engine:llm）+ Round 5 分层**：原讨论没有 `engine:llm`。Agent 核心 I/O 是 LLM 流式调用，需要统一抽象。
**Round 5 细化（详见 §15.7，取代 Round 3 表述）**：标准 3 wire 解析下沉 C++ SDK（稳定 + 性能敏感），
厂商方言留 JS（快速变化），经 extraHeaders/extraBody/raw 逃生舱 + 注册表保留可插拔：

- **C++ `engine:llm` SDK**：三大标准 wire 的 SSE 状态机 → 统一 StreamEvent；后台线程跑 libcurl multi，`curl_multi_wakeup` 毫秒级 cancel，连接 30s / 空闲 300s 超时，`CURLOPT_NOSIGNAL` 适配多线程；
- **JS Provider 方言层**：厂商鉴权 Header / 请求体构造 / 前缀缓存标记 / 路由降级，热更新下发；
- **长尾新协议**：JS 用 `engine:net.sse()` 原语自实现适配器，经注册表挂载；
- 背压留 C++（raw 块/字节双上限 + events 帧粒度有界队列；写回调在满队列上阻塞条件变量 → TCP 背压），否则慢 JS 消费者撑爆内存。

### 6.3 SSE 流式背压（新增关键设计）

原讨论完全未涉及流式背压，这在 Agent 场景是 **必须解决的问题**：

```
LLM SSE stream (fast producer)
       │
       ▼
┌──────────────────┐
│  C++ 有界队列     │  ← raw（块/字节上限）+ events（帧粒度有界）
│  (per-stream)    │
└────────┬─────────┘
         │ 满时暂停读取（engine:llm：写回调阻塞条件变量 → curl 停读）
         │ 空时恢复（消费驱动拉取）
         ▼
┌──────────────────┐
│  JS AsyncIterator│  ← for await (const token of stream)
│  (slow consumer) │
└──────────────────┘
```

- engine:llm 实现：后台线程 + libcurl multi；写回调在满队列（raw ≤64 块 / 1MiB）上阻塞条件变量，消费驱动暂停读取 → TCP 背压自然传导到 LLM 服务端；
- JS 侧通过 `AsyncIterator` 协议消费，每次 `next()` 取一个事件（events 队列帧粒度有界 256）；
- 取消（`cancel()` / `for await` break / finalizer）置原子标志 + `curl_multi_wakeup` 立即唤醒 poll，清空 buffer，挂起的 `next()` reject "aborted"，此后 `next()` → done。

---

## 7. Session 管理与热更新

### 7.1 Session 生命周期

```
CREATED → ACTIVE → DRAINING → DESTROYED
              │
              └──(error/timeout)──► FAILED → DESTROYED
```

```cpp
struct Session {
    std::string session_id;
    WorkerId worker_id;          // 亲和绑定
    JSContext* ctx;              // 独占 Context（非池化复用）
    std::atomic<int> pending_count{0};
    std::atomic<SessionState> state{ACTIVE};
    std::chrono::steady_clock::time_point last_active;
    CapabilityPolicy policy;
    uint64_t bytecode_version;
};
```

**修正⑦（Context 池化不适用长会话）**：原讨论提到"JSContext 池化复用"。对于 Agent 长会话，**不建议池化复用 Context**：

- Agent 会话持有大量中间状态（消息历史、工具上下文），复用需要彻底清理，成本高且易泄漏；
- QuickJS Context 创建成本 ~50–200μs，相对于 LLM 调用延迟（100ms+）可忽略；
- 池化适用于 **短生命周期无状态请求**（如网关路由），不适用于 Agent。

正确策略：**每 Session 独占 Context，Session 结束即销毁**。Context 预构建仅用于热更新时的"新版本模板预热"。

### 7.2 双缓冲热更新（Session 粒度）

```
时间线：
t0: 当前版本 V1 运行中，Session A/B/C 活跃
t1: 检测到 V2 字节码包
t2: 后台线程预编译 V2 → 构建 Context 模板 → 验证模块初始化
t3: 原子切换 entry_route → V2
t4: 新 Session D/E 进入 V2
t5: Session A/B/C 标记 DRAINING
    - 不再接受新轮次输入
    - 等待 pending_count == 0 或超时（如 30s）
    - 超时则强制 cancel 所有 pending + 销毁
t6: 旧 Context 全部销毁，V1 字节码卸载
```

**关键：长会话不能无限等待。** Agent 会话可能持续数分钟，必须设 drain 超时。超时后：

1. 向 JS 侧发送 `engine:runtime.onDrainTimeout()` 回调，给业务最后清理机会；
2. 强制 cancel 所有 PendingPromise；
3. 销毁 Context；
4. 通知上层"会话被迁移中断"，由客户端决定是否用新版本重建会话。

### 7.3 字节码版本管理

> **Round 14：字节码用于交付态**（开发态 .js / 交付态 .qbc 双态，§8.2）。本节为交付态字节码加载/版本管理设计，M6 实现。

```cpp
struct BytecodeBundle {
    uint64_t version;
    std::vector<uint8_t> data;       // JS_WriteObject 输出
    std::string checksum;            // SHA-256
    std::vector<std::string> modules; // 包含的模块列表
    CapabilityPolicy default_policy;
};
```

- 字节码与引擎版本 **强绑定**（QuickJS 字节码格式不跨版本兼容）；
- 加载时校验 checksum + 引擎版本匹配；
- 支持多版本共存（V1 drain 期间 V2 已服务）；
- **安全边界**：`JS_ReadObject` 反序列化字节码不做安全校验，加载不可信字节码等同于执行任意代码。
  字节码仅用于**可信第一方**业务；第三方插件应以源码加载并走沙箱。

### 7.4 版本隔离与模块注册表约束（Round 2 补充）

热更新 drain 期间，同一 Worker 上 V1 老会话与 V2 新会话并存，**必须按版本隔离模块与字节码**，否则切换瞬间状态串扰。

**机制**（在保持"每 Worker 一个 JSRuntime"的 Share-Nothing 前提下）：

- 每个 Session 持有自己的 `BytecodeBundle*`（引用计数），不挂在全局。
- QuickJS 的模块缓存（`JSModuleDef`）挂在 **JSRuntime 全局**、按规范化模块名 keyed。
  因此 loader 必须**按版本命名空间隔离**：`JSModuleNormalizeFunc` 把模块名加上版本前缀
  （如 `v42:agent`），`JSModuleLoaderFunc` 从**调用方 Context 的 Session → bundle 版本**取对应字节码。
  这样 V1/V2 同名模块在共享 runtime 上互不碰撞。

**关键约束（已核对 master）**：QuickJS **没有公开的按模块卸载 API**（无 `JS_FreeModuleDef`），
模块注册表对 runtime 是**只增不减**的。版本前缀隔离虽避免碰撞，但长期热更新会让模块在 runtime 上累积 → 内存增长。对策：

- **Worker 回收策略**：累计 N 个版本或内存超阈值后，对该 Worker 做优雅回收——drain 其上所有 Session
  （走 §7.2 超时语义）→ `JS_FreeRuntime` → 重建 runtime 与 loop。这是清理模块累积的根本手段。
- 若需严格即时卸载，可改为**每版本独立 JSRuntime**（更重，牺牲部分共享收益），按业务取舍。
- Worker 回收须与 Session 亲和协调：先 drain 再回收，回收期间新 Session 路由到其他 Worker。

---

## 8. 业务层工程化

### 8.1 类型契约

```
engine-sdk/
├── engine.d.ts          # 所有 engine:* 模块的类型声明
├── runtime.d.ts
├── net.d.ts
├── llm.d.ts
├── state.d.ts
├── process.d.ts
└── index.d.ts           # re-export
```

- 由 C++ 侧的模块注册元数据 **自动生成**（避免手写不同步）；
- 业务项目 `tsconfig.json` 中 `"types": ["@harness/engine-sdk"]`；
- CI 中 `tsc --noEmit` 做类型检查。

### 8.2 构建管线（双态：开发态 .js / 交付态字节码）

```
business/src/*.ts
    │  esbuild（--format=esm --target=es2023 --platform=neutral，engine:* external）
    ▼
business/*.js  (ESM)
    ├─ 开发态：QuickJS 源码加载（JS_Eval），可调试 / 增量快
    └─ 交付态：qjsc → *.qbc（QuickJS 字节码），冷启动快 / 体积小
```

- **Round 14 决策（双态）**：开发态编译为 `.js`（源码加载，可调试）；交付态编译为字节码 `.qbc`（冷启动快）。取代 Round 13 的"纯形态一"。
- esbuild 保留模块结构（preserve-modules），`engine:*` 导入保持 external 交运行时模块加载器解析。
- CMake 集成构建（仿 Steer pi-app）：`cmake --build` 自动从 TS 产出 JS；开关 `-DHARNESS_DELIVERY=ON` 追加 qjsc 产字节码；编译产物 gitignore；`tsc --noEmit` 类型校验。
- 类型契约 `business/engine.d.ts`；tsconfig ES2023/strict，无 DOM/Node lib（IO 一律走 `engine:*`）。
- **交付态三硬要求**：① 引擎补字节码加载路径（`JS_ReadObject` + `JS_EvalFunction` + 模块 resolve，M6）；② 字节码与 quickjs-ng 版本 + 编译标志强绑定，CI 升级重编、加载校验版本；③ 仅可信第一方字节码（`JS_ReadObject` 不校验恶意字节码），第三方插件仍源码 + 沙箱（P4）。

### 8.3 业务侧 Agent 编排示例

```typescript
import { llm, state, runtime } from "engine:*";

export async function* agentLoop(sessionId: string, userInput: string) {
  const history = await state.get("agent", `${sessionId}:history`) ?? [];
  history.push({ role: "user", content: userInput });

  while (true) {
    const stream = llm.chat("gpt-4o", history, {
      tools: toolDefinitions,
      temperature: 0.7,
    });

    let assistantMsg = { role: "assistant", content: "", tool_calls: [] };

    for await (const chunk of stream) {
      if (chunk.type === "token") {
        assistantMsg.content += chunk.text;
        yield { type: "token", text: chunk.text };  // 流式输出给客户端
      } else if (chunk.type === "tool_call") {
        assistantMsg.tool_calls.push(chunk);
      }
    }

    history.push(assistantMsg);

    if (assistantMsg.tool_calls.length === 0) break;

    // 执行工具调用
    for (const call of assistantMsg.tool_calls) {
      const result = await executeTool(call);
      history.push({ role: "tool", tool_call_id: call.id, content: result });
    }
  }

  await state.set("agent", `${sessionId}:history`, history, { ttl: 3600 });
}
```

---

## 9. 可观测性

### 9.1 Trace 贯穿

```
Client Request
  └─ TraceID: abc123
       ├─ Span: session.create (C++)
       ├─ Span: js.agentLoop (JS)
       │    ├─ Span: llm.chat (C++ → LLM API)
       │    │    └─ Span: sse.stream (C++)
       │    ├─ Span: tool.execute (JS → C++ process)
       │    └─ Span: state.set (C++ → KV)
       └─ Span: session.destroy (C++)
```

- TraceID 在 Session 创建时生成，通过 `JS_SetContextOpaque` 关联到 Context；
- JS 侧 `runtime.traceId()` 获取，自动注入到所有 `engine:*` 调用；
- C++ 侧每个 AsyncTask 携带 TraceID，完成后上报 span；
- 兼容 OpenTelemetry 协议，可接入 Jaeger / Tempo。

### 9.2 关键指标

| 指标 | 类型 | 告警阈值 |
|---|---|---|
| `worker.pending_promises` | Gauge | > 10000 |
| `worker.event_loop_lag_ms` | Histogram | p99 > 50ms |
| `session.active_count` | Gauge | > worker_capacity |
| `session.drain_duration_ms` | Histogram | p99 > 30s |
| `llm.stream_backpressure_events` | Counter | 持续 > 0 |
| `sandbox.interrupt_triggered` | Counter | > 0 即告警 |
| `bytecode.load_duration_ms` | Histogram | p99 > 10ms |

---

## 10. 推荐目录结构

```
harness-engine/
├── CMakeLists.txt
├── third_party/
│   ├── quickjs-ng/          # git submodule, pinned version
│   ├── libuv/
│   ├── simdjson/
│   └── curl/                # 或 nghttp2 / Boost.Beast
├── src/
│   ├── core/
│   │   ├── reactor.h/cpp        # Event Loop 封装
│   │   ├── worker.h/cpp         # Worker 线程 + JSRuntime
│   │   ├── worker_pool.h/cpp    # Worker 组管理 + 路由
│   │   └── task_queue.h         # Per-worker MPSC 队列
│   ├── bridge/
│   │   ├── promise_bridge.h/cpp
│   │   ├── marshal.h/cpp        # JSValue ↔ C++ 类型转换
│   │   ├── buffer.h/cpp         # Zero-Copy ArrayBuffer
│   │   ├── opaque_handle.h/cpp  # JSClassID + finalizer
│   │   └── module_registry.h/cpp
│   ├── session/
│   │   ├── session_manager.h/cpp
│   │   ├── session.h/cpp
│   │   ├── context_factory.h/cpp
│   │   └── hot_reload.h/cpp
│   ├── sandbox/
│   │   ├── memory_guard.h/cpp
│   │   ├── interrupt_guard.h/cpp
│   │   └── capability_policy.h/cpp
│   ├── capabilities/
│   │   ├── runtime_module.h/cpp
│   │   ├── net_module.h/cpp
│   │   ├── llm_module.h/cpp     # SSE + LLM 协议适配
│   │   ├── process_module.h/cpp
│   │   ├── state_module.h/cpp
│   │   └── crypto_module.h/cpp
│   ├── observability/
│   │   ├── tracer.h/cpp
│   │   ├── metrics.h/cpp
│   │   └── logger.h/cpp
│   └── main.cpp
├── sdk/
│   ├── engine.d.ts              # 自动生成的类型声明
│   ├── package.json
│   └── tsconfig.json
├── business/                    # Agent 业务代码（独立仓库或子目录）
│   ├── src/
│   │   ├── agent.ts
│   │   ├── tools/
│   │   └── prompts/
│   ├── package.json
│   └── build.sh                 # esbuild → qjsc → bundle
├── tests/
│   ├── unit/
│   ├── integration/
│   └── stress/
└── docs/
    ├── architecture.md
    └── capability-api.md
```

---

## 11. 技术选型建议

| 组件 | 推荐 | 理由 |
|---|---|---|
| JS 引擎 | **quickjs-ng** (pinned tag) | 活跃维护、CMake 原生、较新 ECMAScript 支持、raw context + intrinsic 白名单 |
| Event Loop | **libuv** | 跨平台、成熟、txiki.js 验证过与 QuickJS 的集成 |
| HTTP 客户端 | **libcurl** (multi interface) | 异步、HTTP/2、连接池、与 libuv 集成有成熟方案 |
| JSON 解析 | **simdjson** (DOM parse-once 为主，on-demand 用于流式前缀) | 解析一次 + 批量路径提取，摊销 FFI 成本 |
| 构建 | **CMake + FetchContent** | quickjs-ng 原生 CMake，避免手写 Makefile |
| 业务构建 | **esbuild + qjsc** | esbuild 极快 bundle，qjsc 编译字节码 |
| 类型生成 | **自定义 C++ 元数据 → .d.ts** | 保证 C++ 注册与 TS 类型同步 |
| 测试 | **GoogleTest + 自定义 JS 测试 harness** | C++ 单测 + JS 集成测试 |

**修正⑧（绑定库仅参考不引入）**：原讨论提到 quickjspp / quickjscpp 作为绑定参考。建议 **仅参考其 RAII 模式，不直接引入**：

- 这些库对异步 Promise 场景支持不完善；
- 模板反射在高频调用路径上有编译膨胀和运行时开销；
- 自研轻量 Bridge 层（~2000 行）更可控，且能深度集成 Session/Trace。

---

## 12. 实施路线图

| 阶段 | 周期 | 交付物 | 验证标准 |
|---|---|---|---|
| **P0: 最小可运行** | 2–3 周 | 单 Worker + libuv + QuickJS + Promise 桥接 + `engine:runtime` + Rejection Tracker + 延迟销毁 + intrinsic 冒烟 | `await sleep(100)` 微任务排空无泄漏；四项 P0 验收全过 |
| **P1: 网络与 LLM 传输** | 2–3 周 | `engine:net`（fetch/SSE 背压）+ Background Pool + JS LLM 标准库（三大 wire 适配器） | 流式 LLM 端到端跑通，背压生效，三协议归一化 Chunk |
| **P2: 多 Worker + Session** | 2 周 | Worker Pool + 亲和路由 + SessionManager + 进程内沙箱 | 100 并发 Session 无锁运行，死循环被熔断 |
| **P3: 热更新 + 可观测** | 2 周 | 双缓冲热更新 + Worker 回收 + Trace + Metrics | 版本切换零停机，drain 超时正确清理，模块累积可回收 |
| **P4: 插件隔离宿主** | 2–3 周 | 插件子进程池 + 能力 RPC + OS 沙箱 + manifest 权限 + 插件 SDK | 恶意/崩溃插件被遏制，核心不受影响；越权调用被 reject |
| **P5: 业务 SDK + 工具链** | 1–2 周 | engine.d.ts 自动生成 + 构建管线 + 示例 Agent + 示例插件 | 业务/插件团队可独立开发、编译、部署 |
| **P6: 生产加固** | 持续 | 压测、混沌测试、沙箱逃逸审计、文档 | 7×24 稳定，故障注入恢复 < 5s |

**总计约 12–15 周**到生产可用（含第三方插件隔离）。P0 仍是地基验证点；P4 是"第三方可插拔"初衷的关键交付。

---

## 13. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| QuickJS 字节码不跨版本兼容 | 引擎升级需重新编译所有业务 | CI 中引擎版本与字节码版本联合发布；灰度升级 |
| quickjs-ng C API 随版本演进 | 绑定代码编译失败（如 ArrayBuffer 回调签名变化） | pinned tag + 升级时跑全量绑定回归 |
| libuv + curl 集成复杂 | P1 延期 | 参考 txiki.js 的 curl 集成实现，不自研 |
| 微任务饥饿 / Event Loop 阻塞 | 单 Worker 所有 Session 卡死 | 排空上限 + InterruptHandler + loop lag 监控 |
| 长会话 drain 超时 | 热更新时用户体验中断 | 客户端支持会话重建；drain 超时前通知业务保存状态 |
| QuickJS GC 暂停 | 大消息历史触发 GC 导致延迟尖刺 | 大对象走 Zero-Copy 不进 JS 堆；GC 调优 |
| 不可信第三方插件 | 沙箱逃逸 / 资源耗尽 / 拖垮核心 | 混合隔离：插件独立子进程 + seccomp/cgroup/rlimit + 核心强制 manifest 权限；进程内熔断仅第一道止损 |
| 插件 IPC 延迟 / 崩溃风暴 | 能力调用变慢 / 宿主频繁重启 | 能力调用批量 + shm 零拷贝；崩溃只 reject 该插件在途调用，核心降级不雪崩 |
| 权限策略漏洞 | 插件越权访问 net/fs | 策略强制在可信核心侧，插件无法绕过；manifest 最小权限 + 审计日志 |
| 内核级沙箱逃逸 | seccomp/landlock 被绕过 | 独立 uid + 最小 syscall 面 + 及时补丁；高敏场景叠加 gVisor/轻量 VM |

---

## 14. Round 2 共识与采纳决策

> 来源：专家对本文与 init-talk-r1.md 的第二轮回应。以下为双方趋同的工作方向；
> 三项开放项为**建议采纳**，最终拍板权在项目负责人。
> （三项开放项已于 Round 3 确认，见 §15.1；本节保留为历史建议。）

### 14.1 四点防坑补充（已纳入正文）

| # | 补充 | 落点 |
|---|---|---|
| 1 | intrinsic 隐性依赖 + 固定基线 profile；Unhandled Rejection Tracker 作 P0 标配 | §5.3、§3.4 |
| 2 | 严禁 JS 调用栈深处 `JS_FreeContext`；延迟销毁 + `js_exec_depth` 不变量 + async 唤醒 | §3.5 |
| 3 | simdjson FFI 摊销：DOM parse-once + 批量 `extract` + `materialize` 逃生舱 | §4 |
| 4 | 热更新按版本隔离模块/字节码；模块注册表只增不减 → Worker 回收策略 | §7.4 |

另修正本文一处 API 签名：quickjs-ng `JSInterruptHandler` 参数为 `JSContext*`（§5.2）。

### 14.2 三项开放项建议决策

| 开放项 | 建议决策 | 理由与补充约束 |
|---|---|---|
| 业务信任模型 | **初期锁定可信第一方**（进程内沙箱 + 白名单 intrinsic + 熔断） | 10–12 周内引入多进程 + cgroup/seccomp 会使复杂度翻倍；L1–L3 已足以防内部 Bug/死循环。**补充**：进程内沙箱是"故障遏制"非"对抗性安全边界"；`engine:*` 契约设计为传输无关，未来可在不改业务 API 的前提下外套子进程隔离层。 |
| 部署形态 | **单进程多 Worker（4–8）+ 网关/K8s 按 SessionID 一致性哈希** | I/O 密集，共享后台 I/O 池与 `engine:state` 内存 KV 利用率最高，保留双缓冲热更新。**补充**：内存 KV 是进程局部的，网关 sticky 路由保证会话落单实例；实例故障转移会丢内存态 → 需定义持久化边界（会话历史 checkpoint 到外部存储，或接受重建）。Worker 回收（§7.4）须先 drain 再回收。 |
| LLM 协议范围 | **内置 OpenAI Chat Completions / Responses 兼容 + 通用 SSE 透传** | OpenAI 兼容端点覆盖 ~80% 场景。**补充**：`engine:llm` 把不同协议归一化为统一 Token/ToolCall chunk 模型，适配器可插拔；保留 `engine:net.sse()` 原语，Anthropic/私有协议先由 TS 适配、成熟后下沉 C++，业务无需重写。 |

---

## 15. Round 3 决策与第三方插件隔离架构

> 来源：项目负责人对三项开放项的确认。本节为**已确认决策**，取代 §14.2 的建议。

### 15.1 三项确认决策

| 开放项 | 确认决策 |
|---|---|
| 业务信任模型 | **支持不可信第三方插件**（用户部署后自写 JS 扩展）。采用**混合两层隔离**：可信核心进程内 + 不可信插件独立沙箱子进程。 |
| 部署形态 | **核心单进程多 Worker（4–8）+ 插件沙箱子进程池**；网关/K8s 按 SessionID 一致性哈希。Worker = 线程（§15.2）。 |
| LLM 协议范围 | **三大 wire 全支持**：openai-completions / openai-responses / anthropic-messages。**适配器放 JS 业务层**（第一方标准库 + 第三方可扩展），C++ 只提供传输机制（§15.7）。 |

### 15.2 Worker 定义澄清

**Worker = 引擎进程内的一个 OS 线程**，独占 1 个 libuv event loop + 1 个 JSRuntime + 1 张 SessionTable + 1 条 MPSC 完成队列。
**不是进程，也不是 Web Worker**。4–8 Worker 共享进程地址空间，但 JS 层面 share-nothing（JSValue 绝不跨线程）。
一个 Worker 承载数百 Session（每 Session 一个 JSContext）。核心用线程是为共享 I/O 池 + 内存 KV + 双缓冲热更新。
**线程共享地址空间只适合可信代码**——这是不可信插件必须进程隔离的根本原因。

### 15.3 两层业务架构

```
┌─ Tier A 可信编排层（第一方，进程内 Worker 线程，字节码加载）─────────┐
│  agent loop / 会话管理 / 工具路由 / LLM 协议适配器（JS 标准库）        │
│  完整能力（按 policy）；engine:* = 进程内 native binding              │
├─ Tier B 第三方插件层（不可信，独立沙箱子进程池，源码加载）─────────────┤
│  用户扩展：自定义工具 / hooks / 协议适配器 / 命令                      │
│  进程本身无 net/fs/process；engine:* = 经 IPC 由核心受控代理           │
└──────────────────────────────────────────────────────────────────────┘
```

同一套 `engine:*` JS API 在两层通用（Round 2 已把契约设计为传输无关）：
Tier A 的能力调用是进程内 native binding，Tier B 是 RPC，业务代码无感。

### 15.4 插件宿主进程与 OS 沙箱

每个插件宿主是一个最小 C++ 进程，嵌入 quickjs-ng：

- raw context + 最小 intrinsic 基线（§5.3），**进程本身不注册任何 net/fs/process 能力**；
- OS 沙箱防线：
  - seccomp-bpf 系统调用白名单（仅放行 IPC + 内存相关 syscall）；
  - cgroup v2 内存上限（如 128MB）+ CPU 配额；
  - rlimit（NOFILE/NPROC/FSIZE）+ 独立 uid；
  - 文件系统只读插件目录（landlock/chroot），无网络命名空间访问（一切网络经 RPC）；
- 进程内仍挂内存上限 + InterruptHandler 作第一道止损，OS 配额是硬兜底。

### 15.5 能力 RPC 与权限清单

- 插件所有 `engine:*` 调用编组经 IPC（Unix domain socket + 共享内存环传大块/流）回核心；
- **核心按插件权限清单（manifest）强制执行**，策略在可信侧，插件无法绕过：

```jsonc
// plugin.json
{
  "id": "acme.my-tool", "version": "1.2.0", "entry": "index.js",
  "permissions": {
    "net": ["api.acme.com"],          // 域名白名单
    "fs": ["./data"],                  // 受限路径
    "llm": true, "state": "acme"       // 能力开关 + state 命名空间
  },
  "quotas": { "memoryMB": 128, "cpuMs": 200, "wallMs": 30000 },
  "signature": "..."                   // 可选签名/来源校验
}
```

- 核心收到 RPC → 校验 manifest 权限 + 配额 → 执行 I/O → 回传结果；越权直接 reject；
- 大块数据走共享内存句柄避免 IPC 拷贝；流式走 shm ring + eventfd，背压仍在核心 C++。

### 15.6 插件生命周期与崩溃遏制

- 插件**源码加载**（JS_Eval/模块加载器），**不可信字节码禁止**（= 任意代码执行 + 版本耦合）；第一方才用字节码。
- 会话用到插件时绑定到一个插件宿主进程；核心路由，宿主回收独立于核心 Worker。
- 插件崩溃/超时 → 核心 waitpid/心跳检测 → 仅 reject 该插件的在途调用 → 重启宿主；agent loop 优雅降级，**核心与其他插件不受影响**。
- 插件函数经稳定 SDK 暴露（`registerTool` / `onBeforeLLM` / `registerAdapter` 等），核心经 RPC 调用，对 agent loop 形如本地 async 调用。

### 15.7 LLM 协议分层（Round 5 细化：标准 wire 下沉 C++，厂商方言留 JS）

> Round 5 依据 [vibe-coding-sdk.md](./vibe-coding-sdk.md) 细化，取代 Round 3 "全部适配器在 JS" 的表述。
> 判据：**稳定 + 性能敏感 → C++；快速变化 → JS**。三大标准 wire 规范公开固定、逐 token 流式性能敏感 → C++；
> 厂商方言（鉴权 Header / 前缀缓存标记 / 路由降级）变化极快 → JS。可插拔性经逃生舱保留，不牺牲。

| 层 | 职责 | 语言 |
|---|---|---|
| `engine:llm` C++ SDK | 三大标准 wire（openai-completions / openai-responses / anthropic-messages）的 SSE 帧状态机 → 统一 `StreamEvent{MessageStart\|TextDelta\|ThinkingStart/Delta/End\|ToolCallStart/Delta/End\|Usage\|Done\|Error}`；请求体由 JS 方言层构造（见下 ADR）；**进程级单 curl multi 线程**（`llm::CurlLoop`，连接缓存跨请求复用；取消经 Abort 命令毫秒级；连接 30s / 空闲 300s 超时、`CURLOPT_NOSIGNAL`、**不跟随重定向** + 协议限 http/https）；**暂停/恢复式背压**（raw 满 → `CURL_WRITEFUNC_PAUSE`，低水位 → `curl_easy_pause(CONT)`；events 帧粒度有界）；停机门禁（`Worker::PostGate`）保证 curl 线程晚于 Worker 停机/析构完成时不触碰 loop；429/503 退避在 JS 韧性层 | C++（C++20） |
| 共享传输核 | 通用 SSE 分帧（`\n\n`、`event:` 行、`data: [DONE]`）、有界队列 + 暂停/恢复背压、`CurlLoop` 单 multi 线程传输 | C++ |
| JS Provider 方言层 | 各厂商/网关拦截器：extraHeaders / extraBody 深度合并、raw 帧透传消费、模型路由/降级；热更新下发 | TS/JS |
| 新协议逃生舱 | 非标准长尾协议：业务用 `engine:net.sse()` 原语 + JS 适配器自实现，经注册表挂载 | JS |

**三个扩展逃生舱（固化进 engine:llm 契约）**：

1. 请求侧：请求体由 JS 方言层构造（任意字段/extra 透传），headers 经 `headerList` 任意传入；C++ 不做字段白名单。
2. 响应侧 `StreamEvent.raw`：仅 `includeRaw:true`（`--debug`）时透传原始帧；缺省不拷贝、不跨 JS 边界。
3. 新协议：三种标准 wire 内置 C++ 传输核；长尾协议用 `engine:net.sse()` 原语 + JS 适配器实现，不改 C++。

**ADR：LLM 协议分层边界**

- C++ `engine:llm`：三大基础 wire 的传输/背压/标准事件解析；请求体/headers 由 JS 方言层构造（includeRaw/raw 逃生舱）
  （约 1500–2500 行；纯内存 SSE 状态机可用真实抓包做毫秒级单测，无网络依赖）。
- JS Provider 层：厂商方言适配，随业务热更新发布。
- 工具链：**C++20**（Steer 升级同步；`std::span`/`std::variant`/concepts 可用）。

三大 wire 关键差异（实现防坑）：Chat Completions 仅 `data:` 行 + `[DONE]`，tool arguments 按 index 拼碎片；
Responses 用语义化 `event:` 行（response.output_text.delta 等）；Anthropic 强状态机
（message_start → content_block_start/delta/stop → message_delta → message_stop）+ x-api-key/anthropic-version 头。

**事件契约补充（终态 / 结构化错误 / 并行工具调用 / raw 开关）**：

- **终态校验**：各 adapter 记录 `saw_terminal()`（Anthropic message_stop / 非空 stop_reason / [DONE]；
  Chat finish_reason / [DONE]；Responses completed/incomplete/failed / [DONE]）。流收束未见终态且未报错
  （干净 EOF 截断、非 SSE 200、代理截断）→ 合成 `errorType:"stream"` 的 Error 事件，**绝不当 end_turn 静默成功**。
- **结构化错误面**：Error 事件携带 `errorType`（http / network / stream / protocol / provider）、
  `httpStatus`、`retryAfterMs`（服务端 Retry-After 秒/HTTP-date 换算）、`requestId`、`errorBody`
  （错误响应体：http 错误为响应体前 2KiB / provider SSE error 帧 data 原文，不受 includeRaw 门控）；
  JS 韧性层 `classifyError(message, status, errorType, errorBody)` / `retryDelayMs(..., retryAfterMs)`
  优先用结构化字段，缺失时回退文案 pattern（兼容旧路径）。
- **provider 业务码分类**（§20.3）：`resilience.ts` 的 `PROVIDER_CODE_CLASS` 数据表把错误响应体里的
  业务码映射为 `overflow | fatal | retryable`（`extractProviderCodes` 从 OpenAI `error.code` /
  Anthropic `error.type` / Z.AI 数字 `code` 等形状提取）。判定顺序：文案 overflow → 业务码 overflow →
  业务码 fatal → 配额文案 fatal → 明确 fatal 状态 → 可重试状态 → errorType → 可重试文案 → 业务码
  retryable → fatal。**纪律：表只收可核实的协议事实，未知码忽略（不猜），回退既有分类。**
- **并行工具调用**：toolcall 事件以 `contentIndex` 为块身份，可交错（start0…start1…end0…end1）；
  消费方（agent/subagent）用 `ToolCallAccumulator` 按 index 归并、finish 按 index 排序，不假设单游标嵌套。
- **raw 逃生舱**：`raw` 帧透传仅 `ChatRequest.includeRaw:true`（业务 `--debug`）时开启；缺省不拷贝、
  不跨 JS 边界，避免逐 delta 克隆整帧 JSON。
- **取消**：`cancel()` / `for await` break 清空缓冲并即时收束（`StreamEnd`/span），挂起 `next()` reject
  `AbortError`（message "aborted"），此后 `next()` → done；并发/重复 `next()` 抛 TypeError。
- **业务接线（三种 wire）**：`providers/wire.ts` 统一 `resolveWire`/endpoint/headers/
  `buildRequestForWire`；agent / subagent / compaction / mcp sampling 共用（`route.wire`
  优先 `cfg.wire`，缺省 anthropic-messages）。`pi-config` 纳入 openai-completions /
  openai-responses provider 并把 wire 写回 config；`--reasoning-effort` 在 Anthropic 映射
  thinking budget、在 OpenAI 映射 `reasoning_effort` / `reasoning.effort(+summary:"auto")`；
  未设 effort 的 OpenAI agent 请求缺省 max tokens 8192（有 effort 时 budget+4096）。
  Anthropic prompt-cache warming 仅对 anthropic-messages 生效。
- **协议级状态回放（OpenAI Responses）**：adapter 在 `response.completed` 发出
  `provider_state` 事件（`provider:"openai-responses"`，`providerData` = `response.output`
  原始 items JSON，含 reasoning/encrypted_content、function_call id、message phase）；
  `response.incomplete` 截断不保留。业务 session 落 `provider_state` 块（不在 UI/文本投影/
  压缩摘要中出现），`responsesInput` 遇到该块时整段原样重放 items（跳过 neutral 重建），
  Anthropic/Chat wire 忽略该块；agent 与 subagent 子循环均捕获并持久化。
- **推理块回放（Anthropic extended thinking）**：adapter 对 thinking 块发
  `thinking_start` / `thinking_delta` / `thinking_end`（`signature` 累积于块结束；
  `redacted_thinking` 走 `thinking_end.redactedData`）；业务 session 的 ContentBlock 增
  `thinking{thinking,signature?}` / `redacted_thinking{data}`（pi 格式兼容，落盘持久化）。
  Anthropic 方言在 `thinking` 开启时按原块序回传带 signature 的 thinking / redacted_thinking
  （工具循环下一请求必需），关闭时剥离（避免 API 拒绝）；无 signature 的展示块不注入 wire。
  OpenAI 系方言忽略 thinking 块。
统一 StreamEvent 与 pi 的 AssistantMessageEvent 同构（附录 C），业务层照 pi 契约设计。

**ADR：传输核单线程化（MR feat/llm_curl_loop）**。旧实现每请求一个 `std::thread` + 独立 `CURLM`，结束即 cleanup → 每请求新建 TCP+TLS 无连接复用；WriteCb 在满队列上阻塞条件变量；finalizer 里 `thread.join()` 阻塞事件循环；`FOLLOWLOCATION + CURL_REDIR_POST_ALL` 会把 `x-api-key` 等自定义头带到跨主机重定向目标（libcurl 跨主机只自动清 `Authorization`）。新架构不变量：

- **I1 单一 curl 线程**：进程内唯一 `llm::CurlLoop`（函数局部 static，首次 `llm.chat` 懒起，常驻）拥有一个 `CURLM*` 与一个 `std::jthread`；所有 `curl_multi_*`/`curl_easy_*` 只在该线程执行，其他线程只能投命令（`Submit`/`Abort`/`Resume`，互斥队列）+ `curl_multi_wakeup`。连接缓存随 multi 常驻 → 跨请求复用。`Abort`/`Resume` 以单调递增的传输 id 为 key（不用 `CURL*`：easy cleanup 后地址可复用，迟到的 Abort 会误杀新传输）。
- **I2 背压不阻塞**：WriteCb 发现 raw 满（≥64 块或 ≥1MiB）→ 置 `paused` 并返回 `CURL_WRITEFUNC_PAUSE`（不消费本块，curl 把 socket 移出 poll）；loop 侧 `PullAndDeliver` 拉到低水位（<32 块且 <512KiB）→ 清 `paused`、投 `Resume` → curl 线程 `curl_easy_pause(CONT)`。events 仍按帧粒度有界（256）。投递边沿触发（`deliver_posted` 在 `mu` 下与生产者 push 线性化：不丢唤醒、不重复投递）。若沿用阻塞式 WriteCb，一个慢消费者会卡死**所有**并发流——这是单线程化的前提性代价，必须用 pause/resume 换掉。
- **I3 取消确定性**：`cancel()` / finalizer → `RequestAbort()`：`cancelled=true` + 清 raw + 投 `Abort{id}` + wakeup；curl 线程若发现 easy 仍在表 → 直接走完成路径（remove / cleanup / `OnDone(ABORTED_BY_CALLBACK)`）→ 毫秒级（实测 0–1ms，旧实现依赖 1s poll 兜底）；`ProgressCb` 返回 1 仅兜底。
- **I4 停机安全**：传输结果（error / http_status / finished）**只在 loop 线程落地**（curl 线程经 `ApplyFinish` 任务回传）；`Worker::post` 重构为 `PostGate`（任务队列 + 停机标志 + 唤醒句柄同置一块，`shared_ptr` 持有）：`ShutdownLoop`/`StopInline` 第一件事在门禁锁下置 `stopping` 并摘 `wake`，此后投递一律丢弃（不 push、不 `uv_async_send` 已 close 的句柄），停机前已入队任务仍被 `ProcessQueue` 重扫消化；curl 线程持门禁块投递，Worker 析构后仍安全。每次 `Init` 新建门禁块——旧 runtime 的残留投递进不了新 runtime。finalizer **不再 join**。
- **I5 生命周期**：`shared_ptr<LlmStream>` 引用方 = JS opaque + 在飞 `CurlLoop::Transfer` + 已投递任务 lambda；析构只销毁 mutex/deque/string/atomic 成员（可能在 curl 线程或 Worker 析构线程运行），不触碰 Worker/JS。`CurlLoop` 析构（进程退出）只清理残留 easy、不再回调 `OnDone`（宿主可能已析构）。
- **I6 传输安全**：`CURLOPT_FOLLOWLOCATION 0`；`CURLOPT_PROTOCOLS_STR`/`CURLOPT_REDIR_PROTOCOLS_STR` = `http,https`。base URL 必须是最终端点。
- **I7 3xx 归 HTTP 错误**：完成路径 `http_code >= 300 → errorType:"http"`，错误文案 `HTTP <code>: <body 前 512>`，3xx 追加 `(redirect not followed; configure the final endpoint URL; Location: …)`——不跟随重定向后响应体是 HTML，绝不能流进 SSE 解析变成「截断、可重试」。

libcurl 构建（vcpkg 8.23.0，`buildtrees/curl/arm64-osx-rel/CMakeCache.txt`）：`ENABLE_THREADED_RESOLVER=ON`、`ENABLE_ARES=OFF`、OpenSSL 后端、HTTP/2 关闭。threaded resolver 保证 DNS 查询不阻塞 curl 线程（单线程化后这一点成为硬前提；若换同步 resolver 构建，一次 DNS 会卡住全部在飞流）。`engine:net.sse()` 仍是旧的每流线程模式（不在本 ADR 范围，后续可迁到 `CurlLoop`）。

### 15.8 性能与工期影响

- IPC 每次能力调用 ~10–100μs；LLM/工具粒度完全可接受；token 流批量过 shm ring。
- 插件隔离层（IPC + 进程沙箱 + 插件宿主 + SDK）约 **+2–3 周**，总工期 ~12–15 周（见 §12）。
- **会话持久化已决策落盘（见 §15.9）**：面向 pi 会话格式，会话 survive 进程重启。

### 15.9 会话持久化（已决策：A 落盘，面向 pi 会话格式）

**问题（桌面场景重述）**：会话状态（对话历史、工具上下文、`engine:state`）目前只活在引擎进程内存里。
Steer 是桌面应用，引擎进程可能因崩溃、升级、重启而退出——内存一清，会话就没了。要不要让会话"重启后还能恢复"？

| 选项 | 含义 | 代价 | 适用 |
|---|---|---|---|
| A 落盘持久化 | 会话以 append-only 文件（如 pi 的 JSONL 会话树）写磁盘；重启后从盘恢复/继续，支持历史/fork | 写盘开销 + 存储管理 + 恢复逻辑 | 桌面 coding agent 通常要（pi 即此模型） |
| B 纯内存 | 不落盘；进程退出即丢，客户端重开会话 | 崩溃/重启丢对话；最简单 | 会话短、可重来、无历史诉求 |

**决策（负责人确认）**：取 **A 落盘**，且**面向 pi 会话格式**（append-only JSONL 会话树，version 3），
以便与 pi/Steer 会话互操作（resume/历史/fork）。MVP 实现核心子集读写兼容（§18.2）；compaction/branch/custom 完整保真后续。
注：这与"多实例故障转移"无关（桌面单实例）；本质是会话 survive 进程重启。

---

## 16. 集成到 Steer.app：工具链与接入面

> 目标宿主：`~/projects/dspo/Steer.app`（Qt6.8 / C++17 / CMake 桌面应用）。
> 现状：Steer 以 pi-harness（`@earendil-works/pi-coding-agent`，bun 编译）为 sidecar。
> 线协议 = **Pi 原生 RPC（JSONL，一个字段不改）** + 路由信封（`/sessions/<id>`、`/process`）+ Steer `_zu/*` 扩展层；
> **明确不引入 ACP/AG-UI/AHP**（见 Steer `docs/pi-harness-protocol.md` §1）。
> thinking.js 引擎是该 sidecar 的 **QuickJS 替代/补充**。

### 16.1 工具链一致性（硬约束）

| 维度 | 对齐 Steer.app |
|---|---|
| 语言标准 | C++20（`CMAKE_CXX_STANDARD 20`；Steer 升级同步） |
| 构建 | CMake ≥ 3.24 + Ninja |
| 编译器 | Apple clang（arm64-apple-darwin），Xcode 工具链 |
| 平台/架构 | macOS（deployment target ≥ 12.0，Qt6.8 下限），arm64；预留 Linux/Windows |
| 核心依赖 | quickjs-ng（MIT）、libuv（MIT）——最新稳定 tag，pinned |
| License 红线 | 仅免费商用授权，禁 GPLv3 传染（Steer AGENTS.md）；核心不引入 Qt（保持 headless 可嵌入） |
| 协作方式 | Clean-room：参考社区模式（txiki.js / LLRT / CCF）但原创实现，不拷贝源码 |

核心引擎库 **不依赖 Qt**，以便：(a) 作为静态库链入 Steer（Qt 进程内嵌入）；(b) 独立 CLI/sidecar 运行与 headless 测试。

### 16.2 两种接入形态

1. **Sidecar（对齐现状，渐进替换）**：引擎 CLI 以子进程运行，说 Steer 线协议——路由信封 + **Pi 原生 RPC 信纸**
   （RpcCommand/RpcResponse/事件，宿主只认路由 id 不解释负载），对 `PiSessionLink` 表现为 pi-harness 的 drop-in。
   故引擎业务层需暴露 Pi-RPC 兼容门面（或经适配层翻译）。MVP 先做 CLI + 协议适配层预留。
2. **进程内嵌入（方案 A 后端 2 的 QuickJS 版）**：`libharness` 静态库链入 Steer，
   以 C++ API 创建/驱动会话，替代 libnode 嵌入。引擎核心 headless，宿主负责 UI/IPC。

### 16.3 MVP 与后续

- **MVP**：headless `libharness` + CLI runner + 验收测试 + 示例 JS agent（P0 核心）。
- 后续：stdio 协议适配（接入 Steer）→ `engine:net`/`llm`（P1）→ 多 Worker/Session（P2）→ 热更新（P3）→ 插件隔离宿主（P4）。

### 16.4 依赖消费形态（库友好 CMake，已落地）

thinking.js 是**自包含 headless 库**（`harness` 静态库目标，PUBLIC 导出头/链接/cxx_std_23，不依赖 Qt）。CMake 已库友好（`PROJECT_IS_TOP_LEVEL` 守卫：子项目模式只建库，CLI/测试/业务 TS/工具默认不建；`thinkingjs::harness` 别名；install/export + `thinkingjsConfig.cmake`）。宿主（Steer）消费形态：

| 形态 | 机制 | 说明 |
|---|---|---|
| **FetchContent（git 源码）** | `FetchContent_Declare(GIT_REPOSITORY … GIT_TAG …)` + `MakeAvailable` + `target_link_libraries(Steer PRIVATE harness)` | 最贴近 Cargo git 依赖；configure 时 clone 源码随宿主构建；GIT_TAG pin 版本 |
| **git submodule / 单仓吸收** | `add_subdirectory(src/thinking)` + 链接 `harness` | 子项目守卫保证只建库；**吸收**＝独立仓使命结束、代码经 MR 永久并入 Steer（`git subtree` 保留历史），成为 Steer 的一个库目标（≈ Rust workspace crate） |
| **install + find_package** | `cmake --install` → `find_package(thinkingjs)` → `thinkingjs::harness` | 预安装消费；Config find_dependency 依赖包（libcurl 来自宿主） |
| **sidecar** | bundled `harness` CLI，Pi-RPC JSONL 子进程 | drop-in 替换 pi-harness；零 ABI 顾虑、进程隔离（§16.2 形态 1） |

**单仓吸收的防腐化守卫**（耦合由接口/依赖方向决定，非仓库拓扑）：① CMake 目标 PUBLIC/PRIVATE 可见性——Steer 编译期只见 PUBLIC 头，reach into 内部直接编译失败；② 单向依赖律（thinking 永不依赖 Steer/Qt）；③ M17 seam 作宿主注入契约；④ CI include-graph 适应度检查。独立仓孵化期强制出干净边界，吸收后由库目标边界续守。

### 16.5 吸收 MR 方案（Steer 侧，runbook）

> 目标：thinking.js 独立仓使命结束，代码经 MR 永久并入 `Steer.app/src/thinking`，成为 Steer 的一个库目标（≈ Rust workspace crate）。
> 前提：库友好 CMake 已落地（§16.4，`0c1df80`）；`harness` 公开 API 稳定。本方案是**待执行的 runbook**，非已执行。

**0. 前置**
- thinking.js 推到 git remote（GitHub）供 subtree 拉取；当前两仓皆 local-only，先 `git remote add origin <url> && git push`（或 subtree 直接用本地路径）。
- License 复核：thinking 依赖 quickjs-ng/libuv/simdjson/xxhash 皆 MIT/BSD，libcurl 类 MIT——符合 Steer「禁 GPLv3」红线。

**1. subtree 合并（保留历史，clean-room 溯源）**
按 Steer worktree 约定（AGENTS.md）：
```bash
cd ~/projects/dspo/Steer.app
PWD=$(pwd) git worktree add "$PWD.worktrees/absorb-thinking" -b feat/absorb-thinking origin/main
cd "$PWD.worktrees/absorb-thinking"
# 不加 --squash：保留 thinking.js 完整提交历史（clean-room 溯源 valuable）；
# 若要 Steer 历史更干净可加 --squash（折叠为单 commit，二选一，推荐保留）
git subtree add --prefix=src/thinking <thinking.js-url-or-path> main
```
合并后 `src/thinking/` 即 thinking.js 全量源码（含其 CMakeLists/业务 TS/测试）。

**2. Steer CMake 接线**（顶层 `CMakeLists.txt`）
```cmake
# 紧邻 add_subdirectory(third_party/ghostty-vt)：
set(HARNESS_BUILD_BUSINESS ON CACHE BOOL "" FORCE)  # 业务 agent 策略 JS（运行时需要）
set(HARNESS_BUILD_TOOLS    ON CACHE BOOL "" FORCE)  # plugin_host（不可信插件）+ qbc_compile
set(HARNESS_BUILD_TESTS    ON CACHE BOOL "" FORCE)  # 可选：在 Steer CI 跑 thinking 51 套回归
set(HARNESS_BUILD_CLI      OFF CACHE BOOL "" FORCE) # 进程内嵌入不需要 CLI；sidecar 回退则 ON
add_subdirectory(src/thinking)
# target_link_libraries(Steer PRIVATE …) 块追加：
#   harness            # 或 thinkingjs::harness
```
- **C++ 标准**：`harness` PUBLIC `cxx_std_23`（公开头用 `std::expected`）会传播给消费者 → Steer 需升 `CMAKE_CXX_STANDARD 23`（工具链 Apple Clang/GCC13+/MSVC2022 已支持；符合 Steer 喜新厌旧）。
- **libcurl**：thinking 用系统 libcurl；macOS 自带，Linux CI 需 `libcurl4-openssl-dev`（加入 ci.yml 系统依赖）。
- thinking 的 FetchContent 依赖（quickjs/libuv/simdjson/xxhash）随 Steer 构建内联编译。

**3. 运行时集成**（`src/backend`）
- 进程内：新增 backend 用 `harness/harness.h` headless C++ API 创建/驱动会话，逐步替换 `PiSessionLink`（pi-harness sidecar 桥）。经 **M17 ExecutionWorld seam** 注入 Steer 宿主 provider（fs/process 围栏到 Steer workspace），thinking 对 Steer/Qt 内部零感知。
- 业务 JS（`business/*.js`）由 harness 运行时加载，随 Steer 打包；`plugin_host` 二进制随包供不可信插件。
- 渐进可选：先保留 sidecar（`HARNESS_BUILD_CLI=ON`，复用 PiSessionLink 形态说 Pi-RPC），再切进程内。

**4. 守卫 CI**（`.github/workflows/ci.yml` 增 step / `script/`）
- **include-graph 适应度检查**（防腐化核心）：脚本断言 ① `src/thinking/src/**` 不 `#include` 任何 Steer/Qt 头；② Steer `src/backend/**` 只 `#include "harness/…"` 公开头，不含 thinking 内部头。违规则 CI 红。
- **单向依赖**：CMake 目标检查 thinking 目标不 link Steer/Qt。
- **回归**：`HARNESS_BUILD_TESTS=ON` → Steer CI 跑 thinking 51 套（ctest）。
- **License**：依赖 SPDX 扫描禁 GPLv3。

**5. MR 验收 checklist**
- [ ] Steer 构建绿（macOS + Linux CI）；`ctest` 绿（Steer 自有 + thinking 51 套）。
- [ ] include-graph 守卫绿；单向依赖绿；typecheck（bun）绿。
- [ ] 进程内会话端到端跑通（或 sidecar 回退跑通）；前缀缓存不变量回归绿。
- [ ] License 复核；目视验收要点（若涉 UI）告知 User。
- [ ] review 三选一结论；nit 全处理；CI 绿后 squash merge 进 Steer main。

**6. 归档与回滚**
- 合并后 thinking.js 独立仓归档（read-only + README 指向 Steer `src/thinking`）；后续迭代在 Steer 仓内。
- 回滚：subtree 合并可 `git revert`；库目标边界 + 守卫保证即便回滚也不腐化。

---

## 17. MVP（P0）：实现、构建与验收

### 17.1 已实现范围

headless `libharness`（C++17，不依赖 Qt）+ CLI runner + 验收测试 + 示例 agent：

- **core**：libuv 事件循环 + Worker（MVP 单线程 reactor）+ 投递队列 / async 唤醒。
- **bridge**：Promise 桥接（`JS_NewPromiseCapability` 引用接管 + resolve/reject + 微任务排空 + cancel）。
- **sandbox**：raw context + 固定 intrinsic 基线 + 全局 eval 中和 + 内存上限 + 中断熔断 + Rejection Tracker。
- **session**：独占 Context + 延迟销毁（`js_exec_depth` + drain：栈空且在途归零才释放）+ 在途定时器取消。
- **capabilities**：`engine:runtime`（sleep/setTimeout/now/traceId/log/emit/exit）、`engine:state`（字符串 KV）。
- **业务**：`business/demo_agent.js`（pi 风格 AgentEvent 流 + 工具循环）；`business/engine.d.ts` 类型契约。

### 17.2 目录

```
src/harness/{harness.h, worker.cpp, capabilities.cpp, engine.cpp}
cli/main.cpp        tests/{acceptance.cpp, smoke.cpp}
business/{demo_agent.js, engine.d.ts}
CMakeLists.txt      architecture.md
```

### 17.3 构建与运行

```bash
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Debug \
  -DCMAKE_TOOLCHAIN_FILE=$VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake
# quickjs-ng v0.18.0 走 FetchContent；libuv 1.53.0 / simdjson 3.13.0 /
# xxhash 0.8.4 / curl 走宿主 vcpkg.json 的清单包（版本由 overrides 钉）
cmake --build build
(cd build && ctest --output-on-failure)                 # P0 验收
./build/harness business/demo_agent.js                  # 示例 agent（JSONL 事件 → stdout，日志 → stderr）
```

### 17.4 验收结果

**三套测试全过**（`ctest`）：`acceptance` 23 项（P0 内核）+ `llm_parse` 12 项（Anthropic SSE 半包/粘包/工具/错误）
+ `e2e` 22 项（真实流式 agent 循环 / 工具 / pi 格式落盘 / resume / cancel / CLI flags）。`JS_FreeRuntime` 无对象泄漏。

传输关键设计：后台 `std::thread` 跑 curl multi，经 MPSC + `uv_async` 回 loop；**活跃流以 ref'd keepalive 句柄撑住事件循环**
（`std::thread` 非 uv 句柄，否则 loop 提前退出、ctx 被提前释放）；消费驱动双有界队列背压（raw 块/字节 + events 帧粒度）；
`shared_ptr` + `enable_shared_from_this` 保生命周期；取消经 `curl_multi_wakeup` 毫秒级打断网络等待，finalizer 取消并 join 后台线程
（不再拖事件循环）；`CURLOPT_NOSIGNAL` + connect/空闲超时 + 可选 `timeoutMs`。

### 17.5 已知边界（后续阶段）

- **MVP wire 仅 Anthropic Messages**（负责人决策）；OpenAI Chat Completions / Responses 适配器延后。
- 单 Worker 单线程（多线程 Worker + 跨线程 MPSC 在 P2）；插件进程隔离在 P4。
- 会话 CLI 跨进程 abort 延后（cancel 经 `for await` break 已验证）；Steer Pi-RPC sidecar 门面延后。
- `engine:state` 字符串 KV、进程局部；业务 TS 编译：开发态 .js 源码加载 / 交付态字节码（M6，§8.2）；compaction/branching 延后。
- **Windows 启用成本（吸收进 Steer 后记）**：进程/子进程层（`src/harness/process/`：fork/setsid/进程组 kill/pipe）为 posix-only，零 `_WIN32` 处理；沙箱 backend 仅 seatbelt(macOS)/landlock(Linux)。Steer 目标含 Windows 11，启用需为 process 层补 Windows 实现（CreateProcess/Job Object 替代 setsid+进程组、命名管道替代 pipe）+ Windows 沙箱 backend（参考 Steer ghostty-vt 的 windows-acl 路径）。CI 暂无 Windows 腿（非吸收引入）。

### 17.6 真实端点运行（CLI flags）

LLM 配置经命令行 flag（环境变量回退）：`--wire-api / --endpoint / --apikey / --model / --reasoning-effort`。

```bash
./build/harness new --cwd /path/to/proj
./build/harness prompt <sid> "你的问题" --script business/agent.js \
  --wire-api anthropic-messages \
  --endpoint https://opencode.ai/zen/go/v1 \
  --apikey xxx --model glm-5.3-flash --reasoning-effort high
```

- `--endpoint` 智能拼接：已含 `/v1` 则接 `/messages`，否则接 `/v1/messages`。
- `--reasoning-effort low|medium|high` → Anthropic extended thinking budget（2048/8192/16384），`max_tokens` 自动 > budget。
- MVP 仅 `--wire-api anthropic-messages`，其余 wire 报错拒绝。
- 环境变量回退：`ANTHROPIC_BASE_URL / API_KEY / MODEL / WIRE_API / REASONING_EFFORT`。

e2e 用内嵌 mock Anthropic SSE 服务器验证全链路（无需 key），含 flag 路径与 `/v1` 拼接校验。

### 17.7 真实端点联调修正（阿里云 MaaS Anthropic 代理）

- **请求必须 `stream: true`**：否则 Anthropic 返回非流式单 JSON（`content-type: application/json`），SSE 解析器拿不到帧 → 空答复。已在 `buildBody` 固定。
- **空 delta 的 text 必须 marshaling 为 `""`**：C++ `EventToJS` 若省略空字符串字段，JS 侧 `argsJson += undefined` 会污染工具参数累积（首个 `input_json_delta` 常为空）。已恒设 `text` 字段 + JS 侧 `|| ""` 防御。
- **失败 turn 的孤儿 user 消息**：`normalizeMessages` 合并相邻同角色消息，避免破坏 user/assistant 交替（脏会话亦可恢复）。
- `thinking_delta` → `reasoning_update`；qwen 经该代理默认产推理内容。
- 已用真实端点验证：文本流式 / `--reasoning-effort high` / 工具循环（get_weather）/ 脏会话恢复 全通。

---

## 18. MVP 能力规格（目标态）

> §17 是已实现的 P0 内核基础；本节定义 MVP 的**完整目标能力**与验收。
> **MVP 一句话**：在 C++ harness 上，用可插拔 JS 业务驱动一个真实流式 LLM 对话（工具循环 + 中途取消），
> 会话以 pi 格式落盘并可恢复——单进程单 Worker、第一方可信 JS、源码加载、CLI 驱动。

### 18.1 能力矩阵

| 组 | 能力 | 说明 | 验收 | 状态 |
|---|---|---|---|---|
| **A 运行时内核** | A1 事件循环 + Promise 桥接 | await / 微任务排空 | sleep 链时序正确 | ✅ |
| | A2 沙箱 | intrinsic 基线 + eval 中和 + 内存上限 + 中断熔断 + Rejection Tracker | 死循环熔断、未捕获拒绝计数 | ✅ |
| | A3 Session 生命周期 | 独占 ctx + 延迟销毁 + drain + cancel | exit 后异步续体存活、归零销毁 | ✅ |
| | A4 能力插件机制 | engine:* 模块加载 + 白名单 | runtime/state/llm/session 可用 | ✅ |
| **B LLM 接入** | B1 C++ SSE/传输核 | 后台 curl + MPSC + keepalive + 双有界队列背压 + cancel | 半包/粘包单测、e2e 流式 | ✅ |
| | B2 wire 适配器 | **MVP 仅 Anthropic Messages** → 统一 StreamEvent（OpenAI 两协议延后） | 抓包单测全过 | ✅ |
| | B3 engine:llm JS 绑定 | `for await` StreamEvent；headerList/body/raw 透传 | JS 流式消费 | ✅ |
| | B4 Provider 方言示例 | JS 厂商拦截器（自定义 Header / 缓存标记） | — | 延后 |
| **C Agent 业务** | C1 agent loop | turn/tool 循环、数据驱动停止、pi AgentEvent | 多轮工具调用收敛 | ✅ |
| | C2 工具系统 | JS 定义工具 + 执行（get_weather） | 工具调用 e2e | ✅ |
| | C3 steering/cancel | `for await` break → 秒级断 TCP | cancel 探针快速退出 | ✅ |
| | C4 可插拔业务 | 源码 ESM + engine.d.ts + agent.js | 换 JS 不改 C++ | ✅ |
| **D 会话持久化** | D1 pi 格式落盘 | append-only JSONL（header v3 + message + tree id/parentId） | pi 格式校验 | ✅ |
| | D2 resume | leaf→root 重建上下文续跑 | resume e2e | ✅ |
| | D3 会话管理 CLI | new / prompt / resume / list（跨进程 abort 延后） | 命令行全链路 | ✅ |
| | D4 完整保真 | compaction / branch / custom / context_edit | — | 延后 |
| **E 观测/集成** | E1 事件流 | emit AgentEvent JSONL | 事件序列完整 | ✅ |
| | E2 trace + 日志 | traceId 贯穿 + 结构化日志 | 可追踪 | ✅ |
| | E3 headless 嵌入 API | libharness C++ API | 可链入宿主 | ✅ |
| | E4 Steer sidecar 门面 | Pi-RPC 兼容协议适配 | — | 延后 |

### 18.2 会话持久化：面向 pi 格式（D 组专项）

> **M1 已交付**：pi 格式由 `business/session.js`（JS 业务）定义；引擎仅提供机制原语
> `engine:jsonl`（append/read/writeAtomic/exists）+ `engine:fs`（readdir/mkdir）。C++ SessionStore 已移除。

对齐 pi `docs/session-format.md`（version 3）：

- **文件**：JSONL，每行 `{type,...}`；路径可配（默认对齐 pi `~/.pi/agent/sessions/--<path>--/<ts>_<id>.jsonl`）。
- **header**：`{type:"session", version:3, id:uuid, timestamp:ISO, cwd, parentSession?}`。
- **entry base**：`{type, id:8hex, parentId:string|null, timestamp:ISO}`；树 via id/parentId，leaf=当前位置。
- **MVP 核心 entry**：`message`（user/assistant/toolResult/system），形状对齐 pi AgentMessage：
  - user：`content` 字符串；
  - assistant：`content:[{type:"text",text}]` + `api/provider/model/usage/stopReason`；
  - toolResult：`toolCallId/toolName/content:[{type:"text",text}]/isError`；
  - system：`sections` + `toolsAdded/toolsRemoved`（prompt+工具装载，replay 得当前态）。
- **写入**：每条消息 append + flush；MVP 用线性链（parentId=上一 leaf，是合法 pi 树）。
- **resume**：解析 → 从 leaf 回溯 root 建活跃分支 → 重建 LLM 上下文 → 续跑。
- **兼容级别**：MVP 核心子集**读写兼容 pi**（pi/Steer 能读我们的会话）；
  compaction/context_edit/branch_summary/custom/label/session_info 后续保真。

### 18.3 范围边界

- **MVP 内**：单进程单 Worker、第一方可信 JS、源码加载、CLI、pi 格式核心持久化、3 wire SDK、工具循环、cancel。
- **明确延后**：多 Worker 多线程（P2）、第三方插件进程隔离（P4）、热更新双缓冲（P3）、字节码预编译（P3/P4）、
  Steer Pi-RPC sidecar 门面（E4）、compaction/branching 完整保真（D4）、simdjson 懒解析/零拷贝优化。

### 18.4 验收演示（端到端）

```bash
harness new --cwd /tmp/proj                       # 建会话文件（pi 格式）
harness prompt <sid> "用 get_weather 查巴黎天气"   # 真实 LLM 流式 → 工具 → 最终答复；事件 JSONL；落盘
harness abort <sid>                               # 在途流秒级取消，stopReason=aborted 落盘
# 重启进程后：
harness resume <sid> "继续"                        # 从盘恢复上下文续跑
harness list                                      # 会话列表
```

另：换一个 JS 业务/扩展模块，不改一行 C++ 即生效（可插拔证明）。

### 18.5 交付增量（自 P0 起）

- **M1**：B1/B2/B3 LLM SDK + 真实流式 demo（纯内存 SSE 单测先行）。
- **M2**：C1/C2/C3 agent loop + 工具 + cancel。
- **M3**：D1/D2/D3 pi 格式持久化 + resume + 会话 CLI。
- **M4**：C4 可插拔扩展示例 + 全链路验收。

---

## 19. 迭代里程碑（M0 = 已交付 MVP）

> 指导原则（负责人 Round 9 确认）：
> 1. **引擎 = 稳定机制原语，业务 = 易变策略（JS）**；边界靠迭代提炼——JS 先做，跑稳证明是通用不变量再下沉 C++，不 upfront 定死引擎能力清单。
> 2. **持久化业务在 JS**：引擎只给 JSONL / 并发追加 / flush / LLM 解析等原语；pi 风格由 JS 自定义。
> 3. **Pi 事件原语 + Pi session JSONL 定为不变量**，钉死无数细节，缩小设计面。
> 4. **引擎预置工具原语**：FS（Read/Edit/Write/Ls/Grep/Glob）+ Bash + Codemode/ToolsPipe（参考设计）。
> 5. **生命周期预留充分扩展点**（参考 pi 与社区框架的 hook 分发模式）。
> 6. **面向 Steer 集成开发，但集成本身不是交付项**（integration-ready：headless API + Pi-RPC 协议形状兼容）。

### 19.1 固定的不变量（采纳既有设计，不 reinvent）

| 不变量 | 来源 |
|---|---|
| AgentEvent / AssistantMessageEvent 事件词汇 | pi |
| Pi session schema **v3**（JSONL 承载，id/parentId 树 + compaction entry；v3 是 Pi 的 schema 版本，非 JSONL 版本） | pi |
| **前缀缓存高效 + 稳定**（稳定前缀 + append-only 尾部；工具增删 append-only delta；compaction 唯一 sanctioned 前缀重写；cacheRead/cacheWrite 核算 + 命中率回归硬验收） | pi（cache_control 布局 + warming）/ 负责人明令；详见 §20 |
| hook 分发模式 emit / waterfall / serial / bail | 参考设计 |
| 持久化后端契约 create/open/stat/list + handle read/append/flush | 参考设计 |
| 三类事件分离：durable session / live agent / capability | 参考设计 |
| "model-visible means logged" | 参考设计 |
| ExecutionEnv / BashOperations operations seam | 参考设计 |
| Edit hashline patch 语法 + tag 校验 + 恢复 | 参考设计 |
| 工具 hints：is_read_only / requires_approval / execution_mode | 参考设计 |
| ToolsPipe prelude 契约（tools/text/console/store/return） | 参考设计 |

### 19.2 里程碑

| M | 目标 | 引擎侧（C++ 原语） | JS 侧（业务） | 验收 |
|---|---|---|---|---|
| **M0** ✅ | MVP | 单 Worker harness + Anthropic SDK + 事件/沙箱/延迟销毁 | agent loop + 工具 + CLI | 三套测试全过 |
| **M1** ✅ | 契约不变量 + 持久化分层 | `engine:jsonl`（append flock 并发安全 / read / writeAtomic / exists）+ `engine:fs`（readdir/mkdir）+ `engine:runtime.print`；Pi 事件词汇对齐 | pi-format store 迁 `business/session.js`；C++ SessionStore 移除 | JS 产 pi 会话；8 线程并发追加无撕裂；session_selftest + e2e（已交付） |
| **M2** ✅ | FS + Bash 工具原语 | engine:fs 文件操作 + engine:edit hashline（tag/PUT/CUT/MV/REM/寄存器/seen-line 守卫/stale Recovery/风格还原）+ engine:process（setsid 进程组 kill/timeout/reap）+ TS 工具框架 + Read/Write/Edit/Ls/Grep/Glob/Bash；Full Access | TS 工具定义 | 真实改文件 + bash + hashline 编辑；ctest 6/6（已交付） |
| **M3** ✅ | 生命周期 hook + 工具调度 | HookBus 五分发模式（emit/waterfall/serial/bail/parallel）+ 可逆 scoped 注册 + tool pre/post-execute 拦截 + agent pre-step/turn-stopping/turn 观察 + DAG 批调度（滚动池）+ per-file 锁 | TS 扩展经 hook 拦截 | deny 不执行 / 改写上下文 / steer 续 turn / 并发调度（已交付） |
| **M4** ✅ | Codemode / ToolsPipe | engine:codemode 隔离沙箱（fresh runtime/limits/interrupt/hang）+ 跨运行时工具桥（CallQueue/ResultQueue + cv）+ sibling adapter（嵌套隔离/递归守卫/Sequential 串行）+ TS codemode 工具 | TS 脚本策略 | 模型写 JS fan-out 工具并聚合（已交付） |
| **M5** ✅ | 能力补全 + LLM 拓宽 | engine:net（fetch+sse）/ crypto（CommonCrypto）/ json（simdjson DOM）+ OpenAI Chat/Responses 适配器（三 wire 统一 StreamEvent，wire 选择） | TS provider 方言 | 多模型 + 工具用 net（已交付） |
| **M6** ✅ | 并发与热更新 + 交付态字节码 | 多 Worker 线程池（FNV 亲和）+ 跨线程 MPSC + 双缓冲热更新（generation 门控）+ Worker 回收 + 字节码加载器（QBC1/JS_ReadObject）+ 交付开关 + 版本校验 | — | 并发会话隔离；热更新零停机；.qbc 加载（已交付） |
| **M7** ✅ | 第三方插件隔离 | 插件子进程 + 能力 RPC + manifest 权限核心强制 + OS 沙箱（rlimit/seatbelt/seccomp）+ 崩溃遏制 + engine:plugin + TS SDK + agent 集成 | 用户扩展 | 不可信插件隔离运行，崩溃不波及核心（已交付） |
| **M8** ✅ | 可观测 + 加固 + Sandbox 访问 | OTel tracing+metrics+OTLP 导出 + Sandbox 访问模式（FS 围栏 + Bash seatbelt/landlock fail-closed）+ 编译加固 + ASan/UBSan/TSan | — | 沙箱约束；加固构建；sanitizer 绿（已交付） |

> **M9+（规划，2026-12-01 Round 23）**：据 Pi harness 核心差距梳理（见 HANDOFF 与本轮分析）拆解。
> **前缀缓存高效 + 稳定为全程不可破坏的硬不变量（§20）**，故 M9 缓存地基先行；凡触碰上下文/消息/系统提示/工具者，命中率回归为硬验收。
> **编码走 Clean-Room 隔离墙**（AGENTS.md）：主 agent 见过 Pi 源码→只产抽象规格 brief、不实现；subagent 未见源码→原创实现。自有 port 例外不变。

| M | 目标 | 引擎侧（C++ 原语） | JS 侧（业务） | 验收（含缓存不变量） |
|---|---|---|---|---|
| **M9** ✅ | 前缀缓存地基 + usage 核算（cross-cutting 先行） | 3 wire 适配器解析 `cache_read`/`cache_creation`(含 1h) token → StreamEvent 全量 Usage 透传（机制） | 缓存稳定请求布局（system 稳定序 + tools 固定数组断点末位 + 历史 append-only）；cache_control 断点注入（provider 方言）；Usage 核算 + 命中率 + usage entry 落盘；命中率回归（mock SSE） | 正常 N turn cacheRead≈前缀 tokens；工具/系统变更不 churn 前缀；命中率回归绿；§20 探针 |
| **M10** ✅ | 会话保真（entry 词汇 + 重建 + branch/fork + 迁移） | —（jsonl/fs 原语已足） | session.ts 全 pi entry 词汇（compaction/context_edit/branch_summary/custom/custom_message/label/model_change/thinking_level_change/usage/session_info）；buildContextEntries 尊重 compaction；context_edit append-only 投影；fork/clone/branchWithSummary；v1→v3 迁移 | 读真实 pi 含 compaction/分支会话；resume 重建字节一致 wire 前缀（缓存可暖）；context_edit 不改持久前缀字节 |
| **M11** ✅ | LLM 韧性（retry/分类/流恢复/截断保护/溢出检测） | abort 原语预留（M13 主体） | 分层重试（传输/assistant/run）+ 错误分类器（瞬时 vs 配额/不可重试）+ retry-after + 指数退避抖动 + 可中断 sleep；流重试边界（缓冲无副作用 prelude）+ 语义锚点流恢复（结算已接受工具调用 + 合成 skipped）；stopReason=length 整批工具拒绝执行；溢出检测（错误模式 + silent usage>window） | 429/503 退避重试成功；**重试重放字节一致前缀（cacheRead 保持）**；截断消息工具不执行；流恢复后无悬挂 tool_call |
| **M12** ✅ | 上下文管理（compaction + microcompact + 溢出恢复 + token 预算） | — | token 预算（消费 M9 usage）；shouldCompact 阈值（window−reserve）；cut-point 消息边界 keepRecentTokens；结构化 summarization prompt + 迭代合并 + 文件清单；microcompact 清旧工具结果；溢出 reactive compact-and-retry（用 M11 检测，一次为限）；compaction entry 落盘（M10 格式）；summary 请求 cacheRetention=none | 阈值触发非每轮；溢出 compact-retry 收敛；**compaction 后 cacheRead 恢复**；microcompact 不 churn 前缀；summarization 不污染缓存 |
| **M13** ✅ | 控制流（abort 贯穿 + steering/follow-up 队列 + 去硬上限 + doom-loop） | abort 信号原语（engine:runtime signal/handle；engine:process.exec 接受 signal；engine:llm cancel 已有） | 每 run abort scope 贯穿 loop→stream→tools→hooks；steering/follow-up pending 队列（仅完整工具批后的模型请求边界 drain）；去固定 6 轮上限（靠 cancel/超时/compact 约束）；doom-loop 重复调用守卫；turn 状态机（可选） | Bash 中途 abort 整组 kill；**steering 尾部追加（cacheRead 保持）**；中断 turn 持久前缀一致；无硬轮数上限 |
| **M14** ✅ | 上下文卫生（系统提示装配 + 工具状态 append-only + schema 引擎 + 结果截断 + hook 补全） | — | 命名 system sections（稳定序，动态内容入尾部 meta）；工具装载增量 append-only tool_addition/tool_removal（缓存工具前缀永固）；system-prompt/assemble + request-error + llm-stream hook；编译式 eval-free JSON-Schema 校验引擎；工具结果头/尾/行截断 + artifact 引用 | **system 前缀头部跨 turn 字节稳定**；工具增删保前缀 cacheRead；schema 拒非法参数；大输出截断不撑爆上下文 |
| **M15** ✅ | 生态接入（MCP 客户端 + provider 路由/降级） | —（net/process 原语已足） | MCP 客户端（stdio/HTTP JSON-RPC + 超时 + 分页 + namespace/annotations 工具注册）；provider catalog/路由/降级（虚拟模型，路由态 custom entry 落盘）；模型切换 = sanctioned 缓存重置 | MCP 工具经 append-only delta 装载（前缀稳定）；provider 降级先结算工具调用；MCP 超时/关闭 typed error |
| **M16** ✅ | 可选 stretch（子代理委派 / 多模态 / cache warming / 持久化任务图） | 视项而定 | 子代理委派（fresh/fork/background/worktree + 消息 + watchdog；Pi core 无，偏产品）；多模态 image content + resize；cache warming 经济学（TTL 90% 刷新 + 期望收益阈值）；持久化任务图/自动化（偏服务端） | 各项独立可选，按负责人取舍；**cache warming 须守 §20（重放字节一致 + budget-thinking 不可重放）** |

### 19.3 顺序与依赖（Round 10：工具提前，M2/M3 互换）

- **执行顺序 M1 → M2 → M3 → M4 → M5 → M6 → M7 → M8**。
- **M2/M3 互换**（负责人要求工具提前）：**M2 = FS+Bash 工具原语**（先见"agent 能改代码"实效），**M3 = 生命周期 hook 泛化**。
- **M1 地基**：持久化分层校正（pi-format store 迁 JS + engine:jsonl 原语）+ 事件不变量。
- **M2 工具**：含**最小 tool 执行管线**（before/after tool hook + permission fence），足以驱动工具；ExecutionEnv/BashOperations clean-room 参照 。
- **M3 hook 泛化**：把 M2 的 tool hook 推广为完整生命周期 hook 基底（分发模式 + pre-step/request-error/prompt/llm-stream + scoped 注册）。
- **M4 Codemode** 依赖 M2 工具表 + 沙箱；**M7 插件隔离** 依赖 M3 scoped 注册 + M2 能力 seam 的 RPC 化。
- **集成就绪贯穿**：每个里程碑保持 headless C++ API + Pi-RPC 协议形状兼容 Steer，但不做接入工作。
- **权限模型（Round 11）**：仅 **Full Access / Sandbox** 两态，无通用 ACL/审批。M2 只做 Full Access（工具直接执行，无审批门控）；Sandbox 访问模式（OS 沙箱 + writable roots）延后到 M8。
- **工具实现（Round 11）**：定为 **C++ 移植自有仓库设计**（自有仓库源码，直接 port 算法，无 license 问题）；保持纯 C++ + 单一 quickjs-ng + 单一 libuv。hashline Edit 为主要移植量；Grep 可 shell-out `rg`；Bash 用 `sh -c` + 进程组 kill。**不静态链接 Rust**（避 QuickJS `JS_*` 符号冲突 + tokio↔libuv 桥 + 双异步运行时）。
- **已交付与延后（Round 15）**：M1（jsonl/fs 原语 + pi 持久化迁 JS）、M2（FS 全套 + hashline Edit CORE + Bash）已交付。**延后跟踪**：hashline 块操作 `PUT N*:`（需 tree-sitter）；Bash AbortSignal cancel；DAG 批调度 + per-file 锁 + tool hook（并入 M3）。

### 19.4 JS-first 提炼纪律

每个里程碑优先在 JS 把功能做出来；只有**被证明稳定且通用**的机制才下沉 C++ 成为原语。
持久化格式、agent 策略、provider 方言、扩展内容**永远在 JS**；引擎沉淀的是 IO / 沙箱 / hook / 工具 operations / 传输等不变机制。

### 19.5 M9+ 顺序、依赖与缓存横切（Round 23）

**执行序：M9 → M10 → M11 → M12 → M13 → M14 → M15 →（M16 可选）**。依赖关系：

- **M9 缓存地基先行**（负责人最高优先不变量）：usage/cache token 核算 + 稳定布局 + 命中率回归是后续一切上下文工作的**度量与护栏**。没有它，compaction/context_edit/系统提示装配无法证明「没破坏缓存」。
- **M10 会话保真先于 M12 compaction**：compaction 需落 `compaction` entry 并按其重建上下文，故 entry 词汇 + 重建（M10）是 compaction 策略（M12）的持久化基底。
- **M11 韧性先于 M12**：溢出**检测**（M11）供溢出**恢复**（M12 compact-and-retry）消费；重试/流恢复独立可先交付。
- **M13 控制流**依赖引擎 abort 原语；与 M12 大致独立，可并行委托（不同 worktree）。
- **M14 上下文卫生**依赖 M9 稳定布局 + M10 工具状态 entry；系统提示装配/工具 append-only delta 是缓存前缀永固的关键。
- **M15 生态**依赖 M14 工具装载机制（MCP 工具经 append-only delta 入表）。
- **M16 各项独立可选**，按负责人方向取舍，不阻塞主线。

**缓存横切验收（每个里程碑必守 §20）**：M9 建命中率回归基线；M10 resume 字节一致前缀；M11 重试重放字节一致；M12 compaction 后 cacheRead 恢复 + microcompact 不 churn；M13 steering 尾部追加；M14 system 头部稳定 + 工具 delta 保前缀；M15 MCP 工具 append-only 装载。**任何里程碑若命中率回归退化，视为破坏不变量，request changes。**

**Clean-Room 委托（AGENTS.md 隔离墙）**：M9+ 多为 Pi 衍生设计——主 agent（见过源码）把参考设计提炼为**原创抽象规格 brief**（契约/行为/验收，不含源码），subagent（未见源码）凭 brief 原创实现。引擎侧 C++ 机制（如 M9 usage 解析、M13 abort 原语）属本仓自有机制延伸，可由 clean subagent 实现；自有衍生（如调度）仍可直接 port。

**与既有延后项的关系**：HANDOFF §7 延后 stretch（hashline CUT/PASTE/3-way、Bash AbortSignal、request-error/system-prompt/llm-stream hook、compaction/branching/context_edit、engine:state 外部持久化）中——Bash AbortSignal 并入 M13；request-error/system-prompt/llm-stream hook 并入 M14；compaction/branching/context_edit 并入 M10/M12；hashline 高级 ops 与 engine:state 外部持久化仍独立延后（非本轮核心）。

### 19.6 M17+ 规划（Round 25，对齐 Pi 深度项）

> 负责人 Round 25 定调：**激进的、面向未来的、架构优先**；参考项目 license 友好，**不因 coding 成本决策**。
> 已定案：**A6 权限分级保持 Full/Sandbox 两态**（不动 AGENTS.md 原则）；**可组合插件架构维持现状**（不转 ）；
> **会话世代迁移不做**（只面向最新版本）；**request-series/freeze 不做**（对齐 Pi，现有「构造一次+字节一致重发」已守缓存）；
> **durable-log 对齐 Pi 即可**（M10 已达）。**B2 宿主耦合族延后到 Steer 集成**（terminal/lsp/skill/context 指令/team/jobs/workflow/goal/plan/schedule/checkpoint/browser/computer-use/office）。

| M | 目标 | 层 | 要点 | 缓存不变量 |
|---|---|---|---|---|
| **M17** ✅ | capability seam 三元组 + execution-world 收敛（架构旗舰） | 引擎 C++ | Definition/Provider/Consumer 形式化；fs/shell/subprocess/sandbox 收敛到一个可换 ExecutionWorld provider（local=现行为，remote 随 Steer）；seam 注册表 | 行为逐位不变（38 套绿） |
| **M18** ✅ | tokenMeter + toolResultPruner seam（倾向 ） | 业务 | 独立 replay token 计量（provider usage 权威+估算兜底）；model-free 剪枝 seam，与 M12 microcompact 合流 | 剪枝不动已缓存前缀 |
| **M19** ✅ | spill / artifact store（A2） | 业务+fs | 超 maxInlineTokens 全文落盘 + locator + 取回指引；spill_read 工具；存储失败保留原内联 | 内联截断+locator 稳定，全文在上下文外 |
| **M20** ✅ | 流式工具参数 JSON 修复（A1） | 业务 | 增量容错解析（闭合开括号/字符串、丢尾部垃圾）；malformed 不执行；叠加 M11 截断保护；**流式预览能力**（`previewToolArgs` + `ToolCallAccumulator.preview`，待消费者接线） | 工具参数属 assistant 内容，非前缀 |
| **M21** ✅ | 结构化输出（A3） | 业务+provider | ToolDef.outputSchema + structuredContent（不进模型上下文）；constrained sampling（response_format/json_schema） | response_format 请求参数，配置稳定即缓存稳定 |
| **M22** ✅ | 子代理变体（A4 宿主无关） | 业务 | history-seeded（继承父前缀共享缓存）/ background（task id + 完成通知经 M13 队列）/ messaging；worktree/跨进程随 B2 延后 | 子独立上下文；history-seeded 共享父前缀 |
| **M23** ✅ | MCP 深度（A5 宿主无关） | 业务 | resources（list/read）+ sampling（桥 engine:llm）；prompts/elicitation/OAuth 随 B2 延后 | MCP 工具走 M14-b append-only delta |
| **M24** ❌ 已移除 | todo 模型工具 + reminder（A7） | 业务 | Round 27 移除：专用工具路线（`todo_write` 整表替换落 entry + 尾部 reminder）整体下线，todo 改走会话虚拟路径（`--THINKING-TODO--` 句柄 → `<状态根>/todos/<sessionId>.json`，经 read/write/edit 操作），另行交付 | — |

**流式参数预览（M20 增补）**：`stream-json.ts` 的 `previewToolArgs(partial)` 与 `ToolCallAccumulator.preview(contentIndex)` 对**仍在累积**的参数串做最佳努力解析（复用 `repairPartialJson`，不可解析 → undefined；每次调用 O(len)，调用方按需/节流调用）。**纯能力，不参与执行决策**——执行只认收束后的 `parseToolArgs`；完整合法 JSON 上预览与收束解析一致。依赖评估：不引入外部 partial-json 依赖（本仓 `repairPartialJson` 已覆盖同类容错语义，且执行路径必须与它同一套判定）。**暂无 agent 事件接线**：宿主事件队列（`ThinkingChannel.h` 的 `FrameBuffer`）只合帧 text/thinking delta，其它事件逐条透传且背压时优先丢 delta——无消费方时逐 delta 发全量预览快照只付费无收益；待有消费者时再按「节流 + 按 contentIndex last-wins 合帧 + UI 归约」接线。

**顺序/依赖**：M17 seam 基础先行（M18/M19/M22 建于 seam）；M20/M21/M23 业务独立项可穿插。M17 引擎层与业务项不同层可并行。
**不做/延后**：A6 权限分级（保持两态）、世代迁移、request-series/freeze、可组合插件（维持现状）；B2 宿主耦合族待 Steer。

---

## 20. 前缀缓存不变量（硬约束，全程不可破坏）

> 负责人明令：**前缀缓存的高效与稳定全程不能被破坏**。本节把该要求落成可验收的架构约束。
> 设计参照 pi 的 cache_control 布局 + cache warming（clean-room 提炼，不抄源码）；参考实现仅观测核算、无断点注入，故布局以 pi 为蓝本。

### 20.1 原理

LLM 厂商（Anthropic `cache_control` / OpenAI prompt cache）缓存请求的**前缀**。命中要求前缀**逐字节稳定**。
缓存前缀 = `system` + `tools` + 已提交历史消息；新内容只追加在**尾部**。任何对前缀字节的 churn（重写/重排/合并/头部注入动态内容）都会使缓存失效 → 成本与首 token 延迟飙升。

### 20.2 稳定布局（M9 奠定，M14 完善）

请求体三段，前两段恒定、第三段 append-only：

1. **system**：命名 sections，**稳定顺序**；动态内容（日期/环境/运行时 reminder）**注入尾部 meta-user 消息，不进 system 头部**。
2. **tools**：**固定数组**，缓存断点打在**末位 tool**；工具增删**不改数组**，改用消息流里的 append-only `tool_addition`/`tool_removal` delta 表达（pi 设计：「缓存前缀在每次工具变更后存活」）。
3. **messages**：已提交历史 append-only；`cache_control` 断点打在**最后一条 user/system 消息的末块**，随历史前移，但**断点之前的前缀字节不变**。

**断点 placement**（provider 方言，JS）：system 末块 + 末位 tool + 最后 user/system 消息末块。retention 分级 short/long/none（long→1h TTL，模型支持时）。

### 20.3 各操作对前缀的义务

| 操作 | 义务 | 里程碑 |
|---|---|---|
| 正常 turn | 仅尾部追加；前缀字节不变 | M9 |
| 工具增删 | append-only delta，不动 tools 数组 | M14 |
| 系统提示装配 | sections 稳定序；动态内容入尾部 | M14 |
| retry / 流恢复 | **重放字节一致前缀**；流恢复从语义锚点重发，不重写已缓存前缀 | M11 |
| **流级重试边界** | 已提交输出后的可重试错误**不自动重放、不降级**（只影响「是否重放」，不改变重放时的字节一致性）；**溢出是明文例外**，仍走 compact-and-retry | 见下方「流级重试边界」段 |
| steering / follow-up | 用户消息**尾部追加**；仅在完整工具批后的模型请求边界 drain（绝不插在 tool_calls 与 results 之间） | M13 |
| abort | 不 churn 持久前缀；中断 turn 落盘前缀一致 | M13 |
| context_edit | **append-only**（targetId+replacement）；持久前缀字节不变，投影期应用 | M10 |
| **compaction** | **唯一被许可的前缀重写**：消息边界切、保留 keepRecentTokens；summary 请求 `cacheRetention=none` 不污染缓存；compaction 后重建稳定前缀（可选 warming） | M12 |
| microcompact | 清尾部旧工具结果，**不动已缓存前缀** | M12 |
| resume / fork | resume 重建**字节一致** wire 前缀（缓存可暖）；fork = 新会话新缓存 | M10 |
| 模型切换 | sanctioned 缓存重置（不同模型不同缓存键） | M15 |
| cache warming | TTL 90% 处刷新（≥10s 裕量）；仅当 `continuationProbability×missCost − warmCost ≥ 阈值`；重放 `maxTokens=1` 字节一致；**budget-based thinking 不可重放**（budget 由 max_tokens 推导会改缓存键，须 adaptive thinking） | M16 |

**流级重试边界（已提交输出后不重放）**。重试的前提是「重放无副作用」：一旦本次尝试已向用户流出内容，重放就不再是透明的。

- **已提交输出** = 本次尝试收到首个非空 `text_delta` / `thinking_delta` / `toolcall_delta`，或任一 `toolcall_start`（工具调用块一开，模型已选定调用，重放会换 id / 改内容）。`message_start` / `usage` / 空 delta 不算——尚无对用户可见的内容流出，此前的失败仍按 M11 分类重试（逐位不变）。
- **默认策略**：已提交输出后的错误（含 `errorType:"stream"` / `5xx` 等可重试类）**不自动重试、不切降级模型**（换模型重放同样会静默替换用户已见内容）：错误对象打 `streamedOutput: true` 标记、message 加 `STREAMED_OUTPUT_NOT_RETRIED` 前缀（原文案保留），以 `retry_suppressed` 观察事件留痕后上抛，走 fatal 路径（半截内容不落盘，与既有 fatal 行为一致）。
- **hook 可覆盖**：`agent/request-error` 的 payload 新增 `streamedOutput`，listener 返回 `{action:"retry"}` 即显式要求重放（仍受 `maxRetries` 约束）；`abort` / `throw` 不变。无 listener 时行为即默认策略。
- **溢出例外**：错误分类为 `overflow` 时**不受边界约束**，仍走 M12 compact-and-retry——compaction 改变的是上下文而非盲重放，且是溢出后唯一有意义的恢复路径（不压缩则必再溢出）。已提交输出后溢出的 case 仍保留 `streamedOutput` 标记并随 `context_overflow` 事件透出（`{message, streamedOutput}`），供观测/UI 辨识「半截内容已被压缩重放替换」。
- **子 agent 同语义**（`subagent.ts` 无 request-error hook / 降级面：只打标 + 不重试，收敛为 isError 结果）。
- **与「重放字节一致前缀」的关系**：边界只决定**是否**重放；一旦重放（未提交输出、或 hook 显式 retry），请求体仍逐字节一致（§20.3 不变量不受影响）。

**错误分类与业务码（§20.3）**。`classifyError` 的判定依赖三类事实：结构化 `errorType/httpStatus`、
`errorBody` 里的 provider 业务码（`PROVIDER_CODE_CLASS` 数据表）、文案正则兜底。**业务码中的
overflow/fatal 优先于 HTTP 状态**（例如 OpenAI `insufficient_quota` 即使 HTTP 429 也是 fatal 而非
retryable；`context_length_exceeded` 即使 HTTP 400 也是 overflow 走 compaction）；**retryable 业务码
是最后一道兜底**（状态、errorType、文案均未命中才生效）。表只收可核实的协议事实，未知码忽略。

### 20.4 核算与回归（硬验收）

- **Usage 全量**：`{input, output, cacheRead, cacheWrite, cacheWrite1h, cost?}`。引擎 3 wire 解析 `cache_read_input_tokens`/`cache_creation_input_tokens`(含 `ephemeral_1h_input_tokens`) 并透传（M9 机制）；核算/命中率/落盘在 JS。
- **命中率** ≈ `cacheRead / (cacheRead + input + cacheWrite)`；正常 turn 应 `cacheRead ≈ 前缀 tokens`。
- **回归测试**（mock SSE 服务器返回 cache token）：断言 ① 正常 N turn 高命中；② 工具增删/系统变更不 churn 前缀；③ compaction 后命中恢复；④ retry/steering 保持命中。**任何里程碑命中率回归退化 = 破坏不变量 → request changes。**
- **usage entry 落盘**（pi `usage` entry，kind 归因，不进 LLM 上下文）；成本核算可选。

### 20.5 引擎/业务切分

- **引擎（C++，机制）**：3 wire 解析 cache token → StreamEvent 全量 Usage 透传；传输重放字节一致（retry 由业务驱动，引擎只保证同一 body 重发）。
- **业务（JS，策略）**：稳定布局 + 断点注入 + 工具 delta + compaction/warming 策略 + 核算/命中率/回归。**厂商方言留 JS**（§15.7），缓存布局属 provider 方言，热更新可下发。

---

## 附：核心立场

**C++ 底座做"重"做"稳"，QuickJS 业务做"轻"做"快"，两者通过严格定义的 Promise 桥接和能力契约解耦。**
专家初稿的大方向正确，但在 Agent 长会话语义、流式背压、cancel 路径、热更新 drain 粒度上需要上述修正才能落地。

---

## 附录 A：参考项目（clean-room 参照，不拷贝源码）

| 项目 | 栈 | 借鉴点 |
|---|---|---|
| txiki.js | C + quickjs-ng + libuv + curl | 事件循环与 `JS_ExecutePendingJob` 结合、curl multi 与 libuv 句柄绑定、Promise 桥接 |
| AWS LLRT | Rust + quickjs-ng + Tokio | 冷启动（.qbc 加载）、零拷贝 Buffer、精简原生模块 |
| Microsoft CCF | C++ + QuickJS | 高并发宿主中 JSContext 隔离、内存限制、Job 系统驱动 async/await |
| quickjspp / quickjscpp | C++ header-only | RAII 封装模式（仅参考，不引入；异步场景支持不足） |
| pi（pi-mono） | TypeScript | agent 业务层解剖参照（见附录 C）；事件原语 + session JSONL 不变量 |
| 参考插件框架 | TypeScript | hook 分发模式、持久化后端契约、事件三分（见附录 D.1） |
| 参考 harness 实现 | Rust + QuickJS | ExecutionEnv/BashOperations seam、hashline Edit、ToolsPipe/Codemode（见附录 D.2） |

## 附录 B：设计演进日志（三轮讨论归纳）

本文已收敛以下讨论，原始记录不再单独保留：

- **Round 0（专家初稿）**：提出"重底座 + 轻胶水 + 纯异步编排"三层微内核、Share-Nothing Reactor、
  Promise 挂起 + 微任务排空、三级数据传递、`ICapabilityModule` 能力插件、字节码预编译 + 双缓冲热更新。
  方向采纳；针对 Agent 长会话语义提出 8 处修正（①冷启动 SLA ②per-worker MPSC ③cancel 路径
  ④Zero-Copy 所有权 + API 版本差异 ⑤中断时机 ⑥engine:llm ⑦Context 非池化 ⑧绑定库仅参考），
  并补齐 Session Manager、SSE 背压、drain 超时、懒解析 JSON、可观测贯穿、字节码安全边界。
- **Round 2（专家防坑补充）**：intrinsic 隐性依赖 + 固定基线、Rejection Tracker P0 标配、
  严禁栈深处 `JS_FreeContext`（延迟销毁）、simdjson FFI 摊销（DOM parse-once + 批量 extract）、
  热更新按版本隔离模块（注册表只增不减 → Worker 回收）。已纳入 §3.4 / §3.5 / §4 / §5.3 / §7.4。
- **Round 3（负责人确认）**：支持不可信第三方插件 → 混合两层隔离；核心单进程多 Worker（线程）+ 插件沙箱子进程池；
  LLM 三大 wire 适配器下沉 JS 业务层。见 §15。
- **Round 4**：调研 pi 与 Steer.app，确定工具链一致性与接入面（§16），收敛文档，实现 MVP。
- **Round 5**：vibe-coding-sdk.md 细化 LLM 分层（标准 3 wire 下沉 C++ SDK、厂商方言留 JS，§15.7 ADR）；
  纠正协议认知（Pi 原生 RPC，非 ACP，§16）；重述会话持久化边界（§15.9）。
- **Round 6**：会话持久化决策 A 落盘、面向 pi 会话格式（§15.9）；定义 MVP 完整能力规格（§18）。
- **Round 7**：交付 MVP（C++20、Anthropic Messages、LLM SDK + pi 持久化 + 会话 CLI + 真实 agent），三套测试全过（§17）。
- **Round 8**：CLI flags 配置 + 真实端点联调修正（stream:true / 空 delta marshaling / 孤儿消息合并），真实工具循环跑通（§17.7）。
- **Round 9**：研读参考项目；确立 JS-first 迭代提炼边界、Pi 事件/会话不变量、引擎预置工具原语；规划里程碑 M1–M8（§19 / 附录 D）。
- **Round 10**：澄清 v3 = Pi session schema 版本；M1 持久化重构获认可；工具提前（M2/M3 互换，执行序 M1→M2 工具→M3 hook）。
- **Round 11**：权限仅 Full/Sandbox（M2 Full Access，Sandbox 延后 M8）；工具实现定为 C++ 移植自有仓库设计（自有源码直接 port；避 QuickJS 符号冲突 + tokio 桥）。
- **Round 12**：AGENTS.md + 委托协作机制；M1 交付（engine:jsonl/fs 原语 + pi 持久化迁 JS），harness 升 C++23；启动 M2。
- **Round 13**：M2-a1/a2 交付（engine:fs 文件操作 + 工具框架 + FS tools，Normalize 词法归一根治）；放弃字节码、业务 TS→JS 形态一（§8.2），TS 管线委托中。
- **Round 14**：改双态——开发态 .js / 交付态字节码 .qbc（M6 补加载器 + 版本校验，仅可信第一方）；§8.2 / §7.3 / M6 更新。
- **Round 15**：M2 完整交付（FS 全套 + hashline Edit CORE + Bash）+ TS 管线；DAG 调度/per-file 锁/tool hook 并入 M3；启动 M3。
- **Round 16**：M3 完整交付（HookBus + 工具拦截 + 生命周期 hook + DAG 调度 + per-file 锁）；启动 M4（Codemode/ToolsPipe）。
- **Round 17**：M4 完整交付（Codemode 沙箱 + 工具桥 + sibling + TS 工具）；启动 M5（能力补全 + LLM 拓宽）。
- **Round 18**：M5 完整交付（net/crypto/json + OpenAI 两 wire）；启动 M6（字节码交付 / 多 Worker / 热更新）。
- **Round 19**：M6 完整交付（字节码 + 多 Worker + 热更新 + 回收）；启动 M7（第三方插件隔离）。
- **Round 20**：M7-a 交付（子进程 + RPC + manifest + 崩溃遏制）；续 M7-b OS 沙箱 / M7-c 插件 SDK。
- **Round 21**：M7 完整交付（隔离 + RPC + manifest + OS 沙箱 + SDK + 集成）；启动 M8（可观测 + 加固 + Sandbox，最终）。
- **Round 22**：M8 完整交付（OTel 可观测 + Sandbox 访问 + 加固 + sanitizer）。**M1–M8 全部完成**。
- **Round 23**：Pi harness 核心差距梳理（机制底座局部领先；策略内核差距：loop 韧性/上下文管理/会话保真/生态）；拆解 M9–M16（缓存地基先行）；前缀缓存硬不变量（§20）；Clean-Room 隔离墙（主 agent 设计侧见过源码不实现，subagent 实现侧未见源码原创编码）。
- **Round 24**：**M9–M16 全部交付**（Clean-Room 委托：主 agent 产原创规格 brief，clean subagent 实现，照单验收 squash 进 main）。M9 缓存地基+usage（3a59b4d/d6e2114）、M10 会话保真（70c2764）、M11 韧性（5ecad1e）、M12 上下文管理（8259bf3）、M13 控制流（9b82658/dd69ba6）、M14 上下文卫生（11a3e56/de8d290）、M15 生态（dbe0dcc/2b46080/a0529b1）、M16 stretch（0efab9a/127c62b/cd71d46/18789d3）。ctest **38/38** + ASan/UBSan/TSan 绿；前缀缓存不变量全程未破坏（cache_stability/warming/prompt/subagent 回归守门）。M16 四项全交付：cache warming（0efab9a）/子代理委派（127c62b）/多模态（cd71d46）/durable 任务图（18789d3）；多模态像素 resize 延后（host-provided，无新原生依赖）。
- **Round 26**：**M17–M24 全部交付**（负责人定调：激进·面向未来·架构优先，不因 coding 成本决策；A6 权限保持 Full/Sandbox，可组合插件维持现状，世代迁移/request-series 不做，B2 宿主耦合族延后 Steer）。M17 seam 三元组+ExecutionWorld 收敛（bba69f3）/M18 tokenMeter+pruner（a0a17d5）/M19 spill（d13bd1d）/M20 JSON 修复（d77792c）/M21 结构化输出（a2a2b1e）/M22 子代理变体（6ecbcca）/M23 MCP 深度（fcdb722）/M24 todo（c07c778）。ctest **51/51**；前缀缓存不变量全程未破坏。
- **Round 27**：**M24 移除**——todo 专用工具路线（`todo_write` + custom entry 持久化 + 尾部 reminder）整体下线：harness 侧删 `todo.ts`/`tools/todo.ts` 与两套自测、`agent.ts` 的 reminder 注入点、`reminders.ts` 的 `<todo-list>` meta 前缀、`prompt.ts` 的工具摘要；Steer 侧同步删 `TodoCard` 与转录归约器的 todo 泳道/快照行。决策：todo 不再作为专用工具，改走**会话虚拟路径**——`--THINKING-TODO--` 句柄映射真实文件 `<状态根>/todos/<sessionId>.json`，经 read/write/edit 操作；harness 仅对句柄写入做 schema 校验，真实路径刻意不校验（逃生口：允许、不提倡、不告知），另行交付。ctest **69/69**（monorepo 根构建 thinking 块；main 71 → 69）。

## 附录 C：pi agent 业务层解剖参照（clean-room）

来源：`~/projects/github/pi`（pi-mono，`@earendil-works/*`）。官方解剖文档：`packages/coding-agent/docs/how-pi-works.md`。
pi 的 harness/业务切分与本方案同构，业务层设计直接参照：

- **机制 vs 策略**：`packages/agent`（loop/queues/hooks/events，provider 无关）vs 上层（tools/sessions/compaction/UI）。
  对应本方案 C++ 机制层 vs JS 业务层。agent 不依赖 pi-ai catalog，仅接收注入的 `StreamFn`。
- **小类型契约 + 永不抛异常**：每个边界是小契约（`StreamFn` / `AgentEvent` / `AgentTool` / `ToolDefinition` / `ExtensionEvent`），
  失败编码进流（error 事件）而非 throw。本方案 `engine:*` 与 Chunk 模型照此设计。
- **AgentEvent 协议**（`packages/agent/src/types.ts`）：agent_start/agent_end、turn_start/turn_end、
  message_start/update/end、tool_execution_start/update/end。MVP demo 的 `emit` 即此形状。
- **归一化流式事件**（`packages/ai/src/types.ts` `AssistantMessageEvent`）：start/text_delta/thinking_delta/
  toolcall_delta/done/error。三大 wire 适配器（anthropic-messages / openai-completions / openai-responses）
  编译到同一词汇——印证 §15.7 的 JS 适配器 + 统一 Chunk 设计。
- **会话即状态**：append-only JSONL 会话树（id/parentId），system message 携带 prompt/tool 增量，
  compaction 以 summary entry 替换前缀；分支/fork/resume 天然支持。本方案 Session 持久化可参照。
- **steering/cancel**：steer/followUp 队列 + 每 run 一个 AbortController，signal 贯穿 loop/streamFn/tools。
  对应本方案 cancel 路径（§3.2）。
- **扩展机制**：TS 模块 `default-export (pi: ExtensionAPI) => void`，~40 事件的 `on()` + registerTool/Provider/…，
  UI 是接口（`ExtensionUIContext`）故可 headless over RPC。对应本方案第三方插件 SDK（§15.6）。
- **嵌入面**：SDK 进程内（`createAgentSession`）/ RPC 子进程（JSONL stdin/stdout）/ print / durable server。
  RPC 模式即本方案 sidecar 接入 Steer 的蓝本（§16.2）。

关键文件：`agent/src/{agent-loop,agent,types}.ts`；`ai/src/{types.ts, api/*.ts}`；
`coding-agent/src/core/{session-manager, agent-session, extensions/*, tools/*}`；`modes/rpc/*`；`docs/{sdk,rpc,how-pi-works}.md`。

## 附录 D：参考设计要点（clean-room 实现参照）

### D.1 hook 与持久化

- **hook 分发模式**：`emit`（观察）/ `waterfall`（环绕中间件，listener 收 `(...args, next)`，`next()` 委托，不调 `next` 即短路）/ `serial`（顺序 await）/ `bail`（首个否决短路）。**waterfall 是最通用拦截原语**。
- **生命周期 hook**：`agent/created`(serial)、`agent/pre-step`(waterfall：accept/rewrite/reject)、`agent/request-error`(waterfall：retry)、`agent/turn-stopping`(serial)、`tools/pre-execute`(waterfall：allow/deny/cancel/ask)、`tools/post-execute`(waterfall)、`system-prompt/assemble`(waterfall)、`llm/stream`(waterfall)。
- **持久化后端契约**：`create(header)` / `open(id, read|write)` / `stat` / `list`；handle `read(offset)` / `append(batch)` / `flush` / `close`。**flush 是唯一崩溃持久屏障**。格式版本单调整数 + `ignorable` fail-closed 信封；compaction 用 surface replace（seq 范围）而非树节点。后端可插拔（JSONL / SQLite 同契约）。
- **事件三分**：durable session events（落盘事实）/ live agent events（进程内协调）/ capability events（能力 seam）。

### D.2 工具 operations

- **ExecutionEnv seam**：`cwd / absolute_path / read_file(offset,limit) / write_file / exists / file_info / list_dir / create_dir / remove / exec / exec_at`。host 可供给实现（默认 TokioExecutionEnv）。
- **BashOperations seam**：`exec(command, cwd, timeout, signal, on_data)`；默认 `sh -c` + `process_group(0)`，`kill(-pgid)` 整树，timeout/cancel/exit 三路竞争 + Drop guard。
- **Read**：编号行 `N:TEXT` + `[path#tag]` 快照指纹（xxh32）；**Edit**：hashline patch（对齐 oh-my-pi：`PUT N.=M:` / `PUT <N:` / `PUT >N:` / `CUT` / 寄存器 / `MV` / `REM` + 行号锚定 original + tag 校验 + seen-line 守卫 + stale Recovery + 响应即新行号编号行，全有或全无）；**Write**：`[path#tag]` 头 + Authored 快照；**Grep**：按文件分组头（可作 Edit 锚头）。
- **Ls/Grep/Glob** 只读免审批；Grep 内置 ripgrep 引擎尊重 gitignore。
- **工具 hints**：`is_read_only / requires_approval / mutates_through_fs_paths / execution_mode(Parallel|Sequential)`；批调度 **DAG**（共享路径串行，Sequential 与所有冲突）；per-file mutation 锁；fs fence（writable roots）。
- **ToolsPipe/Codemode**：QuickJS 沙箱脚本唯一能力 `tools.<name>(args)`，**嵌套结果不进模型上下文**，仅 `text()/return` 返回；prelude：`tools/text/console/image/store/load/ALL_TOOLS/describeTool`；无 timer/fetch/fs/process。加固：每次 fresh runtime、mem 256MiB / stack 1MiB、interrupt、hang 检测（空 job 队列无 pending tool）、并发上限。

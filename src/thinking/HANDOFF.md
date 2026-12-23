# HANDOFF — thinking.js（上下文压缩物料）

> 用途：上下文压缩后据此恢复工作状态。最后更新 2026-12-01。
> 权威设计文档：[architecture.md](./architecture.md)（§19 里程碑、附录 C pi 解剖、附录 D / 参照）。
> 协作约定：[AGENTS.md](./AGENTS.md)。

## 1. 项目与目标状态

- **thinking.js** = C++20/23 harness runtime engine（机制底座）+ QuickJS（quickjs-ng v0.18.0）可插拔 agent 业务（TS 策略层）。
- 目标宿主：`~/projects/dspo/Steer.app`（Qt6.8/C++ 桌面应用）。**integration-ready 但接入 Steer 本身不是本仓任务**。
- **目标 `/goal 交付 M1~M8` 与 `/goal 交付 M9~M16` 均已全部完成**。main 含 Round 27（M24 移除，见 §6），工作树干净，无未回收 worktree。
- 验证：`ctest` **69/69**（monorepo 根构建 thinking 块）+ `bun run typecheck` 干净 + ASan/UBSan/TSan 绿 + 示例 agent 端到端跑通。
- **M9–M16 已交付（Round 24）**：据 Pi harness 核心差距拆解并交付（architecture.md §19.2/§19.5）。**前缀缓存高效+稳定 = 全程硬不变量**（§20）全程未破坏（cache_stability/warming/prompt/subagent 回归守门）。**Clean-Room 隔离墙**（AGENTS.md）：主 agent 见过 Pi 源码→只产抽象规格 brief、不实现；subagent 未见源码→原创实现；自有 port 例外不变。
- **M16 四项全交付**：cache warming / 子代理委派 / 多模态 / durable 任务图。
- **M17–M24 全交付（Round 26）**：seam 三元组+ExecutionWorld（M17）/tokenMeter+pruner（M18）/spill（M19）/JSON 修复（M20）/结构化输出（M21）/子代理变体（M22）/MCP 深度（M23）/todo（M24）。**M24 todo 已于 Round 27 移除**：专用工具路线废弃，todo 改走会话虚拟路径（`--THINKING-TODO--` 句柄 → `<状态根>/todos/<sessionId>.json`），另行交付。**延后**：多模态像素 resize、B2 宿主耦合族（terminal/lsp/skill/team/jobs/workflow/goal/plan/schedule 等，待 Steer 集成）。

## 2. 架构第一性原理（不可违背）

- **引擎（C++）= 稳定机制原语**（IO/沙箱/hook/工具 operations/传输/事件分发）；**业务（TS）= 易变策略**（agent loop/工具定义/持久化格式/provider 方言/扩展）。
- 边界**迭代提炼**：JS 先做，证明稳定通用再下沉 C++。
- **持久化业务在 JS**：引擎只给 `engine:jsonl`/`engine:fs` 原语；pi 格式由 `business/src/session.ts` 定义。
- **不变量**：Pi `AgentEvent`/`AssistantMessageEvent` 事件词汇 + Pi session schema **v3**（JSONL 树）。
- **权限仅 Full Access / Sandbox 两态**，无通用 ACL。
- **插件 = 不可信**：子进程隔离 + 能力 RPC + manifest 核心强制 + 源码加载（禁字节码）。第一方业务才用字节码。
- 参照仓库（clean-room 移植，** 是自有仓库可直接 port**）：`~/projects/github/pi`、`~/projects/github/`、`~/projects/dspo/`。

## 3. 构建 / 测试 / 运行

```bash
bun install                                              # TS 构建依赖（esbuild/typescript）
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Debug \
  -DCMAKE_TOOLCHAIN_FILE=$VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake
# quickjs-ng 走 FetchContent；libuv/simdjson/xxhash/curl 走 vcpkg 清单
cmake --build build                                      # 自动 esbuild TS→business/*.js
# target 名辨析：`harness` 是静态库 target；CLI 可执行 target 是 `harness_cli`（OUTPUT_NAME `harness`）。
# 只重建 CLI 用 `cmake --build build --target harness_cli`（`--target harness` 只出 libharness.a）。
# monorepo 根构建时产物在 <repo>/build/src/thinking/harness；tests/*.py 经 tests/_harness_bin.py 定位
# （HARNESS_BIN 优先，否则按上述路径探测，找不到给出构建命令而非 FileNotFoundError）。
(cd build && ctest --output-on-failure)                  # 69 套（monorepo 根构建的 thinking 块；名单见 CMakeLists.txt add_test）
bun run typecheck                                        # tsc --noEmit
./build/harness run business/demo_agent.js               # 示例 agent（仅 engine:runtime，无需 LLM）；cwd=src/thinking（business/*.js 在源码树）。独立构建时二进制是 ./build/harness，monorepo 根构建时是 <repo>/build/src/thinking/harness
```

CLI 子命令：`run <script>` / `new --cwd D` / `prompt <sid> <text>` / `resume <sid> [text]` / `list`。
LLM flags：`--wire-api anthropic-messages|openai-completions|openai-responses --endpoint URL --apikey K --model M --reasoning-effort low|medium|high`（env 回退 ANTHROPIC_*）。
其他 flags：`--workers N`（多 Worker）`--plugins <manifests>` `--access-mode full-access|sandbox --writable-roots <list>` `--config k=v`（run）。
CMake 开关：`-DHARNESS_DELIVERY=ON`（业务 .js→.qbc 字节码）`-DHARNESS_HARDENING=ON`（默认）`-DHARNESS_SANITIZERS=asan|ubsan|tsan`。
环境变量：`HARNESS_OTEL_FILE`（OTLP 导出）`HARNESS_PLUGIN_HOST`（插件宿主路径）`HARNESS_SESSIONS`（会话目录）。

## 4. 代码地图

**C++ 引擎 `src/harness/`**（~13k 行）：
- `harness.h`/`engine.cpp`/`worker.cpp`/`worker_pool.cpp` — Engine/Session/Worker/Pool（Share-Nothing Reactor，FNV 亲和，跨线程 MPSC，热更新 generation 门控）。
- `capabilities.cpp` — engine:runtime（emit/log/traceId/now/sleep/setTimeout/exit/print）。
- `io/` — jsonl（flock 并发追加）+ fs（ExecutionEnv 文件操作）。
- `llm/` — sse_parser + anthropic/openai 适配器（统一 StreamEvent）+ llm_module（wire 选择，后台 curl + Promise）。
- `edit/` — hashline（XXH32 tag + SWAP/DEL/INS + 回前向应用 + stale 拒绝）。
- `process/` — shell exec（setsid 进程组 kill/timeout/reap + Sandbox seatbelt/landlock）。
- `codemode/` — 隔离沙箱 + 跨运行时工具桥（CallQueue/ResultQueue）。
- `net/`/`crypto/`/`json/` — fetch+sse / CommonCrypto / simdjson DOM。
- `plugin/` — plugin_manager（子进程+RPC+manifest+崩溃遏制）+ sandbox（rlimit/seatbelt/seccomp）+ plugin_module（engine:plugin）。
- `obs/` — tracing+metrics+OTLP。
- `bytecode.h`/`module_path.h` — QBC1 容器 + 模块路径归一。
- `tools/plugin_host.cpp` — 不可信插件宿主进程；`tools/qbc_compile.cpp` — 字节码编译器。

**TS 业务 `business/src/`**（~2.7k 行，esbuild→business/*.js，gitignore）：
- `agent.ts`（loop）/`agent_hooks.ts`/`hooks.ts`（HookBus）/`scheduler.ts`（DAG）/`session.ts`（pi 格式）/`session_cli.ts`/`tools.ts`（框架）/`tools/{fs,bash,codemode}.ts`/`plugins.ts`/`plugin-sdk.ts`/`sandbox.ts`/`providers/openai.ts`。
- `engine.d.ts` — engine:* 类型契约。

**engine:* 模块（13）**：runtime/state/jsonl/fs/edit/llm/net/crypto/json/process/codemode/plugin/obs。

**测试 `tests/`（88 文件）**：69 个 ctest 注册（acceptance / llm_parse / 三 wire 解析 / seam / plugin / MCP / subagent / cache_stability / compaction / *_e2e 等，名单见 CMakeLists.txt add_test）。e2e_test.py 内嵌 mock Anthropic/OpenAI SSE 服务器（无需真实 key）。

## 5. 协作机制（继续工作时遵循）

- 主 agent 拆解 → 委托 subagent（独立 worktree `../thinking.js.worktrees/<topic>` + `feat/<topic>` 分支，详尽 brief）。
- 照单验收（ctest/typecheck/代码品味/泄漏/残留进程）→ squash merge 进 main → 回收 worktree+分支。
- 分支同步：dev→main 用 squash；main→dev 用 rebase。
- 后台任务定时探测防停滞（曾有 M7-a subagent 停滞，接手补完）。
- 代码品味：modern-cpp skill（RAII/smart ptr/std::expected/span/format/scoped_lock；QuickJS C API 裸指针须 RAII 封装）。

## 6. 里程碑提交（main，squash）

M1-a `1cc68e4` / M1-b `9c14f55` / M2-a1 `c1810ce` / M2-a2 `b51dad1` / TS管线 `3c32cad` / M2-b `d186da7` / M2-c `d9bee2e` / M3-a `c4f4d5b` / M3-b1 `f46e1a8` / M3-b2 `d4b045a` / M4-a `b9715bc` / M4-b `d0deb2f` / M4-c `f21a555` / M5-a `0986707` / M5-b `86f541a` / M6-a `ed21072` / M6-b `1ca6395` / M6-c `3ef58c4` / M7-a `7624897` / M7-b `fce2364` / M7-c `d10f9d6` / M8-a `2b6e61a` / M8-b `740399d` / docs `b769619`。

**M9–M16（Round 24，Clean-Room 委托）**：规划 `41c1cf3` / M9-a `3a59b4d` / M9-b `d6e2114` / M10 `70c2764` / M11 `5ecad1e` / M12 `8259bf3` / M13-a `9b82658` / M13-b `dd69ba6` / M14-a `11a3e56` / M14-b `de8d290` / M15-a `dbe0dcc` / M15-b `2b46080` / M15-c `a0529b1` / M16-a `0efab9a` / M16-b `127c62b` / M16-c `cd71d46` / M16-d `18789d3`。

**M17–M24（Round 26）**：规划 `f976193` / M17 `bba69f3` / M18 `a0a17d5` / M19 `d13bd1d` / M20 `d77792c` / M21 `a2a2b1e` / M22 `6ecbcca` / M23 `fcdb722` / M24 `c07c778`。

## 7. 已知边界 / 延后项

- **Linux 路径**（seccomp/landlock）编译守卫但本机 macOS 未运行时实证 → 留 Linux CI。
- **macOS RLIMIT_AS** 系统拒绝（EINVAL），如实 applied=false；内存兜底经 JS 限额。
- 延后 stretch：hashline CUT/PASTE/BLK/REM/MV/3-way 恢复 + seen-line gate；engine:state 外部持久化；**多模态像素 resize**（host-provided，无新原生依赖）。
- **已交付（原延后项）**：Bash AbortSignal cancel（M13）；request-error/system-prompt/llm-stream hook（M14）；compaction/branching/context_edit（M10/M12）；MCP/provider 路由降级（M15）；子代理委派/多模态/cache warming（M16）。
- macOS Bash 沙箱用 `sandbox-exec -p`（非 sandbox_init，因多线程 fork 安全）；缺 sandbox-exec → fail-closed。

## 8. 踩过的坑（避免重犯）

- quickjs-ng v0.18：`InternalError` 全 uncatchable（用 PlainError/TypeError/ReferenceError）；`JS_IsError(val)` 无 ctx 参；无 `JS_VALUE_GET_INT64`（用 `JS_ToInt64`）；`JS_NewPromiseCapability` 的 resolving_funcs 是 owned 引用（接管勿 Dup）；省略 `JS_AddIntrinsicEval` 会禁掉引擎自身 JS_Eval（须装 + 中和全局 eval）；loaded_modules 在 JSContext（每会话）。
- macOS：`posix_spawn` 子端 fd 设了 CLOEXEC 会致 dup2 出的 IPC fd exec 后失效（清子端 CLOEXEC）；`send(MSG_NOSIGNAL)` 被拒（用 write + SIGPIPE ignore）；std::thread 默认 512KiB 栈 < quickjs 1MiB guard（用 8MiB pthread 栈 + JS_UpdateStackTop）；/tmp→/private/tmp symlink（路径测试用 weakly_canonical）。
- 模块 Normalize 须 lexically_normal（否则同模块多实例，注册表分裂）。
- 多运行时：JSClassID 由每 runtime 的 RuntimeClassIds 表分配（绑定 JS runtime opaque；每个 runtime 注册自己的 class_def，runtime 释放时回收）。
- **M9–M16 新坑**：quickjs-ng 无 `JS_ThrowError`（用 `JS_NewError` 构造 catchable Error，AbortError name）；AbortSignal 监听器若存 C++ native owned 引用且闭包捕获 controller→GC 不可追踪环泄漏（存 signal 的 GC 可追踪内部属性 `__abortListeners`，finalizer 只删 C++ 句柄）；getter 注册用 `JS_CFUNC_generic`（避 `-Wcast-function-type-mismatch`）；spawn Kill 与 reap 须串行化（exit_mu）避「reap 后 pid 复用再 kill」错杀；`Session::DecPending` 须 tearing_down 守卫（JS_FreeContext 内 finalizer 不再入队销毁 lambda，避 UAF）；fatal 退出码须单一出口 `exit(failed?1:0)`（勿 exit(1) 后被 exit(0) 覆盖）。

## 9. 下一步候选（非本仓必做）

- **todo 改走会话虚拟路径（Round 27 决策，待交付）**：`--THINKING-TODO--` 句柄 → 真实文件 `<状态根>/todos/<sessionId>.json`，经 read/write/edit 操作；harness 仅对句柄写入做 schema 校验，真实路径刻意不校验（逃生口：允许、不提倡、不告知）；提示词只教句柄，不告知路径与校验。
- **M9–M16 已交付**（见 architecture.md §19.2/§19.5/§20，§6 提交链）。剩余候选：多模态像素 resize、hashline 高级 ops、engine:state 外部持久化（均延后，非核心）。
- 接入 Steer.app：Pi-RPC sidecar 门面（stdio 行协议：路由信封 /sessions/<id> + Pi RPC 信纸 + _zu 扩展）或进程内 C++ 嵌入。
- 补延后 stretch 项（见 §7）。
- Linux CI 实证 seccomp/landlock + ASan detect_leaks。

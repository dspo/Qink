# thinking.js — Harness Runtime Engine

C++20 harness runtime engine（机制底座）+ QuickJS 可插拔 agent 业务（策略层）。
面向 `dspo/Steer.app` 集成开发（integration-ready：headless C++ API + Pi-RPC 协议形状兼容），
但**集成到 Steer 本身不是本仓任务**。架构与迭代里程碑见 [architecture.md](./architecture.md)（§19 M1–M8 已交付，M9+ 规划；§20 前缀缓存不变量）。

## 技术红线

- 所用技术栈皆为免费商用授权，不可触碰 License 红线；禁止引入 GPL v3 传染性风险（核心依赖 quickjs-ng / libuv / simdjson / libcurl 皆 MIT/BSD 系）。
- 不得抄袭第三方开源项目、不得逆向闭源/商业项目后抄袭。对第三方参考采取 Clean Room 方式协作。
- **参考仓库分级**：
  - `pi`（`~/projects/github/pi`）：**license 友好，可大量学习其设计与代码**，但编码必须走下方 **Clean-Room 隔离墙**。
  - **例外**：`dspo/` 为本团队自研自有仓库，移植/借鉴其代码不受 clean-room 约束（工具原语 C++ 移植设计已获授权）。

### Clean-Room 隔离墙（Pi 衍生编码的硬约束）

经典「中国墙」分工，**设计侧与实现侧分离**：

- **主 agent = 设计侧（见过参考源码）**：可阅读 Pi 源码以提炼设计，但**只产出抽象规格 / 契约 brief，不动手写实现代码**。brief 用自有语言描述「做什么 / 契约 / 行为 / 验收」，**不得粘贴或逐行转写参考源码**；功能级描述允许，表达必须原创。
- **subagent = 实现侧（从未见过参考源码）**：只凭主 agent 的 brief 编码，**不得阅读 / 检索 / 接触 Pi 的任何源码**（brief 中也不得含其源码）。实现代码须为原创。
- **验收**：主 agent 照单验收 subagent 的原创实现（完整性/正确性/安全/整洁/品味）。**衍生代码的小瑕疵也交回 clean subagent 修**，主 agent 不亲自下手实现，以免污染隔离墙。
- **自有仓库例外不变**：自有仓库可直接 port，主 agent 与 subagent 均可编码。
- 非衍生工作（本仓自有引擎修复、自有仓库 port、纯文档）不受此墙限制。

## 技术偏好

- 喜新厌旧：对工具链、类库偏好最新稳定版，选取依赖时尽量选社区高度认可的、稳定的，厌恶小众的、野鸡库；尽量选最新稳定版，厌恶落后版/预览版/nightly。应不定时更新工具链、类库版本。
- 架构优先：考虑技术方案时优先考虑架构的正确、优雅、稳健、可拓展，而不是实施成本。在 vibe coding 时代，实施成本是最小的，而技术债是昂贵的。一旦发现架构缺陷或阻塞，可随时重新设计架构，并及时向 User 提出。

## 引擎/业务边界（本项目第一性原理）

- **引擎（C++）= 稳定机制原语**（IO / 沙箱 / hook / 工具 operations / 传输 / 事件分发）；**业务（JS）= 易变策略**（agent loop / 工具定义 / 持久化格式 / provider 方言 / 扩展）。
- 边界靠**迭代提炼**：JS 先做，证明稳定通用再下沉 C++；不 upfront 定死引擎能力清单。
- **持久化业务在 JS**：引擎只给 JSONL / 并发追加 / flush 等原语；pi 风格由 JS 定义。
- **不变量**：Pi `AgentEvent` / `AssistantMessageEvent` 事件词汇 + Pi session schema **v3**（JSONL 承载，id/parentId 树）。钉死细节，缩小设计面。
- **前缀缓存高效 + 稳定 = 不可破坏的硬不变量**（负责人明令，全程贯穿）：请求布局须「稳定前缀（system + tools + 已提交历史）+ append-only 尾部」；工具增删走 append-only delta 不动 tools 数组；动态内容注入尾部而非前缀头部；compaction 是唯一被许可的前缀重写。每个触碰上下文/消息/系统提示/工具的里程碑，**cacheRead/cacheWrite 核算 + 命中率回归**是硬验收。详见 architecture.md §20。
- 权限仅 **Full Access / Sandbox** 两态，无通用 ACL；前期 Full Access（无审批），Sandbox 延后。

## Agent 工作约定

- **编码前必须先读 `.agents/skills/`**（modern-cpp 等），理解推荐做法。交付代码必须完全符合 Skills 最佳实践。如已读了则不必重复读。
- **先回应再动手**：只约束可见回复——每一轮开始后，第一次写操作前用一句话说明理解与打算，说完就继续，不等确认。
- **不做意图声明与免责复述**：上面那句话一轮只说一次，不得在每个工具调用前各说一遍，也不要写进思考里。禁止「我需要先理解你的目标和已有信息」「不臆测、不冒进、不草率回答」这类开场宣誓——思考第一句直接进入本轮要查的具体事实或要跑的具体命令。
- **subagent 任务以 10–60 分钟为宜**：太小自己顺手做掉（交接上下文反而浪费），太大不可控——明确边界、拆分阶段委派。
- **subagent 的工作必须评审验收**：必要时要求返工；小瑕疵自己接手随手修掉——**但 Clean-Room 衍生代码（Pi 衍生）的瑕疵须交回 clean subagent 修**，主 agent 不亲自实现（见隔离墙）；自有引擎修复不受限。
- **后台任务（Bash、Subagents 等）必须定时探测状态或限制最大期限**，避免后台卡死、失控而不知。
- 测试 headless，不弹窗（本工程无 GUI）。给用户相关路径时用绝对路径。

## 代码品味（统一要求，验收据此）

- **C++20/23 现代惯用法**（见 modern-cpp skill）：RAII + smart pointers 表所有权，裸指针仅非拥有观察；`std::span` 替指针+长度；`std::format`/`std::print` 替 `printf`；`std::expected` 替错误码+出参；`std::variant` 替 `union`；`enum class`；`std::scoped_lock` 替手动 lock/unlock；`std::jthread` 替 `std::thread`；`constexpr`；`[[nodiscard]]`；声明即初始化。
- QuickJS / libuv **C API 互操作**处的裸指针/手动引用计数属 C ABI 必需，须以 RAII 封装（如 `JsValue`）+ 明确所有权注释；跨边界引用计数（`JS_DupValue`/`JS_FreeValue`、owned vs borrowed）必须清晰。
- **编译硬ening**：`-Wall -Wextra -Wpedantic -Werror`；CI 跑 ASan + UBSan（并发加 TSan）。
- 注释密度 / 命名 / 惯用法与 surrounding 代码一致；中文注释可。
- **不留泄漏**：`JS_FreeRuntime` 的 `gc_obj_list` 断言为硬验收；事件/流/定时器生命周期明确。

## 集成协作约定（主 agent ↔ subagent）

- **主 agent 负责拆解任务**，委托 subagent 并行/有序交付编码任务；为 subagent 备好 git worktree + branch。
- **委托提示词须详尽无歧义**：需求、方案、编码重点、验收边界、worktree 绝对路径、构建/测试命令，以期 subagent 交付收敛于期望。
- **以 PR 为目标的编码必须在独立 git worktree 中进行**。惯例：`PWD=$(pwd) git worktree add $PWD.worktrees/<topic> -b feat/<topic> main`；合并后主动回收对应 branch + worktree。
- **分支同步方向**：开发分支进入 main 用 **squash merge**（`git merge --squash <dev>` 再 commit）；main 进入开发分支用 **rebase**（`git rebase main`，**不用 merge**）——保持开发分支线性历史，squash 进 main 时才干净。
- **主 agent 照单验收**：完整性、正确性、安全性、整洁性 + 代码品味 + **前缀缓存不变量**。不符合要求的要求返工；小瑕疵接手修掉（Clean-Room 衍生代码交回 clean subagent）。**勿以善小而不为，勿以恶小而为之**。
- **Clean-Room 委托纪律**：给 subagent 的 brief 只含抽象规格/契约/验收，**不含 Pi 源码**；明确告知 subagent **不得阅读/检索这些参考仓库**。主 agent 负责把参考设计提炼为原创规格（设计侧），subagent 原创实现（实现侧）。
- **review 必须给结论**：明确三选一——`approve` / `approve with changes`（解决问题后自主合并）/ `request changes`（必须修掉等复审，不可自行合并）。
- **推进合并要处理所有问题**：nit 级也要处理；合并前 `ctest` 必须绿。
- **不留 follow-up**：不要丢给下一个 PR 或等用户跟踪——follow-up 当场处理，要么附进当前 PR，要么立即主动开 follower-up。
- 解冲突时必须充分理解并尊重冲突双方意图。

## 构建与测试

- CMake ≥ 3.24 + Ninja，C++20；quickjs-ng 由 FetchContent pinned（v0.18.0），
  libuv / simdjson / xxhash / curl 走 vcpkg 清单（宿主 `vcpkg.json` 的
  builtin-baseline + overrides，见宿主 `docs/dependency-management.md`）。
- 独立构建同样要求 vcpkg 工具链：
  `cmake -S . -B build -G Ninja -DCMAKE_TOOLCHAIN_FILE=$VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake && cmake --build build && (cd build && ctest --output-on-failure)`。
- `build/` 与 `sessions/` 已 gitignore。
- 验收三套：`acceptance`（内核）/ `llm_parse`（wire 解析）/ `e2e`（mock Anthropic SSE 全链路，无需真实 key）。

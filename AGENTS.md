这是一个基于 QML / Qt Quick / Qt WebEngine 的跨端桌面应用。目标支持 macOS, Linux, Windows 11 三大主流桌面一致性表现。

## 技术红线

- 本项目所用技术栈皆为免费商用授权，不可触碰 License 红线。尤其是注意 Qt 生态合规性，禁止引入 GPL v3 传染性风险。
- 不得抄袭开源项目、不得逆向闭源项目和商业项目后抄袭。
- **吸纳纪律**（四类，界限按此判定，不必再向 User 确认）：
  - 对免费商用资源，如 icon、字体，可以直接使用。但不可滥用滥取。对于大面积使用的，应当在 readme 等文档中致意。
  - 对免费商用代码依赖，可规范依赖或 vendor，尽量走包管理器而非 vendor。
  - 对免费商用且 license 允许拷贝的代码，非直接拷贝不可的，须在相关目录中注明 readme 和 license 以及代码原作者和出处。
  - 对其他代码，可以走 Clean Room 方式吸纳，但要求读过源码的不能编码，编码的不能见过源码。只能学习借鉴其设计思路、解决方案、关键细节，绝不可大面积抄袭代码。

## 技术偏好

- 喜新厌旧：对工具链、类库偏好最新稳定版，选取依赖时，应当尽量选社区高度认可的、稳定的，厌恶小众的、野鸡库；应当尽量选取最新版本的、稳定版本的，厌恶落后版本的、预览版的或 nighty 的。应当不定时更新工具链、类库版本。
- 架构优先：考虑技术方案时，应当优先考虑架构的正确、优雅、稳健、可拓展，而不是实施成本。在 vibe coding 时代，实施成本是最小的，而技术债是昂贵的。一旦发现架构上的缺陷或阻塞，可随时重新设计架构，并及时向 User 提出。
- **CM6（`@codemirror/*`）只在 `@steer/editor` 声明（全仓，不限两 app）**：任何 workspace 不得另行声明 `@codemirror/*`（framework/*、subapps/*、未来新增包同样受约束，与包内 alignment 测试的断言范围一致）。真正的护栏是 bun 的隔离布局：CM6 八件只落在 editor/node_modules，app 源码绕过包直接 `import "@codemirror/…"` 会解析失败——package.json 断言只是次生检查，结构性保证靠「唯一声明点 + 子路径 1:1 映射（`@steer/editor/state` ⇔ `@codemirror/state`……）+ exact pin」；任何一处 node_modules 里出现第二份 CM6 副本（如 editor 改用 `file:`/多版本）都会破功，属于本红线禁止的变更。双实例（`EditorView` 等类身份/类型冲突，直接打崩另一包的 typecheck 与测试）从结构上不可能；bump 只动 `@steer/editor` 一个包（旧「两端同 PR 同步」纪律已由包结构替代）。

## 项目框架

本项目基于 Qt Quick / QML + Qt WebEngine 实现，其中 Qt Quick 负责原生 UI，WebEngine 负责部分 web UI。
基本的 GUI 框架是一个 QML 实现的窗口外壳结合各类子视图，子视图一般由 QML 原生实现，部分由 web UI 实现。
实现子视图时，应当优先考虑 QML，只有当 web 生态更成熟、初期实现更快速时，才考虑 web 实现。
本项目拒绝 Qt Widgets。

本项目采用「宿主-子应用」的框架抽象、解耦和集成功能。快速了解已实现的 [subapps](subapps/)。
开发一个子应用时，应当考虑这些问题：

- 当前宿主 API 是否满足？是否要倒逼宿主提供更多特性和接口？
- 子应用是否为前后端架构？如果是：
  - 如果有前端，是用 QML 描述还是用 web 语言描述？
  - 前端 UI 要进入哪些地方：Sheet、配置页、监视器页、独立窗口？前端 UI 的放置位置决定入口。
  - 如果有后端，采用 C++、QuickJS 抑或 sidecar？
  - 前后端如何通信？如果前后端都是 Qt 原生，一般采用进程内调用；否则一般经 C++ 桥接通信；对跨进程通信的，一般通过宿主封装 IPC 通信机制，本项目不喜欢通过 socket 端口通信（但允许像 Tauri 一样开发阶段起开发服务，交付阶段通过 IPC 通信）。

我们希望通过集成更多 subapps 的过程，逐渐收敛、抽象出灵活、可拓展、可插拔的 subapps 集成机制。

## C++ / QML 规约与门禁（必读）

- 规约事实源是 [docs/cpp-qml-engineering-spec.md](docs/cpp-qml-engineering-spec.md) 与
  [docs/qml-migration-plan.md](docs/qml-migration-plan.md)：新增/重构代码必须遵守
  C++23 Minus 子集、§2.4 隔离边界（例外只能收口在边界，禁止业务层散落 NOLINT）、
  §3 QML 卫生（无新增 `property var` / `var` / 超长内嵌 JS 函数；独立 `.js` 按
  migration plan 迁移，白名单外禁止新增）。每次编码前先读文档与 `.agents/skills/`。
- 本地首次进入仓库执行 `sh script/install-hooks.sh`（clang-format/clang-tidy 由
  `script/lint-cpp.sh` 自动发现 Homebrew `llvm@22`；Qt/QML 门禁需先构建
  `build/compile_commands.json` 与 `build/Steer/qmldir`）。钩子落在公共 `.git/hooks`，
  所有 linked worktree 共享；**禁止用 `git commit --no-verify` 绕过**。
- 合并 main 前（在独立 worktree 内）必须通过：`cmake --build build -j 8`、
  `make lint`（边界守卫 + `script/lint.sh` qmllint + QML/JS 卫生守卫 +
  `script/lint-cpp.sh` clang-format/tidy）、相关 ctest/台架；不合规不得合入。
- main 一直有其他 agent 合并：合并前后用 `make audit-main` 或
  `sh script/audit-main.sh <base>` 审计新增区间；发现任何人引入不合规代码要立即
  重构修复合规，不留 follow-up、不把债推给后续 MR。
- 门禁脚本：`script/check-cpp-boundaries.py`（含 `Steer/` 生产 C++）、
  `script/check-qml-js-hygiene.py`、`script/lint-cpp.sh`、`script/pre-commit.sh`、
  `script/audit-main.sh`；CI 在 Linux/macOS 两腿对推送区间同样执行。

## Agent 工作约定

- **编码前必须先读 `.agents/skills/`**, 理解 Qt 官方 Skills 推荐做法。交付代码必须完全符合 Skills 最佳实践。如已读了，则不必重复读（有些 harness 会自动加载有些不会）。
- **QML 内嵌 JS 的语句级声明**：`const` 优先、`let` 次之、不用 `var`（qmllint 门槛挡 `BlockScopeVarDeclaration`；函数/绑定顶层 var 虽不告警也按此统一）。
- **先回应再动手**：只约束可见回复——每一轮开始后，第一次写操作前用一句话说明你的理解与打算，说完就继续，不等确认。
- **不做意图声明与免责复述**：上面那句话一轮只说一次，不得在每个工具调用前各说一遍，也不要写进思考（thinking）里。禁止「我需要先理解你的目标和已有信息」「不臆测、不冒进、不草率回答、不急于下结论」这类开场宣誓——思考的第一句直接进入本轮要查的具体事实或要跑的具体命令。
- **subagent 任务以 10–60 分钟为宜**：太小自己顺手做掉（交接上下文反而浪费），太大不可控——明确边界、拆分阶段委派
- **subagent 的工作必须评审验收**：必要时要求返工；小瑕疵自己接手随手修掉
- **issue 一次性完整交付**：一个 issue 不得分阶段交付（不接受「阶段一先合、阶段二另 PR」）——要么不开工，要么想清楚完整范围后一次性实施、review、合并。大 issue 可拆多个 subagent 任务协作，但交付单元必须是完整 issue。
- 交付 PR 如涉及 UI UX 体验变更，应当告知用户如何目视验收（给出运行应用的命令行和目视验收要点）。给用户相关路径时用绝对路径。
- User 描述 GUI / UI / UX / Qt 时用语可能不准确，Agent 应尽力理解其意图，并在本轮结束时向 User 提出术语纠正，避免错误概念累积。
- 跑测试等操作时，非必要不弹窗 `QT_QPA_PLATFORM=offscreen` 以避免骚扰 User。但不排除非要弹窗的情况。
- 后台任务（Bash、Subagents 等）必须有界等待或定期探测其状态，避免后台卡死、失控而不知。等待是 harness 原语，不是 shell 命令：前台工具调用只用于「必须先完成才能继续的工作」，禁止跑任何只为耗时或盯外部事件的命令（sleep、watch、轮询……枚举不尽，判据是意图而非命令名），busy 的回合收不到完成消息、结果只会积压。等 subagent：`dispatch(wait:true)`，或派发后结束回合等 harness 唤醒——自行结束的运行（settled / failed / timeout / `turn cap exceeded`）会投递并唤醒你，用户从 UI 停掉的运行只入册、不唤醒（下一回合 `list_agents` 查看）；超时回音带 Transcript 指针，可据此 inspect/resume；缺省看门狗 60min（agent 定义 frontmatter 的 `timeout_minutes` 可覆写）；等的是子代理的回复而不是它的 worktree/提交——run 活着时 workspace 是半成品态，先读回复，落定后再检查。后台 bash 的完成通知是 `triggerTurn:false`，不唤醒空闲会话：要结果用 `task_output` 有界 wait（≤60s）或下一回合巡检；回合间用 `list_agents` 巡检。

## 集成约定

- 本项目托管于 https://github.com/dspo/Qink.git 但其仅作为项目镜像仓库使用，日常开发迭代不通过 Github 进行，也不使用其 PR 流程。本项目所有迭代与合并都在本地进行，一般是在独立 git worktree 交付，通过 squash merge 合并回 root worktree 上的 main 分支。在 worktree 上交付，就视作提出了 MR（Merge Request）。本文可能混用 PR 与 MR，但一般是指 MR 而非 Github PR。
- **以 MR 为目标的编码必须在独立 git worktree 中进行**。惯例：`PWD=$(pwd) git worktree add $PWD.worktrees/pr_topic -b feat/pr_topic main`；MR 合并后主动回收 branch、worktree 等开发产生的资源。
- **分支同步方向**：开发分支进入 main 用 **squash merge**（`git merge --squash <dev>`）；main 进入开发分支用 **rebase**（`git rebase main`，**不用 merge**）——避免开发分支混入 merge commit，保持线性历史，squash 进 main 时才干净。同步 main 的最新改动到开发分支一律 rebase。
- **尽早交付 MR**：提出 MR 后不要傻等静态检查等机械结果，应当尽早交付给用户——让用户的静态 review 与工具链检查并行，节省开发者时间。
- **review 时别重复劳动**：本项目无 PR CI，线上 CI 仅在 main 推送镜像仓库后兜底回归；review 阶段的机械验证以本地工具链为准（提出 MR 时已与用户静态 review 并行跑完），所以一般来说没必要在 review 时再重复跑一遍，但某些必须跑工具链检查的问题除外。
- **review 必须给结论**：除了意见，明确三选一——`approve` / `approve with changes`（address comments and self-merge）/ `request changes`。与之相对的，得到 approve 时，可以自主推进合并；得到 approve with changes 或 address comments and self-merge 时，可以解决问题和 nits 后自主推进合并；得到 request changes 时，必须修掉问题，等待复审，不可自行合并。对开发分支的意见，应当通过 `git -C <path> discuss ...` 提交意见和结论，如果复审，应当消除已解决的意见。查阅 `git-discuss` skill。
- **推进合并要处理所有问题**：以「勿以善小而不为，勿以恶小而为之」的心态，nit 级也要处理；合并前本地工具链门禁必须绿。
- **不留 follow-up**：不要总想着丢给下一个 MR 或等用户后续跟踪——follow-up 当场处理，要么附进当前 MR，要么立即主动开 follower-up MR
- 解冲突时必须要充分理解并尊重冲突双方意图。

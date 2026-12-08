这是一个基于 QML / Qt Quick / Qt WebEngine 的跨端桌面应用。目标支持 macOS, Linux, Windows 11 三大主流桌面一致性表现。

## 技术红线

- 本项目所用技术栈皆为免费商用授权，不可触碰 License 红线。尤其是注意 Qt 生态合规性，禁止引入 GPL v3 传染性风险。
- 不得抄袭开源项目、不得逆向闭源项目和商业项目后抄袭。如必须对社区的参考、吸纳，可以采取 Clean Room 方式协作。

## 技术偏好

- 喜新厌旧：对工具链、类库偏好最新稳定版，选取依赖时，应当尽量选社区高度认可的、稳定的，厌恶小众的、野鸡库；应当尽量选取最新版本的、稳定版本的，厌恶落后版本的、预览版的或 nighty 的。应当不定时更新工具链、类库版本。
- 架构优先：考虑技术方案时，应当优先考虑架构的正确、优雅、稳健、可拓展，而不是实施成本。在 vibe coding 时代，实施成本是最小的，而技术债是昂贵的。一旦发现架构上的缺陷或阻塞，可随时重新设计架构，并及时向 User 提出。
- **CM6（`@codemirror/*`）只在 `@steer/editor` 声明（全仓，不限两 app）**：任何 workspace 不得另行声明 `@codemirror/*`（framework/*、subapps/*、未来新增包同样受约束，与包内 alignment 测试的断言范围一致）。真正的护栏是 bun 的隔离布局：CM6 八件只落在 editor/node_modules，app 源码绕过包直接 `import "@codemirror/…"` 会解析失败——package.json 断言只是次生检查，结构性保证靠「唯一声明点 + 子路径 1:1 映射（`@steer/editor/state` ⇔ `@codemirror/state`……）+ exact pin」；任何一处 node_modules 里出现第二份 CM6 副本（如 editor 改用 `file:`/多版本）都会破功，属于本红线禁止的变更。双实例（`EditorView` 等类身份/类型冲突，直接打崩另一包的 typecheck 与测试）从结构上不可能；bump 只动 `@steer/editor` 一个包（旧「两端同 PR 同步」纪律已由包结构替代）。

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
- 后台任务（Bash、Subagents 等）必须定时探测其状态或限制最大期限，避免后台卡死、失控而不知。

## 集成约定

- **以 PR 为目标的编码必须在独立 git worktree 中进行**。惯例：`PWD=$(pwd) git worktree add $PWD.worktrees/pr_topic -b feat/pr_topic origin/main`；PR 合并后主动回收 origin 与本地对应的 branch、worktree。
- **分支同步方向**：开发分支进入 main 用 **squash merge**（`git merge --squash <dev>` 再 commit）；main 进入开发分支用 **rebase**（`git rebase main`，**不用 merge**）——避免开发分支混入 merge commit，保持线性历史，squash 进 main 时才干净。同步 main 的最新改动到开发分支一律 rebase。
- **尽早交付 PR**：提出 PR 后不要傻等远端 CI，应当尽早交付给用户——让用户的静态 review 与工具链检查并行，节省开发者时间。
- **review 时别重复劳动**：线上 CI 一般能跑完整验证，所以一般来说没必要在 review 时再在本地跑一遍工具链验证，但某些必须跑工具链检查的问题除外。
- **review 必须给结论**：除了意见，明确三选一——`approve` / `approve with changes`（address comments and self-merge）/ `request changes`。与之相对的，得到 approve 时，可以自主推进合并；得到 approve with changes 或 address comments and self-merge 时，可以解决问题和 nits 后自主推进合并；得到 request changes 时，必须修掉问题，等待复审，不可自行合并。
- **推进合并要处理所有问题**：以「勿以善小而不为，勿以恶小而为之」的心态，nit 级也要处理；合并前 CI 必须绿。
- **不留 follow-up**：不要总想着丢给下一个 PR 或等用户后续跟踪——follow-up 当场处理，要么附进当前 PR，要么立即主动开 follower-up PR
- 解冲突时必须要充分理解并尊重冲突双方意图。

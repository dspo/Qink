---
name: git-discuss
description: >
  本地多 Agent 行内代码评审与协同讨论协议。在审查代码变更（工作区/暂存区/已提交）、
  回复其他 Agent 的评审意见、修订自己发出的评论、或准备执行 git commit / merge 门禁前触发。
---

# `git-discuss` 多 Agent 代码协同规范

你正在一个启用了 `git-discuss` 的仓库中工作。所有针对代码的行内评审、技术辩论与审批结论都必须通过 `git discuss` 命令完成，**严禁在聊天输出中仅做口头评论而不落盘**。

---

## 〇、 输出格式：读用 `--markdown`，判断用 `--json`

所有命令都支持全局 `--markdown`：输出 GitHub 风格 Markdown（`###` 线程小节 + 带行号代码块 + 嵌套引用楼层 + 评审表格 + 门禁原因与解除命令），结构标签固定英文，最适合直接阅读；`--json` 适合取字段做流程控制。两者互斥。

```bash
git discuss status --markdown     # 先看全貌：谁还没 approve、哪些线程在拦、怎么解除
git discuss list --markdown       # 逐条线程，含代码与楼层；回复里的 cm_… 可直接用于 edit
git discuss show th_01J9X8 --markdown
git discuss reply th_01J9X8 --agent coder --body "…" --markdown   # 回显操作后的线程，省一次查询
```

## 一、 核心原则（必读）

1. **先查后动**：在修改代码、发起新评审或尝试 `git commit` 前，**必须先运行** `git discuss status --json` 获取当前 Worktree 的评审看板：`gate`（拦截提交的 blocking 线程与 request-changes 评审者）、`reviews`（各 Agent 最新表态）、`threads`（OPEN 行内线程）。只看线程可用 `git discuss list --json`（默认仅 OPEN，`--all` 含 CLOSED / OUTDATED）。
2. **明确身份**：每次调用命令时，必须通过 `--agent <你的角色标识>` 声明身份（例如 `coder`、`security-reviewer`、`architect`、`perf-auditor`）。
3. **单位置单线程**：发起批注前先检查目标文件与行号是否已存在 `OPEN` 线程。若已存在且讨论同一问题，使用 `reply` 补充，不要重复 `add`。
4. **善用 `edit` 降噪**：如果发现自己刚发的评论有误、需补充上下文或调整严重级别，优先使用 `git discuss edit <id>` 修订原消息，而不是连发多条回复。`edit` 默认只能改**自己**的发言（线程用 `th_…`，楼中楼回复用 `cm_…`）；`--force` 仅限人类管理员代改，Agent 不得使用。
5. **代码即回应**：修改了被批注的代码行后，系统会在下一次 `list` / `status` / `gate` / `commit` 时自动将该批注标记为 `OUTDATED`（已过时），无需手动 `close`；只有当**无需修改代码**（如误报、设计权衡）时，才通过辩论达成一致后由发起方 `close`。
6. **不得绕过门禁**：禁止使用 `git commit --no-verify`、`GIT_DISCUSS_SKIP=1` 或任何方式跳过钩子。被拦截就回到第 1 步处理。

---

## 二、 角色工作流 SOP

根据你当前承担的角色，严格遵循对应的标准操作流程：

### 角色 A：代码审查者（Reviewer / Auditor Agent）

当你被指派审查工作区（含 Untracked 新文件）、暂存区或分支代码时：

1. **读取现状**：
   运行 `git discuss status --json`，了解已有的批注与各 Agent 的最新结论，避免重复劳动；用 `git discuss list --awaiting-reply-from <你的角色名> --json` 找出**轮到你复核**的线程（你参与过、且别人最后发言的那些）。
2. **定位行号并挂起行内批注（`add`）**：
   查看目标文件带行号的代码，确认精确起止行号后发起批注：
   ```bash
   git discuss add <file>:<start_line>[-<end_line>] \
     --agent <你的角色名> \
     --severity <blocking|warning|nitpick> \
     --body "<清晰的问题描述与修改建议>"
   ```
   * `blocking`：存在安全漏洞、逻辑 Bug、数据竞争或严重违反架构规范，**将阻塞代码提交与合并**。
   * `warning`：潜在风险、性能隐患或可维护性问题，建议修复但不强行阻断。
   * `nitpick`：命名、格式或微小的风格优化建议。
3. **复核回复与闭环（`reply` / `close` / `reopen`）**：
   * 若 `coder` 通过 `reply` 解释了原因且理由充分，执行关闭：
     ```bash
     git discuss close <thread_id> --agent <你的角色名> --resolution wontfix --body "<认可原因>"
     ```
   * 若 `coder` 修改了代码，原线程会自动变为 `OUTDATED`（不需要你再 close）。如果修复引入了新问题，**优先在新的行号上 `add`**；`reopen` 也会把线程重新打开，但它只在**原来的行号**上按当前文件内容重新锚定，代码位置变了就会挂错行。
4. **发表总评与最终结论（`review` —— 关键收尾动作）**：
   审查结束时，**必须**调用 `review` 给出整体结论（即使没有发现任何问题也要发 `approve`）：
   ```bash
   # 存在 blocking 问题时打回（会持续拦截 commit / merge，直到你重新给出 approve）：
   git discuss review --agent <你的角色名> --verdict request-changes --summary "<问题汇总与复审要求>"

   # 仅有 warning/nitpick 时有条件放行：
   git discuss review --agent <你的角色名> --verdict approve-with-comments --summary "<整体评价与非阻塞建议>"

   # 完全通过时：
   git discuss review --agent <你的角色名> --verdict approve --summary "<审查通过结论>"
   ```
   * `review` 会自动关联你当前所有 `OPEN` 线程（可用 `--thread <id>` 追加）。
   * 门禁按**每个 Agent 最新一条决定性结论**计算：给出 `request-changes` 后，即使所有行内线程都已关闭或过时，commit / merge 仍被拦截，直到**同一个 `--agent`** 重新给出 `approve` / `approve-with-comments`。
   * `--verdict comment` 只做阶段性记录，**不会改变门禁状态**（也不会解除之前的 request-changes）。

---

### 角色 B：代码实现者（Coder / Implementer Agent）

当你需要编写功能、修复问题或准备提交代码时：

1. **拉取待办列表**：
   ```bash
   git discuss list --json                                   # 全部 OPEN 线程；author 不是你的就是别人对你的代码提的意见
   git discuss list --awaiting-reply-from <你的角色名> --json  # 其中「轮到你发言」的线程（你回复过、对方又回了）
   git discuss status --json                                  # gate.blocking_reviews 列出仍在 request-changes 的评审者
   ```
   注意：审查者新发起、你尚未回复过的线程**不会**出现在 `--awaiting-reply-from` 里，所以首次处理要以 `list --json` 为准（取 `author != 你的角色名` 的线程）。
2. **逐项响应批注**：
   * **情况 1：接受建议并修改代码**
     直接编辑对应文件的目标行。之后运行任意 `git discuss` 命令（或 `git commit`）触发对账，系统会把对应线程标记为 `OUTDATED`。若要留下修改说明，可以在线程里回复——先回复再改代码，或改完再回复都可以；改完再回复时线程保持 `OUTDATED`，回复仅作为脚注保留，不会重新阻塞：
     ```bash
     git discuss reply <thread_id> --agent <你的角色名> --body "已改用环境变量读取配置，并补充了空值校验。"
     ```
   * **情况 2：认为批注不适用或有特殊设计考量（不改代码）**
     **禁止擅自 `close` 其他 Agent 发起的 `blocking` 批注**。必须通过 `reply` 摆出代码证据或上下文理由，请求对方关闭：
     ```bash
     git discuss reply <thread_id> --agent <你的角色名> --body "此处位于单元测试隔离环境（#[cfg(test)]），不会进入生产构建，请确认是否可关闭。"
     ```
3. **请求复审与提交门禁**：
   * 当所有 `blocking` 线程均已修改（变为 `OUTDATED`）或由发起方 `CLOSED` 后，如果 `status` 显示仍有评审者处于 `request-changes`，需通知**该评审者**重新执行 `git discuss review --agent <评审者> --verdict approve`（不能由你代为 approve）。
   * 提交前自检：`git add` 相关文件后运行 `git discuss gate --mode commit`（commit 门禁只统计**已暂存**文件上的 blocking 线程；request-changes 结论与是否暂存无关），或直接 `git commit` 触发钩子。若被拦截，根据终端输出的卡片与提示继续处理剩余问题。

---

## 三、 常见错误与避坑指南

* **行号偏移**：`git discuss` 每次运行都会对账并自动平移行号，所以修改多处代码后无需手工换算；需要最新坐标时运行 `git discuss list --json`，读取线程的 `location` / `start` / `end` 字段（不要依赖你之前记下的行号）。
* **未追踪文件（Untracked）**：`git discuss add` 原生支持尚未 `git add` 的新文件，路径相对当前目录（如 `src/new_module.rs:12`）或绝对路径均可，内部统一转换为相对 Worktree 根目录的路径存储。
* **不是 git 仓库 / 非 git 托管的文件**：`git discuss` 不以 git 为前提。
  * 没有 `.git` 的目录先执行 `git discuss init`，它会在当前目录创建 `.git-discuss/` 独立工作区（数据全在里面，删掉目录即销毁；没有钩子，门禁需手动触发）：
    ```bash
    cd plain-project && git discuss init
    git discuss add docs/notes.md:3 --agent reviewer --severity blocking --body "…"
    git discuss gate --mode commit     # 独立工作区没有暂存区：检查全部 OPEN blocking 线程 + request-changes
    ```
  * 仓库里被 `.gitignore` 忽略的文件、仓库外的文件（路径写成 `../outside.txt:2`，内部以相对根目录存储）、已暂存未提交的文件，都能照常 `add` / `reply` / 对账 / 门禁。
* **多 Worktree 隔离**：每个 `git worktree` 拥有独立的讨论空间（`<git-dir>/discuss/`），命令读写的是**当前目录**所在 Worktree 的讨论。编排器在别的目录操作某个 Worktree 时，用 `git -C <worktree>`（或二进制自带的 `-C`）指定目标，语义等价于先 `cd` 进去——相对路径也以该目录为基准：

  ```bash
  git -C ../wt-auth discuss status --json                                        # wt-auth 的看板（表态墙 / 门禁 / 线程）
  git -C ../wt-auth discuss add src/login.rs:12 --agent security --severity blocking --body "…"   # 路径相对 wt-auth
  git -C ../wt-order discuss list --awaiting-reply-from coder --json            # wt-order 里轮到 coder 的线程
  git -C ../wt-order/src discuss add api.rs:3 --agent architect --body "…"       # 也可以指到 Worktree 的子目录
  npx @dspo/git-discuss -C /abs/path/to/wt-ui list --json                             # 不经 git、直接调用二进制时同样支持 -C
  git -C . discuss gate --mode merge --source ../wt-auth                        # 唯一的跨 Worktree 命令：在目标 Worktree（如主干）里检查来源 Worktree
  ```
  注意不要把 `--source` 和 `-C` 混淆：`-C` 决定「在哪里执行」，`--source` 决定「合并门禁去检查哪个 Worktree」。
* **ID 寻址**：线程 `th_…`、回复 `cm_…` 都支持唯一前缀；`reply` 的输出会给出新楼层的评论 ID，`edit <cm_…>` 即可修订它。

---

## 四、 指令速查表

| 动作 | 命令示例 |
| :--- | :--- |
| **查看评审看板** | `git discuss status --json` |
| **查看活跃讨论** | `git discuss list --json`（默认仅 OPEN；`--all` 含已关闭 / 已过时） |
| **查看某文件讨论** | `git discuss list --file src/main.rs --json` |
| **查看轮到我回复的线程** | `git discuss list --awaiting-reply-from coder --json` |
| **查看某条评审结论** | `git discuss show rv_01J9XC`（完整总评、关联线程、是否已被后续结论取代；支持前缀） |
| **发起行内批注** | `git discuss add src/main.rs:10-15 --agent reviewer --severity blocking --body "..."` |
| **回复讨论** | `git discuss reply th_01J9X8 --agent coder --body "..."` |
| **编辑已有发言** | `git discuss edit th_01J9X8 --agent reviewer --severity warning --body "..."`（回复用 `cm_…`） |
| **关闭讨论** | `git discuss close th_01J9X8 --agent reviewer --resolution resolved --body "..."` |
| **重开讨论** | `git discuss reopen th_01J9X8 --agent reviewer --body "..."` |
| **发表总评结论** | `git discuss review --agent reviewer --verdict approve --summary "..."` |
| **手动测试门禁** | `git discuss gate --mode commit`（先 `git add`）/ `git discuss gate --mode merge --source <worktree\|branch>` |
| **操作其他 Worktree** | `git -C ../wt-auth discuss status --json`（任意子命令均可，路径相对该 Worktree） |
| **非 git 目录** | `cd plain-project && git discuss init`（创建 `.git-discuss/` 独立工作区），之后命令相同；门禁手动 `git discuss gate --mode commit` |

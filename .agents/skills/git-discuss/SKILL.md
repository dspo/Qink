---
name: git-discuss
description: >
  本地多 Agent 行内代码评审与协同讨论协议。在审查代码变更（工作区/暂存区/已提交）、
  回复其他 Agent 的评审意见、修订自己发出的评论、或准备执行 git commit / merge 门禁前触发。
---

# `git-discuss` 多 Agent 代码协同规范

你正在一个启用了 `git-discuss` 的仓库中工作。所有针对代码的行内评审、技术辩论与审批结论都必须通过 `git discuss` 命令完成，**严禁在聊天输出中仅做口头评论而不落盘**。

---

## 一、 核心原则（必读）

1. **先查后动**：在修改代码、发起新评审或尝试 `git commit` 前，**必须先运行** `git discuss list --status open --json` 获取当前 Worktree 下的活跃讨论与审批看板。
2. **明确身份**：每次调用命令时，必须通过 `--agent <你的角色标识>` 声明身份（例如 `coder`、`security-reviewer`、`architect`、`perf-auditor`）。
3. **单位置单线程**：发起批注前先检查目标文件与行号是否已存在 `OPEN` 线程。若已存在且讨论同一问题，使用 `reply` 补充，不要重复 `add`。
4. **善用 `edit` 降噪**：如果发现自己刚发的评论有误、需补充上下文或调整严重级别，优先使用 `git discuss edit <id>` 修订原消息，而不是连发多条回复。
5. **代码即回应**：修改了被批注的代码行后，系统会自动将该批注标记为 `OUTDATED`（已过时），无需手动 `close`；只有当**无需修改代码**（如误报、设计权衡）时，才通过辩论达成一致后由发起方 `close`。

---

## 二、 角色工作流 SOP

根据你当前承担的角色，严格遵循对应的标准操作流程：

### 角色 A：代码审查者（Reviewer / Auditor Agent）

当你被指派审查工作区（含 Untracked 新文件）、暂存区或分支代码时：

1. **读取现状**：
   运行 `git discuss list --status open --json`，了解已有的批注，避免重复劳动；检查是否有 `coder` 回复等待你复核（`last_speaker != 你的角色`）。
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
   * 若 `coder` 修改了代码（原线程已变为 `OUTDATED`），但修复引入了新问题，在新的行号上发起 `add` 或 `reopen` 原线程。
4. **发表总评与最终结论（`review` —— 关键收尾动作）**：
   审查结束时，**必须**调用 `review` 给出整体结论（即使没有发现任何问题也要发 `approve`）：
   ```bash
   # 存在 blocking 问题时打回：
   git discuss review --agent <你的角色名> --verdict request-changes --summary "<问题汇总与复审要求>"

   # 仅有 warning/nitpick 时有条件放行：
   git discuss review --agent <你的角色名> --verdict approve-with-comments --summary "<整体评价与非阻塞建议>"

   # 完全通过时：
   git discuss review --agent <你的角色名> --verdict approve --summary "<审查通过结论>"
   ```

---

### 角色 B：代码实现者（Coder / Implementer Agent）

当你需要编写功能、修复问题或准备提交代码时：

1. **拉取待办列表**：
   ```bash
   git discuss list --awaiting-reply-from <你的角色名> --json
   ```
   （或直接运行 `git discuss list --status open --json` 查看所有未关闭线程及当前拦截你的 `request-changes` 评审者）。
2. **逐项响应批注**：
   * **情况 1：接受建议并修改代码**
     直接编辑对应文件的目标行。保存后，系统会在对账时自动将对应线程标记为 `OUTDATED`。若该问题较为复杂，建议同时留一条简短回复说明修改方案：
     ```bash
     git discuss reply <thread_id> --agent <你的角色名> --body "已改用环境变量读取配置，并补充了空值校验。"
     ```
   * **情况 2：认为批注不适用或有特殊设计考量（不改代码）**
     **禁止擅自 `close` 其他 Agent 发起的 `blocking` 批注**。必须通过 `reply` 摆出代码证据或上下文理由，请求对方关闭：
     ```bash
     git discuss reply <thread_id> --agent <你的角色名> --body "此处位于单元测试隔离环境（#[cfg(test)]），不会进入生产构建，请确认是否可关闭。"
     ```
3. **请求复审与提交门禁**：
   * 当所有 `blocking` 线程均已修改（变为 `OUTDATED`）或由发起方 `CLOSED` 后，如果此前有审查者给出了 `request-changes`，需通知审查者重新执行 `git discuss review --verdict approve`。
   * 提交代码前运行 `git discuss gate --mode commit` 自检（或直接 `git commit` 触发钩子）。若被拦截，根据终端输出的卡片信息继续处理剩余问题。

---

## 三、 常见错误与避坑指南

* **行号偏移**：在同一个文件中同时修改多处代码时，建议**从文件底部往顶部修改**，或每次修改后运行 `git discuss list --json` 获取系统自动重定位后的最新 `current_lines`。
* **未追踪文件（Untracked）**：`git discuss add` 原生支持尚未 `git add` 的新文件，直接传入相对仓库根目录的路径即可（如 `src/new_module.rs:12`），切勿传入系统绝对路径。
* **多 Worktree 隔离**：每个 `git worktree` 拥有独立的讨论空间，路径始终相对于当前 Worktree 根目录填写。

---

## 四、 指令速查表

| 动作 | 命令示例 |
| :--- | :--- |
| **查看活跃讨论** | `git discuss list --status open --json` |
| **查看某文件讨论** | `git discuss list --file src/main.rs --json` |
| **发起行内批注** | `git discuss add src/main.rs:10-15 --agent reviewer --severity blocking --body "..."` |
| **回复讨论** | `git discuss reply th_01J9X8 --agent coder --body "..."` |
| **编辑已有发言** | `git discuss edit th_01J9X8 --agent reviewer --severity warning --body "..."` |
| **关闭讨论** | `git discuss close th_01J9X8 --agent reviewer --resolution resolved --body "..."` |
| **重开讨论** | `git discuss reopen th_01J9X8 --agent reviewer --body "..."` |
| **发表总评结论** | `git discuss review --agent reviewer --verdict approve --summary "..."` |
| **手动测试门禁** | `git discuss gate --mode commit` |

# Piano 工具集（oh-my-pi 语义移植）

本目录是 Piano `coding-tools` 扩展的工具实现：**替换** `@earendil-works/pi-durable/tools`
自带的 `read` / `write` / `edit` / `bash`，并新增 `wait` / `grep` / `glob` / `ast_grep` /
`ast_edit`。工具语义（参数形状、输出格式、与模型的约定）移植自
[oh-my-pi](https://github.com/can1357/oh-my-pi) 的 coding agent（`packages/agent/src/tools/`
与 `src/prompts/tools/*.md`，版本 19.8.15），引擎是
[`@oh-my-pi/pi-natives`](https://github.com/can1357/oh-my-pi/tree/main/packages/natives)
（Rust N-API：hashline、EditSession、持久 bash 兼容 shell、ripgrep 引擎、glob、ast-grep、
PDF/HTML 解析）。

## 为什么要移植而不是依赖

oh-my-pi 的工具实现深度耦合它自己的 agent 运行时（审批、TUI、内部 URL 路由、异步作业
管理器……）；Piano 的运行时是 `@earendil-works/pi-durable`。本目录按「**引擎用 natives、
契约守 durable、语义学 omp**」的原则重写薄层：工具是 durable 的 `ToolRegistration`，
文件 I/O 走 `api.env`（`ExecutionEnv`），native 调用经 `fs-bridge.ts` 的
`ShellFilesystem` 注入缝——env 抽象不破。

## 对应关系

| Piano 文件 | omp 出处（MIT） | 说明 |
| --- | --- | --- |
| `read.ts` | `tools/read.ts`、`read-pdf.ts`、`edit/store.ts`、`prompts/tools/read.md` | 路径选择器（`file:50-200`、`:raw`）、hashline 行号与 `[path#TAG]` 快照、PDF / notebook / 图片 / 二进制判定 |
| `write.ts` | `tools/write.ts`、`prompts/tools/write.md` | 行尾/BOM 保留、写入后记无限制来源快照 |
| `edit.ts` | `edit/index.ts`、`edit/schemas.ts`（`replace` 模式） | `EditSession` 驱动的精确/模糊替换、批量 `edits[]`、失败近似候选提示 |
| `bash.ts`、`wait.ts`、`shell-job-task.ts` | `tools/bash.ts`、`wait.ts`、`prompts/tools/bash.md`、`wait.md` | 持久 bash 会话、`cmd &` 后台作业、`wait` 取结果、超时/中止、输出溢写 |
| `grep.ts`、`glob.ts` | `tools/grep.ts`、`glob.ts` 及其 prompts | ripgrep 引擎检索、glob 枚举 |
| `ast-grep.ts`、`ast-edit.ts` | `tools/ast-grep.ts`、`ast-edit.ts` 及其 prompts | 结构化搜索与改写（`ast_edit` 在 Piano 一期无审批流：直接套用，带文件数上限） |

没有移植的部分（omp 独有、与 Piano 无关）：内部 URL（`local://` 等）、审批/围栏、
输出最小化器配置、LSP 批次、自动语法修复、tree-sitter 块上下文补行、TUI 相关。

## 许可

- oh-my-pi 源码：**MIT**，Copyright (c) 2025 Mario Zechner（上游 pi）、2025–2026 Can Bölük、
  2026 Stencil Labs, Inc.——全文见 [`LICENSE-oh-my-pi.txt`](./LICENSE-oh-my-pi.txt)。
- `@oh-my-pi/pi-natives`：**MIT**（同一作者）；其静态链接的第三方组件（uutils、ripgrep
  引擎、tree-sitter、PDF/HTML 解析等）全部为 MIT / Apache-2.0 / BSD / ISC / zlib /
  MPL-2.0，无 GPL/AGPL/LGPL。完整声明随原生 addon 一起分发
  （`dist/natives/<version>/THIRD-PARTY-NOTICES.txt`，由 `scripts/copy-natives.mjs` 拷入）。
- durable 侧契约（`ToolRegistration`、结果形状、`structuredOutput`）参照
  `@earendil-works/pi-durable` 的 `tools/*.js`（MIT，同作者生态），未拷贝其代码。

## 本地 / 远程 env 边界

| 组件 | 非本地 env（`env.id !== "node:local"`） |
| --- | --- |
| read / write | 经 `ExecutionEnv`，可用 |
| grep / glob / ast_grep / ast_edit | 经 `ShellFilesystem` 注入 handler（`fs-bridge.ts`），可用（op 子集外的操作回 `ENOTSUP`） |
| edit | `EditSession` 从磁盘读目标文件做匹配——**拒绝**（如实报错） |
| bash / wait | 进程执行是本机的——`bash` 回落到 `env.exec` 路径（无持久会话、无后台作业），`wait` 如实报无作业 |

/**
 * 扩展层 `_zu/*` 的线上类型（docs/pi-harness-protocol.md §4.3）。
 *
 * 模型发起的结构化提问：`_zu/ask/pending` 拉取待答、`_zu/ask/answer`
 * 投递答案。推送不造命令——问题以 `zu.ask` 自定义条目经原生
 * `entry_appended` 到达页面（Q35），所以这里没有「创建提问」。
 *
 * 运行中发送三态（打断/引导/排队）的后端面：`_zu/interrupt` 原子接管
 * （abort→park→prompt→settle 后 restore，队列隔离见 issue_8），
 * `_zu/queue/rebuild` 把后端引导队列做成恰好
 * 一份列表（SDK 无单条移除，由 zu:queue 扩展账本补图片）。排队道纯客户端
 * 暂存，不经后端命令。
 *
 * 会话的共享 TODO 计划（`_zu/todos/list` 取初始、`_zu/todos/write` 应用面板
 * 编辑，模型的 `todo_*` 工具结果自带 details.plan 做第三条刷新源）。
 *
 * 会话标题不走命令：权威是 `zu.session_title` 自定义条目（带 source），
 * 经原生 `entry_appended` 推送、`get_entries` 快照恢复；用户改名复用 Pi
 * 原生 `set_session_name` 命令（harness 路由为 custom 来源）。
 *
 * 子代理名册：`_zu/subagents/list|dispatch|abort` 读写在飞的与已落盘的运行。
 * 名册刷新不造命令——派发/交付以 `zu.dispatch`/`zu.delivery`
 * 自定义条目经原生 `entry_appended` 到达页面；完成结果是进对话上下文的
 * `zu.subagent.completion` 自定义消息（转录里渲染，不经这里）。每次执行
 *（spawn 与 resume 各算一次）带一个 `execution` 世代身份（Q45）：中止与注入
 * 按它严格比对，`stopControl` 是后端确认「这一代当前可停」的能力位。
 *
 * 形状与 pi-harness/src/extensions/{ask,queue}.ts、pi-harness/src/todos/core.ts、
 * pi-harness/src/title/core.ts、pi-harness/src/subagents.ts 逐字段对齐；本包
 * 只看不依赖 harness，照 Pi 信纸的转出风格手写镜像。
 *
 * composer `@` 文件补全：`_zu/files/suggest` 以会话 cwd 枚举子树文件（git 仓库
 * 走 ls-files、否则带忽略启发式遍历，进程内 per-cwd 缓存 + TTL），模糊匹配
 * 与排序在后端完成，页面把相对路径渲染成候选行。
 *
 * 模型目录的 provider 显示名：`_zu/providers/list` 给出后端模型运行时合成的
 * 全部 provider 的 id 与显示名。Pi 原生的 `get_available_models` 只带模型自己的
 * `provider` id——显示名不在 Pi 的信纸里，走扩展层补，页面把 id 对成名字。
 *
 * session 初始化 loadout：`_zu/loadout/get|set` 读写六面（Context/Skills/
 * Tools/MCPs/Extensions/Subagents）的 pending 编辑；默认全量目录，首条消息
 * 受理时一次性定稿，此后只读（issue_21）。编辑的生效是会话级：pending 在
 * 首条 prompt 注入会话创建（资源过滤 + 工具排除 + MCP 工具集排除 + subagent
 * override），boot 不重放 resources 阶段。
 *
 * 后台 bash 任务：`_zu/tasks/list|read|stop` 读任务清单、按字节偏移拉取输出
 * （base64 原始字节）、停任务。任务的起跑/结束刷新不造命令——以 `zu.task`
 * 自定义条目经原生 `entry_appended` 到达页面；模型的后台入口是
 * `background_bash`/`task_output`/`task_stop` 三个工具（不经本文件）。任务
 * 不跨 sidecar 进程存活，也不计入会话的「忙」（详见文件末尾 `_zu/tasks/*`
 * 一节的注释与 pi-harness/src/bgtasks.ts）。
 */

import type { JsonAgentSessionEvent, RpcImageContent } from "./rpc";

/** 一个选项：按钮文字、一行说明、可选的推荐理由 */
export interface AskOption {
  label: string;
  description: string;
  recommendedReason?: string;
}

/** 一道题：题干、很短的卡标题、能否多选、1–4 个选项 */
export interface AskQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: AskOption[];
}

/** 页面 → 后端的一道答案 */
export type AskAnswer =
  | { kind: "option"; labels: string[]; /** 打字的补充说明，与所选并存。 */ text?: string }
  | { kind: "custom"; text: string }
  | { kind: "discuss"; notes: string; /** 用户倾向的选项。 */ labels?: string[] };

/** `_zu/ask/answer` 的 response 值 */
export type AskResponse =
  | { action: "accept"; answers: AskAnswer[] }
  | { action: "cancel" }
  | { action: "supersede" };

/** 待答记录：信箱扫描出的一个停车调用（`args.questions` 供画卡） */
export interface PendingAskRecord {
  toolCallId: string;
  args: { questions: AskQuestion[] };
}

/** `_zu/ask/pending` 命令；`id` 由 RpcClient 补 */
export interface AskPendingCommand {
  type: "_zu/ask/pending";
  id?: string;
}

/** `_zu/ask/answer` 命令；`id` 由 RpcClient 补 */
export interface AskAnswerCommand {
  type: "_zu/ask/answer";
  id?: string;
  toolCallId: string;
  response: AskResponse;
}

/** `_zu/interrupt` 命令：打断当前一轮并立即发送（原子）；`id` 由 RpcClient 补 */
export interface InterruptCommand {
  type: "_zu/interrupt";
  id?: string;
  message: string;
  images?: RpcImageContent[];
}

/** 重建引导队列的一条：文本 + 随附图片（账本补图片，SDK clearQueue 只回文本） */
export interface QueueSteerEntry {
  text: string;
  images?: RpcImageContent[];
}

/** `_zu/queue/rebuild` 命令：后端引导队列做成恰好这份列表；`id` 由 RpcClient 补 */
export interface QueueRebuildCommand {
  type: "_zu/queue/rebuild";
  id?: string;
  entries: QueueSteerEntry[];
}

/** `_zu/ask/pending` 应答的 data */
export interface AskPendingData {
  asks: PendingAskRecord[];
}

/** 一条落定答案的去向：活等待、迟答案/收据、或没有对应的停车提问 */
export type AskDelivery = "live" | "late" | "none";

/** `_zu/ask/answer` 应答的 data */
export interface AskAnswerData {
  delivered: AskDelivery;
}

/**
 * `_zu/interrupt` 应答的 data：打断轮 settle 且队列 restore 完成后才应答
 *（issue_8：restore 先于应答——页面的批量投递以应答为闸，消除竞态）。
 * disposition 是受理时机（照 prompt）；steering 是 restore 后的后端引导终表，
 * 供页面一次性对账（打断期间注入的条目据此退休）。
 */
export interface InterruptData {
  disposition: "started" | "queued" | "handled";
  steering: string[];
}

/** `_zu/queue/rebuild` 应答的 data：重放后的后端引导文本，供页面对账 */
export interface QueueRebuildData {
  steering: string[];
}

// ── 共享 TODO 计划（_zu/todos/*，镜像 pi-harness/src/todos/core.ts） ────────

/** 一个条目的状态；面板的勾选在 done 与 pending 之间切换 */
export type TodoStatus = "pending" | "in_progress" | "done";

/** 谁写的条目；面板自己的添加默认 user，模型的默认 agent */
export type TodoOrigin = "agent" | "user";

/** 一个条目：`t-<base36>` id；完成记录四字段由模型在 done 时写 */
export interface Todo {
  id: string;
  /** 单行：存之前把空白压成单个空格 */
  title: string;
  status: TodoStatus;
  origin: TodoOrigin;
  /** 模型的工作细节 */
  note?: string;
  /** 完成时写：发生了什么 */
  summary?: string;
  /** 完成时写：实际跑过的检查 */
  verification?: string;
  /** 完成时写：这一步产出的可用提交标题 */
  commitSubject?: string;
}

/** 一个组：`g-<base36>` id；一次用户请求的步骤，状态不存储、读时推导 */
export interface TodoGroup {
  id: string;
  title: string;
  todos: Todo[];
}

/** 一份计划：散件道（分组前的草稿）+ 组 */
export interface TodoFile {
  v: 1;
  todos: Todo[];
  groups: TodoGroup[];
}

/** `_zu/todos/write` 失败时 error 上的原因码（与工具错误共用同一套词汇） */
export type TodoOpReason =
  | "invalid-op"
  | "invalid-id"
  | "invalid-status"
  | "unknown-id"
  | "unknown-group"
  | "grouped-step"
  | "empty-title"
  | "title-collision"
  | "loose-item";

/** writeGroups 的步骤输入：已知 id 原样保留（状态被忽略），缺省现造 */
export interface WriteTodoInput {
  id?: string;
  title: string;
}

/** writeGroups 的组输入：已有组 id 表示改名该组，缺省新建 */
export interface WriteGroupInput {
  id?: string;
  title: string;
  todos?: WriteTodoInput[];
}

/** `_zu/todos/write` 唯一接受的 op 信封；工具自己构造调用 */
export type TodoOp =
  | { kind: "add"; title: string; group?: string; origin?: TodoOrigin }
  | {
      kind: "update";
      id: string;
      status?: TodoStatus;
      note?: string;
      summary?: string;
      verification?: string;
      commitSubject?: string;
    }
  | { kind: "promote"; id: string }
  | { kind: "remove"; id: string }
  | { kind: "writeGroups"; groups: WriteGroupInput[] };

/** `_zu/todos/list` 命令；`id` 由 RpcClient 补 */
export interface TodosListCommand {
  type: "_zu/todos/list";
  id?: string;
}

/**
 * `_zu/todos/write` 命令；`id` 由 RpcClient 补。
 *
 * `runId` 缺省 = 写主会话（captain）自己的计划（原行为）；带了（非空字符串）
 * = 写**在飞子代理运行**的计划——该运行的计划文件与 captain 同一根、按 runId
 * 键控（子会话 id 即 runId）。此时：
 * - 该运行必须仍在飞（queued/running）；已落定/未知回 `success:false`，error
 *   为 `"run is not live"`；
 * - 只支持 `op.kind === "add"`（页面只往运行计划里追加）；其余 op 回明确错误；
 * - `execution` 是期望世代（与 abort/inject 同一纪律）：给了就与该运行当前
 *   世代严格比对，不匹配回 `stale execution for run <runId>: expected …, live …`
 *   原话，什么都不改；
 * - 子会话已建（running）时照 captain 编辑同款给子会话发一条 plan note
 *   steer；还在排队（子会话未建）时不发——条目已在它将读的计划文件里；
 * - 成功应答 `{ plan }` 是该运行计划写入后的现状。
 */
export interface TodosWriteCommand {
  type: "_zu/todos/write";
  id?: string;
  op: TodoOp;
  /** 目标子代理运行；缺省写 captain 自己的计划 */
  runId?: string;
  /** 期望执行世代（runId 定向时可选）：与该运行当前世代严格比对 */
  execution?: string;
}

// ── 子代理名册（_zu/subagents/*，镜像 pi-harness/src/subagents.ts） ────────────

/** 一个运行的状态（SubagentStatus 原样镜像） */
export type SubagentStatus = "queued" | "running" | "settled" | "failed" | "aborted" | "interrupted";

/**
 * 停止能力位：后端确认「这一代执行此刻可被单项停止」才带。
 *
 * 它是**投影字段而不是持久字段**：只由 `_zu/subagents/list` 在 live 行上现
 * 算现给，绝不落进 `subagents/index.json`。页面据此画不画 Stop 钮，不再靠
 * status 字符串猜（已中断/重启遗留的终态行 status 可能仍是 running 形状，
 * 猜出来的钮按下去语义不确定）。
 */
export interface SubagentStopControl {
  /** 目标运行；与所在行的 runId 一致（页面两值都带上，后端严格比对） */
  runId: string;
  /** 可停的那一代执行（与 `SubagentRun.execution` 同值） */
  execution: string;
}

/**
 * 一次子代理运行：在飞的（管理器内存）与已落盘的（全局索引）同形。
 * `collected` 是「结果已交付给（或被）主会话的模型读过」。
 */
export interface SubagentRun {
  runId: string;
  captainId: string;
  agent: string;
  task: string;
  status: SubagentStatus;
  startedAt: number;
  settledAt?: number;
  verdict?: string;
  output?: string;
  sessionPath?: string;
  collected?: boolean;
  /**
   * 本次执行的世代身份（Q45）：spawn 与 resume 各铸一个新 `execution`，
   * 挂在该执行的生命周期上。`runId` 在 resume 时**沿用**（同一个子代理
   * 会话文件的重开），所以只有 `execution` 能区分「哪一代执行」。
   *
   * 落定后随 run 一起持久化进 `subagents/index.json`，承载的是「产生这条
   * 终态的那一代」——resume 之后索引里的旧记录会被同 runId 的新终态覆盖，
   * `execution` 因此总是指向最近一次执行。控制命令（abort/inject）带它做
   * 严格比对，不匹配即拒受理，绝不停错世代；终态写入带它做迟到闸门。
   */
  execution?: string;
  /** 停止能力位（投影字段，缺省 = 不可停）：见 `SubagentStopControl` */
  stopControl?: SubagentStopControl;
  /**
   * 本次运行的计划投影（只读；投影字段而非持久字段，issue_19 阶段 A）：子会话
   * 自己的 TODO 计划，与 `_zu/todos/list` 的 `TodoFile` **同构**（散件道 + 组），
   * 但条目裁到 id/标题/状态/来源——完成记录（note/summary/verification/
   * commitSubject）不进名册。由 `_zu/subagents/list` 现读子会话的计划存储现算
   * 现给（跨会话只读查询，绝不写子会话），绝不落 `subagents/index.json`。
   *
   * 缺省语义（向前兼容）：子会话没有计划（未建/空计划/计划文件不可读）时不带，
   * 页面据此降级「无 plan」状态行；旧 sidecar/旧投影缺此字段同样如实降级，不崩。
   * 「当前项」即计划里唯一 `in_progress` 的条目（单车道规则），ticker 据此取帧。
   */
  plan?: TodoFile;
}

/**
 * `_zu/subagents/list` 命令；`id` 由 RpcClient 补。
 *
 * 这里**没有** transcript 一条：压扁转录的通道已整条退役——名册行现在是直达入口，
 * 转录走 `subsession:<captainId>/<runId>` 的只读镜像会话面（原样 Pi 条目与事件，
 * docs/pi-harness-decisions.md Q46）。`PlainMessage` 随它一起消失：那层「角色 +
 * 纯文本」的投影只能给出一块内嵌区域，而子代理转录值得一份完整的会话面。
 */
export interface SubagentsListCommand {
  type: "_zu/subagents/list";
  id?: string;
}

/**
 * `_zu/subagents/dispatch` 命令：面板的手动派发，与模型的 `dispatch` 工具走
 * 同一个管理器（四个并发槽、FIFO 队列同一套）。`wait` 页面不用（挂起一个
 * RPC 等落定没意义）；`id` 由 RpcClient 补。
 *
 * `model` / `thinking` 是**本次派发**的覆写（只作用于这一个新运行，不进
 * 本对话的 loadout override）：优先级 本次覆写 > 会话级 loadout override >
 * 定义 frontmatter > captain 默认。校验与 loadout override 同词表——`model`
 * 须是 `"provider/model-id"` 形式（含 `/`），`thinking` 须是 SDK 档位
 *（off/minimal/low/medium/high/xhigh/max）之一；坏值回 `success:false`，error
 * 为与 loadout 同款的原话（见 `SessionLoadout` 的 override 校验），不受理、
 * 不起运行。`model` 还得是模型目录（`get_available_models` 那一份的注册表）
 * 里有的：目录外的名字 runner 会静默回落 captain 的模型，所以照 `set_model`
 * 的口径拒收（error `override 模型 "<model>" 不在模型目录里`）。模型侧的
 * `dispatch` 工具不收这两个字段。
 */
export interface SubagentsDispatchCommand {
  type: "_zu/subagents/dispatch";
  id?: string;
  agent: string;
  task: string;
  wait?: boolean;
  /** 本次派发的模型覆写：`"provider/model-id"`（与 loadout override 的 model 同形） */
  model?: string;
  /** 本次派发的 thinking 覆写：off/minimal/low/medium/high/xhigh/max 之一 */
  thinking?: string;
}

/**
 * `_zu/subagents/abort` 命令；`id` 由 RpcClient 补。
 *
 * `execution` 是期望世代（页面从 `stopControl.execution` 带来，模型从
 * `list_agents` 的文本里读来）。给了就与 live 条目的世代**严格比对**，不匹
 * 配即拒绝受理（Q45）；不带则保持旧行为——兼容旧页面/旧模型的调用，中止
 * 当时占着该 runId 的那一代。
 */
export interface SubagentsAbortCommand {
  type: "_zu/subagents/abort";
  id?: string;
  runId: string;
  execution?: string;
}

/** `_zu/subagents/list` 应答的 data */
export interface SubagentsListData {
  runs: SubagentRun[];
}

/** `_zu/subagents/dispatch` 应答的 data */
export interface SubagentsDispatchData {
  run: SubagentRun;
}

/**
 * `_zu/subagents/abort` 应答的 data：中止受理后该运行的当前状态。
 *
 * 拒绝受理（世代不匹配等）走本仓库既有的错误应答风格：`success: false` +
 * `error` 为原因原话（失败应答不带 data，见 runtime 的 `reply`）。`reason`
 * 是同一原因在 data 上的类型位，供 ok 应答携带（后端可在受理但没停到东西时
 * 附一句）；页面两条路都读——见 `sessions.ts` 的 `abortSubagentRun`。
 */
export interface SubagentsAbortData {
  runId: string;
  status: string;
  /** 拒绝/未生效的原因原话（如 `stale execution: ...`） */
  reason?: string;
}

// ── composer @ 文件补全（_zu/files/suggest，镜像 pi-harness/src/files.ts） ────

/**
 * `_zu/files/suggest` 命令；`id` 由 RpcClient 补。cwd 不入参——会话路由自带
 * （open 帧把 cwd 交给 harness，runtime 以它枚举），查询的是会话 cwd 子树。
 */
export interface FilesSuggestCommand {
  type: "_zu/files/suggest";
  id?: string;
  /** 模糊查询串（相对路径的子序列匹配，不含 `@` 前缀）；空串 = 列表前 limit 条 */
  query: string;
  /** 返回条数上限，缺省 50 */
  limit?: number;
}

/** `_zu/files/suggest` 应答的 data：相对路径（POSIX `/` 分隔符），已按命中质量排序 */
export interface FilesSuggestData {
  paths: string[];
  /** 枚举在条目/深度上限处被截断（非仓库遍历的上限保护；git 路径不截断） */
  truncated: boolean;
}

// ── 模型目录的 provider 显示名（_zu/providers/list） ─────────────────────────

/** 一个 provider：id 与显示名 */
export interface ModelProviderInfo {
  id: string;
  /**
   * 模型运行时合成的显示名：内置目录名（Anthropic、GitHub Copilot、OpenCode
   * Go…），models.json 里自定义或覆盖时写的 `name`；没写就是 id。目录名原样
   * 给（SDK 给 openai-codex 的名字带「(legacy)」后缀），页面不改写。
   */
  name: string;
}

/**
 * `_zu/providers/list` 命令；`id` 由 RpcClient 补。Pi 原生的
 * `get_available_models` 只带模型自己的 `provider` id，没有 provider 的显示名
 * （信纸一个字段不改，显示名走扩展层给）。
 */
export interface ProvidersListCommand {
  type: "_zu/providers/list";
  id?: string;
}

/**
 * `_zu/providers/list` 应答的 data：模型运行时合成的全部 provider（内置目录、
 * models.json、扩展注册的都在内），**不按凭据过滤**——哪些可选由
 * `get_available_models` 定，页面按 id 对上取名字。
 */
export interface ProvidersListData {
  providers: ModelProviderInfo[];
}

// ── session 初始化 loadout（_zu/loadout/*，issue_21 阶段 A） ────────────────
//
// pi session 的初始化资源六面（Context/Skills/Tools/MCPs/Extensions/Subagents）
// 在首条消息发送前可编辑：默认 loadout = 全量目录，编辑即移除/加回；首条
// prompt 受理时一次性定稿（pending 编辑注入会话创建），此后只读——再改需
// 新会话。Skills 语义 = 索引增删（name/description/path 进 system prompt 索引，
// SKILL.md 全文由模型按需 read，无全文预载）；Subagents 另有 per-session
// 模型/档位 override，优先级 本对话 override > 定义 frontmatter > captain 默认。

/** 一个 loadout 面（六个面的 id 即 `SessionLoadout.faces` 的键） */
export type LoadoutFaceId = "context" | "skills" | "tools" | "mcps" | "extensions" | "subagents";

// ── 来源归类：面 → 作用域 → 提供方 → 条目 ────────────────────────────────
//
// 装载块里一条资源「从哪来」由两个正交维度回答。作用域说谁带来的，提供方说
// 最外层的安装单元是什么；页面先按作用域、再按提供方分组。

/**
 * 作用域 = 这份资源是谁带来的。project：本项目签入或安装的（`.pi/`、
 * `.agents/`、项目级包与配置）；user：用户级安装的（`~/.pi/agent`、
 * `~/.agents`、用户级包与配置）；builtin：随程序与宿主自带的，没有安装位置。
 */
export type LoadoutScope = "project" | "user" | "builtin";

/**
 * 提供方 = 最外层的安装单元（一条资源最终归谁）。
 * - ecosystem：约定位置自动发现的（`~/.agents/skills`、`.pi/extensions`、
 *   `mcp.json` 这类目录或配置文件）；
 * - package：Pi 包（`pi install` 装的 npm / git / 本地包；一个包可以同时带
 *   扩展、技能、提示词——即别家生态里的 plugin）；
 * - extension：某个扩展文件在运行期注册出来的工具或 MCP server（提供方是
 *   那个扩展文件）；
 * - builtin：程序内置（SDK 内置工具、内置与宿主 inline 扩展、内置子代理定义）。
 */
export type LoadoutProviderKind = "ecosystem" | "package" | "extension" | "builtin";

/** Pi 包的来源类型（kind=package 的提供方才有） */
export type LoadoutPackageSource = "npm" | "git" | "local";

/**
 * 一条资源的来源。页面的分组规则：作用域按 项目 → 用户 → 内置 排，只画非空
 * 的；一个作用域只有一个提供方时不单列提供方那一行（标签作作用域行的说明）。
 */
export interface LoadoutOrigin {
  scope: LoadoutScope;
  kind: LoadoutProviderKind;
  /**
   * 提供方身份（同一作用域内唯一且稳定）：ecosystem = 目录或配置文件的
   * 绝对路径；package = Pi 的 source 串（`npm:<name>@<version>`、本地路径或
   * git URL）；extension = 扩展路径；builtin = `"builtin"`。
   */
  id: string;
  /**
   * 提供方显示名：ecosystem = 缩写路径（项目内相对路径、家目录起 `~`）；
   * package = 包名。extension 与 builtin 缺省（页面按扩展路径或本地化推导）。
   */
  label?: string;
  /** tooltip：提供方的完整位置或来源串（package 由扩展/技能提供时是其所在位置） */
  detail?: string;
  /** 包的来源类型（kind=package 时有） */
  via?: LoadoutPackageSource;
}

/**
 * 一个面的投影：全量目录、生效、已移除、锁定（默认态 items = available 且
 * removed 为空）。
 */
export interface LoadoutFace {
  /** 全量目录：发现即入目录，是「可添加池」的上限 */
  available: string[];
  /** 本对话生效的 items = available − removed */
  items: string[];
  /** 已移除（可加回） */
  removed: string[];
  /** available 中锁定不可移除的子集（核心 zu 扩展与宿主门禁） */
  locked: string[];
  /**
   * 名字 → 发现路径（issue_24 树分组用）：skills 是 SKILL.md 全路径、
   * subagents 是定义文件全路径（builtin 无文件，给 `builtin:<name>`）。可选：
   * 缺席或映射缺名时名字即路径（context/extensions 的名字本就是路径）。
   */
  paths?: Record<string, string>;
  /**
   * 名字 → 来源（作用域 → 提供方两级分组用）。可选：旧后端缺省时页面平铺
   * 整面；名字缺条时该条不猜来源，归入末尾的「其他」组。上下文面不带
   * （文件路径本身就是位置）。
   */
  origins?: Record<string, LoadoutOrigin>;
}

/**
 * MCP 面的双粒度投影（issue_24）：server 粒度沿用四件套（items/removed 都
 * 是 server 名），工具粒度另列——树按 server→工具展开，单工具可单独移除。
 */
export interface LoadoutMcpsFace extends LoadoutFace {
  /**
   * 每个 server 的工具名目录：会话 getAllTools 里 `mcp__<server>__<tool>` 全名
   * 按消毒 server 段分组（server 名 → 全名数组）。server 未连接或无工具时
   * 缺名（树里该 server 是叶子行）。
   */
  tools?: Record<string, string[]>;
  /** 工具粒度已移除：`"server/tool"` 编码（server 原名 + 工具短名） */
  removedTools?: string[];
}

/** Subagent 的本对话 override：省略的字段沿用 定义 frontmatter > captain 默认 */
export interface SubagentLoadoutOverride {
  /** `"provider/model-id"`（与定义 frontmatter 的 model 同形） */
  model?: string;
  /** reasoning effort 档位（SDK ThinkingLevel：off/minimal/low/medium/high/xhigh/max） */
  thinking?: string;
}

/** Subagents 面：override 配置随面返回（只含已设置者） */
export interface LoadoutSubagentsFace extends LoadoutFace {
  overrides: Record<string, SubagentLoadoutOverride>;
  /** 模型 value（provider/id）→ 该模型实际支持的 thinking 档（SDK getSupportedThinkingLevels 语义）；旧后端缺省 */
  levels?: Record<string, string[]>;
}

/** `_zu/loadout/get` 应答的 data（`_zu/loadout/set` 成功应答同形，返回更新后投影） */
export interface SessionLoadout {
  /** false = 已定稿（首条消息已受理）：只读，set 一律拒绝 */
  editable: boolean;
  faces: {
    /** 文件级（AGENTS.md 一类，路径为身份） */
    context: LoadoutFace;
    /** 技能名（索引注入语义，非全文预载） */
    skills: LoadoutFace;
    /** 工具名（mcp 工具不在本面，见 mcps） */
    tools: LoadoutFace;
    /** MCP server；双粒度见 LoadoutMcpsFace */
    mcps: LoadoutMcpsFace;
    /** 扩展路径（hidden 除外；`<inline:…>` 为宿主 inline） */
    extensions: LoadoutFace;
    subagents: LoadoutSubagentsFace;
  };
}

/** 一面的增删编辑：remove/add 都是名字列表，最终态由后端折叠 */
export interface LoadoutFaceEdit {
  remove?: string[];
  add?: string[];
}

/** `_zu/loadout/get` 命令；`id` 由 RpcClient 补 */
export interface LoadoutGetCommand {
  type: "_zu/loadout/get";
  id?: string;
}

/**
 * `_zu/loadout/set` 命令；`id` 由 RpcClient 补。
 *
 * 只带要改的面；每面 remove/add 折叠进当前 pending 态。mcps 面的名字接受
 * 两粒度（issue_24）：`server` = 整个 server 的工具集排除，`server/tool` =
 * 单工具（server 原名 + 工具短名）。subagents 另可带 `overrides`：键为
 * 子代理定义名，值为 null 表示清除该名的 override。定稿后
 *（editable=false）整条拒绝；锁定项与未知名字拒绝；错误应答的 error 为
 * 原因原话。
 */
export interface LoadoutSetCommand {
  type: "_zu/loadout/set";
  id?: string;
  context?: LoadoutFaceEdit;
  skills?: LoadoutFaceEdit;
  tools?: LoadoutFaceEdit;
  mcps?: LoadoutFaceEdit;
  extensions?: LoadoutFaceEdit;
  subagents?: LoadoutFaceEdit & {
    overrides?: Record<string, SubagentLoadoutOverride | null>;
  };
}

/** 前端可能发出的 `_zu/*` 命令 */
export type ZuCommand =
  | AskPendingCommand
  | AskAnswerCommand
  | InterruptCommand
  | QueueRebuildCommand
  | TodosListCommand
  | TodosWriteCommand
  | SubagentsListCommand
  | SubagentsDispatchCommand
  | SubagentsAbortCommand
  | ContextCompositionCommand
  | FilesSuggestCommand
  | ProvidersListCommand
  | LoadoutGetCommand
  | LoadoutSetCommand
  | TasksListCommand
  | TasksReadCommand
  | TasksStopCommand;

/** `_zu/todos/list` 应答的 data；enabled 是 todos 扩展是否装载（关掉后通道仍在） */
export interface TodosListData {
  enabled: boolean;
  plan: TodoFile;
}

/** `_zu/todos/write` 成功应答的 data；失败时 error 是 TodoOpReason 原因码 */
export interface TodosWriteData {
  plan: TodoFile;
}

// ── 会话标题（zu.session_title 权威条目） ─────────────────────────

/**
 * 标题来源，一条优先级链：custom > generated > first_input > default
 * （default = 尚无条目）。中途话题漂移不重生成；改名永远赢。
 */
export type SessionTitleSource = "default" | "first_input" | "generated" | "custom";

/** `zu.session_title` 自定义条目的 data（镜像 title/core.ts 的 SessionTitleEntryData） */
export interface SessionTitleEntryData {
  v: 1;
  title: string;
  source: SessionTitleSource;
}

// ── 上下文组成（_zu/context/composition） ─────────────────────────
//
// 「当前模型请求里各部分占多少」的分解。实现完全基于 pi SDK 的分段
// system prompt / tool exposure / 压缩条目。
//
// 一份分解两个出口：细类别（下钻用）→ 粗类别投影（面板分类行/分段条用）。
// 只给类别、条目名与大小，不给正文。token 是估算（chars/4，与 pi 压缩同式），
// providerInputTokens/providerContextTokens 供对照。
// 两态：request（上次真实请求）/ draft-preview（发送前预演，无副作用）。
// phase 只描述**分解快照**的来源；头条测量走 contextUsage（会话当前态，
// 与 phase 解耦），由 harness 单一测量源给出（Pi 原生 getContextUsage 语义
// + 前缀时间戳守卫，见 pi-harness/src/context/measure.ts）。
// existing-only：会话不在内存回 enabled:false。revision 每会话单调递增，
// 消费方按修订号丢弃旧结果；pi-app 共享后端事件流，以现有 wire 事件为变更
// 信号按需拉取，不另造 revision-only 推送通道。

/** 细类别 id（顺序即展示顺序）。pi 原生来源见 classify.ts。 */
export type ContextFineCategoryId =
  | "system_prompt"
  | "tool_prompt"
  | "skills"
  | "instructions"
  | "reminders"
  | "system_tool_schemas"
  | "extension_tool_schemas"
  | "mcp_tool_schemas"
  | "deferred_tool_schemas"
  | "compact_summary"
  | "messages";

/** 粗类别 id（面板分类行/分段条，对齐截图 6 行）。 */
export type ContextCoarseCategoryId =
  | "messages"
  | "system_tools"
  | "mcp_tools"
  | "other"
  | "skills"
  | "system_prompt";

/** 一个条目：名字（工具名/技能名/文件路径/section 名/消息角色）+ 估算 token。不给正文。 */
export interface ContextCategoryItem {
  name: string;
  tokens: number;
}

/** 一个细类别：估算 token/字符 + 可选明细（top-50 降序，名 ≤200 字符）。 */
export interface ContextFineCategory {
  id: ContextFineCategoryId;
  tokens: number;
  chars: number;
  items?: ContextCategoryItem[];
}

/** 粗类别投影：id + token + chars（面板/分段条用；比例按 chars 口径）。 */
export interface ContextCoarseCategory {
  id: ContextCoarseCategoryId;
  tokens: number;
  chars: number;
}

/**
 * 上下文占用的同口径测量（harness 单一测量源）：Pi 原生 getContextUsage 的
 * 混合式（最近有效 assistant usage + 其后消息的 chars/4 估算）加前缀时间戳
 * 守卫与 post-compaction 守卫。
 * - tokens:null = 诚实未知（压缩后尚无有效测量、无模型或窗口未知）；
 * - usageTokens = tokens 中来自服务商 usage 的部分；0 = 纯估算（界面据此
 *   旁标「估算」，混合式与 Pi TUI 同口径不加旁标）。
 */
export interface ContextUsageSnapshot {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  usageTokens: number;
}

/**
 * `message_update` 线上行的 Zu 扩展字段（harness toWireEvent 附上）：与组成
 * 应答的 contextUsage 同一测量源。relay 有 ≤250ms 节流（终局 done/error 必附），
 * 缺省时页面保持上一次测量，不清空。
 */
export interface ZuMessageUpdateExtension {
  contextUsage?: ContextUsageSnapshot;
}

/**
 * Zu 桥上的完整事件：Pi 原生 JsonAgentSessionEvent，message_update 叠加
 * Zu 扩展字段。harness toWireEvent 的返回类型与 app 事件解析共用这一份，
 * 扩展字段不再是无约束的旁挂声明。
 */
export type ZuJsonAgentSessionEvent =
  | Exclude<JsonAgentSessionEvent, { type: "message_update" }>
  | (Extract<JsonAgentSessionEvent, { type: "message_update" }> & ZuMessageUpdateExtension);

/** `_zu/context/composition` 命令；id 由 RpcClient 补。modelSelection 省略=会话当前模型。 */
export interface ContextCompositionCommand {
  type: "_zu/context/composition";
  id?: string;
  modelSelection?: { providerId: string; modelId: string };
}

/** `_zu/context/composition` 应答的 data。enabled:false = 会话不在内存（existing-only）。 */
export interface ContextCompositionData {
  enabled: boolean;
  revision: number;
  phase: "request" | "draft-preview";
  measuredAt: number;
  tokenMethod: "estimated";
  model: { providerId: string; modelId: string; contextWindow: number | null };
  /** 各类别估算 token 之和。 */
  estimatedTokens: number;
  /** phase=request：该请求服务商报告的 input tokens；否则 null。 */
  providerInputTokens: number | null;
  /** phase=request：该请求上下文占用（input+output+cache）；否则 null。 */
  providerContextTokens: number | null;
  /** 头条测量（会话当前态，与 phase 解耦）：气泡头条的唯一数字出口。 */
  contextUsage: ContextUsageSnapshot;
  /** max(0, contextWindow - estimatedTokens)；窗口未知 null。 */
  freeTokens: number | null;
  /** 细类别（下钻用）；0 值类别不返回。 */
  categories: ContextFineCategory[];
  /** 粗类别投影（面板/分段条用）；0 值类别不返回。 */
  coarse: ContextCoarseCategory[];
  /** 平均缓存命中率（token 加权）与累计 read/write/input。无 usage 时 hitRate:null。 */
  cache: { hitRate: number | null; read: number; write: number; input: number };
}

// ── 后台 bash 任务（_zu/tasks/*，镜像 pi-harness/src/bgtasks.ts） ──────────────
//
// 模型的 `background_bash` 工具把命令放进后台跑（脱离前台等待的独立进程树），
// 立即拿回一个每会话自增的短 id（bg-1、bg-2…）继续别的事；输出持续落到该任务
// 的输出文件（上限 16 MiB，超限继续排空管道但不再写盘）。读输出用 `task_output`
// （模型侧每任务一个字节游标，存在管理器里）、停任务用 `task_stop`。页面预览
// 走本节三条命令按固定间隔**拉**（不推：控制面与会话事件共用一条管道，逐块
// 推输出是洪水；拉取便宜——单次一个文件区间读）。
//
// 生命周期（定案语义）：任务按会话 id 归属管理器，管理器同进程内跨 runtime
// 休眠/重建复用（任务比 runtime 的释放活得长）；但**不跨 sidecar 进程存活**——
// 进程退出（disposeAll、空闲自然退出、SIGTERM）时 SIGTERM → 宽限 1 秒 →
// SIGKILL 全杀并把终态同步写回索引（Windows 上走 taskkill /F /T 整树强杀）；
// 任务以 close（shell 退出且 stdio 排空完）落定，shell 退出后至多再等 8 秒排空，
// 到点按 shell 的退出码落定；新进程读到索引里仍是 running 的记录一律
// 改成 killed。后台任务不计入会话的「忙」（不阻止休眠，也不进 status/activity
// 的 running 折叠）。刷新推送不造命令：起跑/结束以 `zu.task` 自定义条目
// （phase: started/exited）经原生 `entry_appended` 到达页面；结束另有给模型的
// `zu.task.completion` 自定义消息（display 通知行，triggerTurn:false 不唤醒）。

/** 一个后台任务的状态：exited = 正常退出（带退出码），killed = 被信号终止（含 stop 与进程退出清理，exitCode 恒 null） */
export type BackgroundTaskStatus = "running" | "exited" | "killed";

/**
 * 一次后台 bash 任务（pi-harness/src/bgtasks.ts 的 BackgroundTask 原样镜像）。
 * `bytes` 是输出文件里保留的字节数（超上限后不再增长）；`droppedBytes` 是
 * 超过上限被丢弃的字节数（页面据此标「输出被截断」）。
 */
export interface ZuBackgroundTask {
  /** 每会话自增的短 id（`bg-1`、`bg-2`…）；唯一性由磁盘索引保证（重建后接着最大号往后编） */
  taskId: string;
  sessionId: string;
  command: string;
  cwd: string;
  status: BackgroundTaskStatus;
  /** 正常退出的退出码；running 与 killed 恒 null */
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  outputFile: string;
  /** 输出文件里保留的字节数（16 MiB 封顶） */
  bytes: number;
  /** 超过上限被丢弃的字节数 */
  droppedBytes: number;
}

/** `_zu/tasks/list` 命令；`id` 由 RpcClient 补 */
export interface TasksListCommand {
  type: "_zu/tasks/list";
  id?: string;
}

/**
 * `_zu/tasks/read` 命令；`id` 由 RpcClient 补。页面预览的固定间隔拉取道：
 * 从输出文件的字节偏移 `offset` 读最多 `maxBytes`（缺省 32 KiB、封顶
 * 256 KiB）个**原始字节**。offset 以字节计（不是字符），调用方以应答的
 * `nextOffset` 接力。
 */
export interface TasksReadCommand {
  type: "_zu/tasks/read";
  id?: string;
  taskId: string;
  /** 起始字节偏移；超过当前文件大小时 chunk 为空、nextOffset 原样返回 */
  offset: number;
  /** 本次最多读多少字节；缺省 32768、封顶 262144 */
  maxBytes?: number;
}

/** `_zu/tasks/stop` 命令；`id` 由 RpcClient 补 */
export interface TasksStopCommand {
  type: "_zu/tasks/stop";
  id?: string;
  taskId: string;
}

/** `_zu/tasks/list` 应答的 data：最近的在前 */
export interface TasksListData {
  tasks: ZuBackgroundTask[];
}

/**
 * `_zu/tasks/read` 应答的 data。`chunk` 是 base64（输出不是合法 UTF-8、或多
 * 字节字符被偏移切断时也不能坏——页面用流式 TextDecoder 解）；`size` 是当前
 * 文件字节数；`truncated` = 该任务曾有输出被上限丢弃（droppedBytes > 0）。
 * 未知 taskId 走 `success:false`，不带 data。
 */
export interface TasksReadData {
  taskId: string;
  status: BackgroundTaskStatus;
  /** 当前输出文件字节数 */
  size: number;
  /** 本次读到的字节（base64；空读为空串） */
  chunk: string;
  /** 下一次读取的字节偏移（= offset + 本块字节数；offset 超界时 = offset） */
  nextOffset: number;
  /** 任务终态时的退出码（killed 恒 null）；running 时 null */
  exitCode: number | null;
  /** 该任务曾有输出被上限丢弃 */
  truncated: boolean;
}

/** `_zu/tasks/stop` 应答的 data；已在终态的任务原样返回（不算错）。未知 taskId 走 `success:false` */
export interface TasksStopData {
  task: ZuBackgroundTask;
}

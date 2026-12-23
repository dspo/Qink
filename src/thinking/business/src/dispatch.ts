// 宿主控制命令分发（P0a，方案 §3.2）：宿主经 SessionHandle::PostCommand 注入的
// JSON 命令 → 既有 steering/follow-up 双队列与 RunScope（agent loop 的 drain 语义
// 完全复用 control.ts，本模块**只入队、不直插安全边界**，不新造队列）。
//
// 命令集：{cmd:"user_message"|"steer"|"follow_up"|"abort"|"close"|"get_commands"||
//          "approve"|"edit_user"|"retry_turn"|"fork_session"|"rewind_files", ...}
// 命令集：{cmd:"user_message"|"steer"|"follow_up"|"abort"|"close"|"get_commands"|"set_model", ...}
//   - set_model（P3 泳道 K，文件尾区块）：模型切换——pi-config 路由表校验 +
//     router-state 落盘（下一 run restore 生效；sanctioned 缓存重置语义不变）。
//   - user_message：空闲态（无活动 run）→ routes.startTurn 开新 turn；运行态按 pi
//     语义入 follow-up 队列（非打断；自然停止点 drain 后继续跑）。
//   - steer：运行态入 steering 队列（下一次模型请求边界 drain，中途改道）；空闲态
//     拒绝（ok:false——无处可改道，不静默重定向、不丢弃）。
//   - follow_up：运行态入 follow-up 队列；空闲态等价 user_message（停止后送达 =
//     新 turn）。
//   - abort：取消活动 run（RunScope.abort()；loop 侧 aborted 事件恰一次、分类沿用
//     既有守卫）；空闲态为幂等 no-op。
//   - close：交互式会话收尾（routes.close 由交互式入口接线；非方案必选命令，P0a
//     为测试/宿主接缝保留）。
//   - login / login_select / login_cancel（OpenCode）：登录表单/device flow/取消；
//   - get_models（source thinking|pi）：模型清单（thinking 用缓存+凭证并异步刷新）；
//   - get_usage：Go 订阅用量（无凭证/非 go 模型 ok:false）。
//   - get_commands：业务广告命令面（P0c，pi get_commands 等价）——routes.getCommands
//     由交互式入口接线（emit("commands", {items}) 回流宿主 ThinkingLink，与本地
//     内建合并出 suggest `/` 清单）；无接线拒绝（ok:false），不假装有命令面。
//   - approve（P3a，方案 §3.3）：审批决策回流（UI 审批卡 → ThinkingLink.approve →
//     PostCommand）——routes.approve 由交互式入口接线到 ApprovalGate.resolve；id 未
//     命中待决请求或 decision 非法 → ok:false（不静默吞没宿主误投）。
//   - set_approval（P3 泳道 J）：审批模式运行期切换（UI 审批面 →
//     ThinkingLink.setApprovalMode → PostCommand）——routes.setApproval 由交互式
//     入口接线到 ApprovalGate.setMode，会话存活期即时生效（新 open 的会话经
//     config["approval"] 初值下发，同一成员真源）；mode 非法或接线未挂 → ok:false。
//   - queue_list / queue_remove / queue_set_mode / queue_reorder / queue_clear /
//     queue_send_now（queue 面板运维面）：目标 = 运行态 scope.pending / 空闲停靠架
//     parkedQueue（run 落定统一停靠，下一 run 开头领取）；每次操作后经 routes.queueList
//     推最新快照（emit("queue",{items}) → ThinkingLink queueReady）。queue_edit 已退役
//     （编辑改走移回 composer）。send 入队冻结 quotes（与 turn 输入共享 wire 组装）。
//   - send（sendWithMode 三模式，文件尾区块）：{cmd:"send", text, quotes, mode}——
//     mode="queue" → 既有 follow-up 队列（空闲态开新 turn）；mode="steer" → 既有
//     steering 队列（安全边界 drain 语义不变，空闲态拒绝）；mode="interrupt" →
//     RunScope.abort（aborted 恰一次语义保留）+ 落定后开新 turn（复用
//     routes.startTurn；交互入口 runTurn 的 waiting 兜底衔接 abort 收尾与新 turn，
//     运行态与空闲门禁之间不留半做状态）。
//   - queue_set_mode（sendWithMode 面队列运维）：按 id 改队列元素发送模式
//    （steer↔queue），steering↔follow_up 泳道迁移复用双队列实例；改后推最新快照。
//   - set_access（访问模式二档）：{cmd:"set_access", mode:"full"|"sandbox"}——full =
//     宿主围栏关（world fence toggle 由 ThinkingLink 直调，不经本分发器）+ 审批
//     自动放行（routes.setAccess → ApprovalGate.setAccessFull）；sandbox = 现状
//    （围栏开 + 审批按 approvalMode 节奏）。会话存活期即时生效，新会话经
//     config["access"] 带初值；key/凭据面与 Pi 配置只读根不受 accessMode 影响。
//   - set_effort（推理力度，fix6）：{cmd:"set_effort", effort:"off"|"low"|"medium"|
//     "high"|"max"}——effort.ts EFFORT_BUDGET 键严格校验 → cfg.reasoningEffort 写回
//     （buildBody 每请求现取，下一请求即生效）+ effort_changed 事件回流 UI。
//
// 空闲判定复用 control.ts 的 currentRunScope()：agent loop 进入时设置、结束即清空
// （agent.ts run 结束处 setCurrentRunScope(undefined)），无额外状态。
import { currentRunScope, parkedQueue } from "./control.js";
import type { PendingMessageQueue, QueuedEntry, RunScope } from "./control.js";
import { createAbortController, emit } from "engine:runtime";
import type { AbortSignal } from "engine:runtime";
import { exec } from "engine:process";
import { exists } from "engine:jsonl";
import {
  absolute_path,
  create_dir,
  list_dir,
  read_file,
  write_file,
} from "engine:fs";
import type { DirEntry } from "engine:fs";
import * as session from "./session.js";
import type { ChatMessage, MessageEntry, SessionEntry } from "./session.js";
import type { ImageContent } from "./control.js";
import { findLoginProvider, listLoginProviders } from "./providers/opencode/registry.js";
import { cancelLogin, startDeviceLogin } from "./providers/opencode/login.js";
import {
  buildCatalogFromCache,
  currentSelectedModelKey,
  loadThinkingRoutesSync,
  markCurrentModels,
  refreshCatalog,
  refreshCatalogAndEmitModels,
} from "./providers/opencode/catalog.js";
import { hasCredential, saveApiCredential } from "./providers/opencode/auth_store.js";
import { isGoModelKey, refreshGoUsageAndEmit } from "./providers/opencode/usage.js";
import { abortAll, inflightCount, register, settleAll } from "./providers/inflight.js";

/** 宿主命令（PostCommand 注入的 JSON 反序列化形态）。 */
export interface HostCommand {
  cmd: string;
  /** user_message / steer / follow_up / send 的文本内容。 */
  text?: string;
  /** abort 的原因（透传业务分类；引擎侧不作解释）。 */
  reason?: string;
  /** user_message 的引用块（P0b-2，UI 篇 §10 schema；透传业务装配，不强校验）。 */
  quotes?: unknown;
  /**
   * user_message / steer / follow_up / send 携带的图片（issues-1222 #3）：线协议
   * RpcImageContent 同形 [{type:"image", data, mimeType}]（data 为归一化后的 base64，
   * 归一化归宿主 QML 侧）；与 text 至少其一非空（纯图可发）。形状守卫见 queuedInput。
   */
  images?: unknown;
  /** approve 的待决请求 id（control_request 载荷回传）；queue_remove / queue_set_mode / queue_reorder / queue_send_now 同用。 */
  id?: string;
  /** approve 的决策：allow / deny / allow_session（未知值 gate 侧拒绝）。 */
  decision?: string;
  // ---- edit 命令族（P3 泳道 I）----
  /** edit_user 的目标行（UI 冻结形状 "u<rowSeq>"/"a<rowSeq>"；透传 8-hex entry id 兼容）。 */
  rowId?: string;
  /** edit_user 的替换文本（重跑轮的新 user 消息内容）。 */
  newText?: string;
  /** retry_turn / rewind_files 的轮定位（轮序 "2"/"T2"/"turn:2"，或轮内 user 行 rowId）。 */
  turnId?: string;
  /** fork_session 的分支截断点行（缺省 = 当前 leaf 全量副本）。 */
  fromRowId?: string;
  /** rewind_files 的路径过滤（缺省 = 该轮检查点全量恢复）。 */
  paths?: unknown;
  /** set_approval 的审批模式（P3 泳道 J）：sandbox / ask（其他值分发侧拒绝）；
   *  send 的发送模式（sendWithMode 三模式）：interrupt / steer / queue；
   *  queue_set_mode 的目标模式：steer / queue；set_access 的访问档位：full / sandbox。 */
  mode?: string;
  /** set_model 的 provider id（P3 泳道 K；与 model 组成路由键 "provider/modelId"）。 */
  provider?: string;
  /** set_model 的模型 id（P3 泳道 K）。 */
  model?: string;
  /** get_models 的模型来源：thinking | pi。 */
  source?: string;
  /** login_api_key 的 api key（仅命令参数；绝不落日志/事件）。 */
  key?: string;
  /** set_effort 的推理力度档位（fix6）：off / low / medium / high / max（effort.ts 真源）。 */
  effort?: string;
  /** queue_reorder 目标位置的后一条同泳道条目 id（缺省/空串 = 泳道尾）。 */
  beforeId?: string;
}

/** 分发结果（业务面板/测试观测用；ok=false 时 error 说明原因）。 */
export interface DispatchResult {
  ok: boolean;
  /** 落点：队列、开新 turn、取消、no-op、收尾、命令面、审批、edit 族、模式切换、模型切换、队列观测。 */
  queued?:
    | "steering"
    | "follow_up"
    | "turn_start"
    | "abort"
    | "noop"
    | "close"
    | "commands"
    | "approve"
    | "edit_user"
    | "retry_turn"
    | "fork_session"
    | "rewind_files"
    | "set_approval"
    | "set_access"
    | "interrupt"
    | "model"
    | "set_effort"
    | "login"
    | "login_select"
    | "login_cancel"
    | "login_api_key"
    | "models"
    | "usage"
    | "queue"
    | "queue_send_now";
  error?: string;
}

/** 交互式宿主接线（空闲态开 turn / 会话收尾 / 广告命令面 / 审批决策 / queue 快照由交互式入口提供）。 */
export interface DispatchRoutes {
  /** 空闲态开新 turn（text 为空串 + images 非空 = 纯图消息）。 */
  startTurn?: (text: string, quotes?: unknown, images?: readonly ImageContent[]) => void;
  close?: () => void;
  /** get_commands 应答接线（P0c）：入口 emit("commands", {items}) 回流宿主。 */
  getCommands?: () => void;
  /** approve 决策接线（P3a）：入口接 ApprovalGate.resolve（命中返回 true）。 */
  approve?: (id: string, decision: string) => boolean;
  /**
   * edit 命令族回执（P3 泳道 I）：branch_cut / session_forked / files_rewound 事件。
   * 缺省落 engine:runtime 全局 emit（worker sink → ThinkingLink event 信号 → UI）；
   * 测试注入收集器覆写。接线面（agent.ts 交互入口）未传 → 自动走缺省，行为一致。
   */
  emitEvent?: (type: string, payload: Record<string, unknown>) => void;
  /** set_approval 模式接线（P3 泳道 J）：入口接 ApprovalGate.setMode（会话存活期即时生效）。 */
  setApproval?: (mode: "sandbox" | "ask") => void;
  /** set_access 档位接线（sendWithMode 面）：入口接 ApprovalGate.setAccessFull（宿主 world 围栏 toggle 由 ThinkingLink 直调，不经本分发器）。 */
  setAccess?: (mode: "full" | "sandbox") => void;
  /**
   * queue 快照接线（P3-H）：入口 emit("queue", {items}) 回流宿主（ThinkingLink
   * queueReady）。入队/改写/摘除/迁移后由 dispatcher 主动推一份最新快照——UI 面板
   * 免轮询；接线未挂（非交互会话）时 queue 族命令拒绝，不假装有面板。
   * items 元素携 mode（sendWithMode 三模式面：steer/queue；lane 序 = drain 序）。
   */
  queueList?: (items: readonly QueuedEntry[]) => void;
}

// 命令文本 + 引用批注 → 队列 wire 消息 / 可见正文 / 冻结批注（与 turn 输入共享装配；
// content 含 <quote> 引用块，text 供面板展示与编辑移回，quotes 随条目冻结）。
interface QueuedInput {
  message: ChatMessage;
  quotes: unknown[];
  text: string;
  /** 校验后的图片块（无图为空数组；message.content 有图时为块数组）。 */
  images: ImageContent[];
}

/**
 * 宿主 images 字段形状守卫（issues-1222 #3）：非数组/缺省 → []（无图）；数组元素每项
 * 须为 {type:"image", data:string, mimeType:string}（data/mimeType 非空串），任一项
 * 非法 → null（dispatch 侧报 invalid_images，不静默丢图/截断）。
 */
export function parseImages(raw: unknown): ImageContent[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const out: ImageContent[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) return null;
    const block = item as { type?: unknown; data?: unknown; mimeType?: unknown };
    if (block.type !== "image" || typeof block.data !== "string" || block.data === "")
      return null;
    if (typeof block.mimeType !== "string" || block.mimeType === "") return null;
    out.push({ type: "image", data: block.data, mimeType: block.mimeType });
  }
  return out;
}

/**
 * 发送类命令（user_message / steer / follow_up / send）的输入装配 + 校验：合法 →
 * QueuedInput；text 与 images 皆空 → "missing_text"；images 形状非法 → "invalid_images"
 * （string 返回即错误码；与既有 missing_text 应答形状一致）。
 */
function acceptQueuedInput(cmd: HostCommand): QueuedInput | string {
  const parsedImages = parseImages(cmd.images);
  if (parsedImages === null) return "invalid_images";
  const hasImages = parsedImages.length > 0;
  const text = typeof cmd.text === "string" ? cmd.text : "";
  if (text === "" && !hasImages) return "missing_text";
  const quotes = Array.isArray(cmd.quotes) ? cmd.quotes : [];
  return {
    message: session.buildUserTurnMessage(text, quotes, parsedImages),
    quotes,
    text,
    images: parsedImages,
  };
}

// 队列运维目标：scope 存在（含 aborted 换手前窗口）→ scope.pending；scope 已清空
// （run 落定原子换手之后/空闲）→ 会话级 parkedQueue。候选与 UI 快照同一份，无窗口。
function queueTarget(scope: RunScope | undefined): PendingMessageQueue {
  return scope !== undefined ? scope.pending : parkedQueue;
}

// 解析宿主命令 JSON（畸形输入返回 null，不抛异常穿越分发边界）。
export function parseCommand(json: string): HostCommand | null {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null || typeof (v as HostCommand).cmd !== "string") {
    return null;
  }
  return v as HostCommand;
}

// ---- edit 命令族（P3 泳道 I：用户行 edit / 轮 retry / 会话 fork / 文件 rewind）----
//
// 分支语义（session.ts v3 树，append-only 不变量不破）：
//   - edit_user / retry_turn：分支切 = navigateTo(轮首 user entry 的 parent)（轮首为根
//     → resetLeaf(null) 新根分支）+ appendBranchSummary 记账被弃 leaf，随后经既有
//     routes.startTurn 重跑（新 user 消息 parentId = 切点 → 新分支；旧行字节不动）。
//     仅空闲态（无活动 run）可切——运行中切支会撕裂在途上下文，拒绝不假装。
//   - fork_session：session.forkSession 复制 root→fromRowId 到**新文件**（新 session
//     id，header.parentSession = 源路径；entry id/parentId 原样保留），源文件零写入；
//     回执 session_forked 携 newSessionId，UI 决定是否 open 切换（本层不切活跃会话）。
//   - rewind_files：轮前检查点恢复。检查点在 edit 族**切支前**与 dispatch 驱动的每轮
//     turn 起跑前捕获（用户消息先经本分发器 → 起跑点全量可见）：把工作区快照副本写入
//     cwd/.steer/thinking/checkpoints/<sessionId>/<gen>/，manifest 记 parentEntryId +
//     preText；rewind 时按「目标轮 user entry 的 parentId + 原文」精确命中（轮序漂移
//     免疫）。恢复经 engine:fs（ExecutionWorld 围栏内）逐文件副本回写，路径必须在
//     cwd 之下（围栏双保险断言），**不得越围栏**。
//
// 检查点面（最小正确面）：全工作区走树快照（帽内：条目 500 / 单文件 1 MiB / 深 8；
// 跳过 .git、.steer、node_modules），二进制/超限/不可读文件记 skipped 不阻断。未捕获
// 到检查点的轮 rewind 报 no_checkpoint（不静默 no-op）。
//
// 回执事件（经 emitEvent → worker sink → ThinkingLink event 信号；冻结 event 面
// 不改签名，payload 携 kind 语义同 control_request 惯例）：
//   branch_cut{op, rowId|turnId, abandonedLeaf} / session_forked{newSessionId,
//   sourceSessionId, fromRowId, path} / files_rewound{turnId, restored, skipped}。

// edit 族会话落盘路径：交互入口 realm 里 cfg.sessionPath 即会话 JSONL。agent.ts 本 PR
// 禁碰（接线零改动），模块级 configureEditOps 供测试/宿主显式注入；缺省回落
// globalThis.__config.sessionPath（与 agent.ts 的 cfg 同源同值）。
let editOpsSessionPath: string | null = null;

/** 显式注入 edit 族会话路径（测试/多会话宿主；优先于 __config 回落）。 */
export function configureEditOps(sessionPath: string): void {
  editOpsSessionPath = sessionPath;
}

function editSessionPath(): string | null {
  if (editOpsSessionPath !== null && editOpsSessionPath !== "") return editOpsSessionPath;
  const cfg = (globalThis as { __config?: Record<string, string | undefined> }).__config;
  const p = cfg?.sessionPath;
  return typeof p === "string" && p !== "" ? p : null;
}

// 检查点根（cwd 围栏内的稳定路径，会话 JSONL 同族目录约定）。
const CHECKPOINT_ROOT = "/.steer/thinking/checkpoints/";
// 走树快照帽：条目总数 / 单文件字节 / 目录深度。
const CHECKPOINT_MAX_ENTRIES = 500;
const CHECKPOINT_MAX_FILE_BYTES = 1024 * 1024;
const CHECKPOINT_MAX_DEPTH = 8;
// 快照走树跳过的目录名（会话/检查点自身与包管理目录；.git 交给版本控制语义）。
const CHECKPOINT_SKIP_DIRS = new Set([".git", ".steer", "node_modules"]);

// 运行态守卫：活动 run 存在且未取消 → edit 族一律拒绝（切支/分叉都不假装可中途做）。
function editFamilyBusy(): boolean {
  const scope: RunScope | undefined = currentRunScope();
  return scope !== undefined && !scope.aborted;
}

/** rowId（UI 冻结形状 "u<rowSeq>"/"a<rowSeq>"，回放确定性 id）→ entry；8-hex entry id 兼容透传。 */
function resolveRowRef(path: string, rowId: unknown): SessionEntry | null {
  if (typeof rowId !== "string" || rowId === "") return null;
  const seq = /^([ua])(\d+)$/.exec(rowId);
  if (seq !== null) {
    // B-4：序号越界/命中无 id 行时回退 findEntry——8-hex entry id（live 行随
    // 落盘发行的 entryId）可能撞 "a1234567" 这类前缀数字形状，两路都要可达
    const byRow = session.entryAtRow(path, Number(seq[2]));
    if (byRow !== null) return byRow;
  }
  return session.findEntry(path, rowId);
}

/**
 * turnId → 轮首 user entry。轮序形态（TranscriptStore turnHeader 的 turnId：
 * live 业务序号 "1"/"2"（N-3：turnId 即 ev.turn）、隐式开轮兜底 "T1"…（B-4 两
 * 形态都解析）、mock "t1"…、回放 "turn:<id>"）= 活跃分支第 n 条 user 消息（1 起）；
 * 亦接受轮内 user 行 rowId（"u<rowSeq>"）直接定位。未解析/非 user 消息 → null。
 */
function resolveTurnStart(path: string, turnId: unknown): MessageEntry | null {
  const raw = typeof turnId === "string" ? turnId : "";
  if (raw === "") return null;
  const seq = /^u(\d+)$/.exec(raw);
  if (seq !== null) {
    const e = session.entryAtRow(path, Number(seq[1]));
    return e !== null && e.type === "message" && e.message.role === "user" ? e : null;
  }
  const ordinal =
    /^(?:[Tt]urn:?)(\d+)$/.exec(raw) ??
    /^[Tt](\d+)$/.exec(raw) ?? // B-4："T1"（store 隐式开轮兜底形状）
    (/^\d+$/.test(raw) ? [raw, raw] : null);
  if (ordinal === null) return null;
  const users = session.userMessagesOnBranch(path);
  const at = Number(ordinal[1]) - 1;
  return at >= 0 && at < users.length ? users[at] : null;
}

// 围栏双保险：resolved 路径必须落在 cwd 之下（engine:fs 已围栏，此处业务面再断言）。
function underCwd(cwd: string, p: string): boolean {
  const base = absolute_path(cwd);
  const resolved = absolute_path(p);
  return resolved === base || resolved.startsWith(base.endsWith("/") ? base : base + "/");
}

// 被弃分支 / 轮前工作区走树快照：返回 {path → 内容}（帽内；不可读文件跳过）。
function snapshotWorkspace(cwd: string): { files: Map<string, string>; skipped: number } {
  const files = new Map<string, string>();
  let skipped = 0;
  const todo: Array<{ dir: string; depth: number }> = [{ dir: cwd, depth: 0 }];
  while (todo.length > 0 && files.size < CHECKPOINT_MAX_ENTRIES) {
    const cur = todo.pop() as { dir: string; depth: number };
    let entries: DirEntry[];
    try {
      entries = list_dir(cur.dir);
    } catch {
      skipped++;
      continue;
    }
    for (const e of entries) {
      if (files.size >= CHECKPOINT_MAX_ENTRIES) break;
      const full = cur.dir + (cur.dir.endsWith("/") ? "" : "/") + e.name;
      if (e.isDir) {
        if (CHECKPOINT_SKIP_DIRS.has(e.name) || cur.depth + 1 >= CHECKPOINT_MAX_DEPTH) continue;
        todo.push({ dir: full, depth: cur.depth + 1 });
        continue;
      }
      if (e.size > CHECKPOINT_MAX_FILE_BYTES) {
        skipped++;
        continue;
      }
      try {
        files.set(full, read_file(full));
      } catch {
        skipped++; // 二进制/不可读文件不阻断检查点（最小正确面：文本快照）
      }
    }
  }
  return { files, skipped };
}

interface CheckpointManifest {
  version: 1;
  sessionId: string;
  /** 起跑点：即将追加的 user 消息的 parentId（rewind 按它 + preText 精确命中）。 */
  parentEntryId: string | null;
  /** 即将发送的轮文本（edit/retry = 新/原文；普通 user_message = 待发文本）。 */
  preText: string;
  op: string;
  at: string;
  files: Array<{ path: string; file: string }>;
  skipped: number;
}

/**
 * 轮前检查点捕获（edit 族切支前 / dispatch 驱动 turn 起跑前调用）。写入
 * cwd 下检查点目录：manifest.json + f<i> 副本；cwd 之外路径不进快照（围栏断言）。
 * 会话无 cwd / 无可快照文件 → no-op（返回 null；rewind 侧如实报 no_checkpoint）。
 */
function captureTurnCheckpoint(
  path: string,
  parentEntryId: string | null,
  preText: string,
  op: string,
): string | null {
  const meta = session.meta(path);
  if (meta === null || typeof meta.cwd !== "string" || meta.cwd === "") return null;
  const cwd = meta.cwd;
  const snap = snapshotWorkspace(cwd);
  if (snap.files.size === 0) return null;
  const root = cwd + CHECKPOINT_ROOT + (meta.id ?? "unknown");
  const dir = root + "/" + session.genId();
  create_dir(dir);
  const manifest: CheckpointManifest = {
    version: 1,
    sessionId: meta.id ?? "unknown",
    parentEntryId,
    preText,
    op,
    at: new Date().toISOString(),
    files: [],
    skipped: snap.skipped,
  };
  let i = 0;
  for (const [p, content] of snap.files) {
    if (!underCwd(cwd, p)) continue; // 围栏断言：cwd 之外不进快照
    const name = "f" + i++;
    write_file(dir + "/" + name, content);
    manifest.files.push({ path: p, file: name });
  }
  if (manifest.files.length === 0) return null;
  write_file(dir + "/manifest.json", JSON.stringify(manifest));
  return dir;
}

/** 读取一个检查点目录的 manifest（坏/缺 → null）。 */
function readCheckpoint(dir: string): CheckpointManifest | null {
  try {
    const parsed: unknown = JSON.parse(read_file(dir + "/manifest.json"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as CheckpointManifest).version === 1 &&
      Array.isArray((parsed as CheckpointManifest).files)
    ) {
      return parsed as CheckpointManifest;
    }
  } catch {
    // 坏 manifest 视同无检查点
  }
  return null;
}

/**
 * rewind_files 落地面：按「轮首 user entry 的 parentId + 原文」命中检查点（同一轮可能
 * 有多个历史检查点，取 at 最新），恢复 paths 过滤后的文件副本（engine:fs 围栏内回写；
 * cwd 之外路径拒绝恢复）。返回 {restored, skipped}；无命中 → null（no_checkpoint）。
 */
function rewindTurnFiles(
  path: string,
  turnStart: MessageEntry,
  paths: unknown,
): { restored: string[]; skipped: number } | null {
  const meta = session.meta(path);
  if (meta === null || typeof meta.cwd !== "string" || meta.cwd === "") return null;
  const cwd = meta.cwd;
  const root = cwd + CHECKPOINT_ROOT + (meta.id ?? "unknown");
  let dirs: DirEntry[];
  try {
    dirs = list_dir(root);
  } catch {
    return null;
  }
  const wanted = Array.isArray(paths)
    ? (paths as unknown[]).filter((p): p is string => typeof p === "string")
    : null;
  // 命中键：parentEntryId 精确命中（轮未切支时）或 preText 兜底（edit/retry 已切支，
  // 新轮首 parentId = branch_summary entry，切前检查点按 parent 永不命中——轮文本
  // 兜底，多检查点同文时 latest-wins）。同文多轮的跨轮误命中由 latest-wins 收敛
  // （P3 长尾最小正确面，文档化残差）。
  const turnText = session.messageTextOf(turnStart);
  let best: CheckpointManifest | null = null;
  let bestDir = "";
  for (const d of dirs) {
    if (!d.isDir) continue;
    const dir = root + "/" + d.name;
    const m = readCheckpoint(dir);
    if (m === null) continue;
    if (m.parentEntryId !== turnStart.parentId && m.preText !== turnText) continue;
    if (best === null || m.at > best.at) {
      best = m;
      bestDir = dir;
    }
  }
  if (best === null) return null;
  const restored: string[] = [];
  let skipped = 0;
  for (const f of best.files) {
    if (wanted !== null && !wanted.includes(f.path)) continue;
    if (!underCwd(cwd, f.path)) {
      skipped++;
      continue;
    }
    try {
      write_file(f.path, read_file(bestDir + "/" + f.file));
      restored.push(f.path);
    } catch {
      skipped++;
    }
  }
  return { restored, skipped };
}

// 分支切（append-only 唯一许可面）：navigateTo 切点 + branch_summary 记账被弃 leaf。
// 轮首为根（parentId=null）→ resetLeaf(null)：下一次 append 成为新根，旧树整支保留。
function cutBranchForRerun(path: string, turnStart: MessageEntry, note: string): void {
  if (turnStart.parentId === null) session.resetLeaf(path, null);
  else session.navigateTo(path, turnStart.parentId);
  session.appendBranchSummary(path, { fromId: turnStart.id, summary: note });
}

// edit 族回执：接线覆写优先（测试收集器），缺省 engine:runtime 全局 emit（worker sink
// → ThinkingLink event 信号 → UI；冻结契约面不变）。
function notifyEditEvent(
  routes: DispatchRoutes,
  type: string,
  payload: Record<string, unknown>,
): void {
  if (routes.emitEvent !== undefined) routes.emitEvent(type, payload);
  else emit(type, payload);
}

// 空闲态开新 turn 的公共路径（user_message / send 的 queue·interrupt 空闲分支）：
// 起跑点在分发器全量可见 → 轮前检查点（rewind_files 恢复源）+ routes.startTurn；
// 无接线拒绝（idle_no_startTurn），不静默丢弃。op 记入检查点 manifest 便于溯源。
function startIdleTurn(routes: DispatchRoutes, cmd: HostCommand, op: string): DispatchResult {
  if (routes.startTurn === undefined) return { ok: false, error: "idle_no_startTurn" };
  const spath0 = editSessionPath();
  const text = typeof cmd.text === "string" ? cmd.text : "";
  const images = parseImages(cmd.images) ?? [];
  if (spath0 !== null) {
    captureTurnCheckpoint(spath0, session.leafId(spath0), text, op);
  }
  routes.startTurn(text, cmd.quotes, images);
  return { ok: true, queued: "turn_start" };
}

/**
 * 分发一条宿主命令到活动 run 的待发队列（或宿主接线回调）。
 * 线程模型：引擎保证 onCommand 回调在会话 worker 线程串行到达；本函数同步执行。
 */
export function handleCommand(json: string, routes: DispatchRoutes = {}): DispatchResult {
  const cmd = parseCommand(json);
  if (cmd === null) return { ok: false, error: "bad_command_json" };
  const scope: RunScope | undefined = currentRunScope();
  switch (cmd.cmd) {
    case "user_message": {
      const input = acceptQueuedInput(cmd);
      if (typeof input === "string") return { ok: false, error: input };
      if (scope === undefined || scope.aborted) {
        // 空闲态：开新 turn（宿主接线；无接线 → 拒绝，不静默丢弃）。quotes（UI 篇
        // §10 引用块 schema）随 turn 注入，业务以引用块形式进 prompt。轮前检查点
        // （P3 泳道 I）与 send 共用 startIdleTurn——语义逐位不变（op 记账不同）。
        return startIdleTurn(routes, cmd, "user_message");
      }
      scope.pending.followUp(input.message, "queue", input.quotes, input.text, input.images);
      routes.queueList?.(scope.pending.listQueued());
      return { ok: true, queued: "follow_up" };
    }
    case "steer": {
      const input = acceptQueuedInput(cmd);
      if (typeof input === "string") return { ok: false, error: input };
      if (scope === undefined || scope.aborted) return { ok: false, error: "idle_no_run" };
      scope.pending.steer(input.message, "steer", input.quotes, input.text, input.images);
      routes.queueList?.(scope.pending.listQueued());
      return { ok: true, queued: "steering" };
    }
    case "follow_up": {
      const input = acceptQueuedInput(cmd);
      if (typeof input === "string") return { ok: false, error: input };
      if (scope === undefined || scope.aborted) {
        if (routes.startTurn === undefined) return { ok: false, error: "idle_no_startTurn" };
        routes.startTurn(input.text, input.quotes, input.images);
        return { ok: true, queued: "turn_start" };
      }
      scope.pending.followUp(input.message, "queue", input.quotes, input.text, input.images);
      routes.queueList?.(scope.pending.listQueued());
      return { ok: true, queued: "follow_up" };
    }
    case "send": {
      // sendWithMode 三模式：queue → follow-up 队列；steer → steering 队列；
      // interrupt → abort + 落定后新 turn。mode 严格校验；队列条目冻结 quotes。
      const input = acceptQueuedInput(cmd);
      if (typeof input === "string") return { ok: false, error: input };
      if (cmd.mode !== "interrupt" && cmd.mode !== "steer" && cmd.mode !== "queue")
        return { ok: false, error: "invalid_mode" };
      if (cmd.mode === "steer") {
        // 中途改道：空闲态无处可改道（同既有 steer，拒绝不重定向）。
        if (scope === undefined || scope.aborted) return { ok: false, error: "idle_no_run" };
        scope.pending.steer(input.message, "steer", input.quotes, input.text, input.images);
        routes.queueList?.(scope.pending.listQueued());
        return { ok: true, queued: "steering" };
      }
      if (cmd.mode === "interrupt") {
        // 空闲态：无可打断，直接开新 turn（门禁衔接——不打断、不空 abort）。
        if (scope === undefined || scope.aborted) return startIdleTurn(routes, cmd, "send_interrupt");
        // 运行态：先确认新 turn 可落地（无接线拒绝，绝不只 abort 不投递——不留半做
        // 状态），再 abort（aborted 恰一次语义保留）并复用 startTurn 预约新 turn
        //（交互入口 runTurn 的 waiting 兜底：本 run 落定后自动开新 turn）。轮前检查
        // 点在此刻捕获。剩余队列由旧 run 落定停靠架保留、新 run 开头领取。
        if (routes.startTurn === undefined) return { ok: false, error: "idle_no_startTurn" };
        const spathI = editSessionPath();
        if (spathI !== null) {
          captureTurnCheckpoint(spathI, session.leafId(spathI), input.text, "send_interrupt");
        }
        scope.abort();
        routes.startTurn(input.text, input.quotes, input.images);
        return { ok: true, queued: "interrupt" };
      }
      // mode === "queue"：空闲态开新 turn；运行态入 follow-up 队列（自然停止点送达）。
      if (scope === undefined || scope.aborted) return startIdleTurn(routes, cmd, "send_queue");
      scope.pending.followUp(input.message, "queue", input.quotes, input.text, input.images);
      routes.queueList?.(scope.pending.listQueued());
      return { ok: true, queued: "follow_up" };
    }
    case "queue_list": {
      // 待发快照：运行态活动队列 / 空闲停靠架；接线未挂 → 拒绝，不假装有面板。
      if (routes.queueList === undefined) return { ok: false, error: "idle_no_queueList" };
      routes.queueList(queueTarget(scope).listQueued());
      return { ok: true, queued: "queue" };
    }
    case "queue_remove": {
      // 按 id 摘除一条待发消息（运行态活动队列 / 空闲停靠架）；摘除后推最新快照。
      if (typeof cmd.id !== "string" || cmd.id === "") return { ok: false, error: "missing_id" };
      const q = queueTarget(scope);
      if (!q.removeQueued(cmd.id)) return { ok: false, error: "unknown_queue_item" };
      routes.queueList?.(q.listQueued());
      return { ok: true, queued: "queue" };
    }
    case "queue_set_mode": {
      // 按 id 改发送模式（steer↔queue）：steering↔follow_up 泳道迁移复用双队列实例；
      // 运行态活动队列 / 空闲停靠架均可操作；改后推最新快照。
      if (typeof cmd.id !== "string" || cmd.id === "") return { ok: false, error: "missing_id" };
      if (cmd.mode !== "steer" && cmd.mode !== "queue")
        return { ok: false, error: "invalid_mode" };
      const q = queueTarget(scope);
      if (!q.setQueuedMode(cmd.id, cmd.mode))
        return { ok: false, error: "unknown_queue_item" };
      routes.queueList?.(q.listQueued());
      return { ok: true, queued: "queue" };
    }
    case "queue_reorder": {
      // 同泳道重排：移到 beforeId 之前（""=泳道尾）；跨泳道/未知拒绝。
      if (typeof cmd.id !== "string" || cmd.id === "") return { ok: false, error: "missing_id" };
      const q = queueTarget(scope);
      const beforeId = typeof cmd.beforeId === "string" ? cmd.beforeId : "";
      const result = q.reorderQueued(cmd.id, beforeId);
      if (result === "unknown_id" || result === "unknown_before")
        return { ok: false, error: "unknown_queue_item" };
      if (result === "cross_lane") return { ok: false, error: "cross_lane" };
      if (result === "ok") routes.queueList?.(q.listQueued());
      return { ok: true, queued: "queue" };
    }
    case "queue_clear": {
      // 清空全部待发（运行态活动队列 / 空闲停靠架）；推空快照。
      const q = queueTarget(scope);
      q.clearQueued();
      routes.queueList?.(q.listQueued());
      return { ok: true, queued: "queue" };
    }
    case "queue_send_now": {
      // 立即发送某条：摘条目与起跑同一命令处理器内原子完成。运行态 = 打断接管
      //（检查点 → abort → startTurn；其余条目由落定停靠→新 run 领取）；空闲 =
      // 摘停靠条目 → startIdleTurn（剩余停靠条目由新 run 开头领取）。
      if (typeof cmd.id !== "string" || cmd.id === "") return { ok: false, error: "missing_id" };
      if (routes.startTurn === undefined) return { ok: false, error: "idle_no_startTurn" };
      const q = queueTarget(scope);
      const entry = q.listQueued().find((item) => item.id === cmd.id);
      if (entry === undefined) return { ok: false, error: "unknown_queue_item" };
      if (scope !== undefined && !scope.aborted) {
        const spathQ = editSessionPath();
        if (spathQ !== null) {
          captureTurnCheckpoint(spathQ, session.leafId(spathQ), entry.text, "queue_send_now");
        }
        q.removeQueued(cmd.id);
        routes.queueList?.(q.listQueued());
        scope.abort();
        routes.startTurn(entry.text, entry.quotes, entry.images);
        return { ok: true, queued: "queue_send_now" };
      }
      q.removeQueued(cmd.id);
      routes.queueList?.(q.listQueued());
      return startIdleTurn(
        routes,
        { cmd: "queue_send_now", text: entry.text, quotes: entry.quotes, images: entry.images },
        "queue_send_now",
      );
    }
    case "abort": {
      if (scope === undefined || scope.aborted) return { ok: true, queued: "noop" }; // 幂等
      scope.abort(); // RunScope → 引擎 AbortController：stream/tools/hooks 全线取消
      return { ok: true, queued: "abort" };
    }
    case "close": {
      if (routes.close === undefined) return { ok: false, error: "idle_no_close" };
      const closeRoute = routes.close;
      // 先 abort 全部在途作业（login/usage/queryPiModels/catalog refresh），等全部
      // settle 后再收尾 routes.close（无在途作业时同步收尾，保持既有调用时序）。
      abortAll();
      if (inflightCount() === 0) {
        closeRoute();
      } else {
        const finish = (): void => closeRoute();
        void settleAll().then(finish, finish);
      }
      return { ok: true, queued: "close" };
    }
    case "get_commands": {
      // 广告命令面（P0c）：只声明能力，不执行——宿主 suggest `/` 清单源；执行命令
      // 仍走 user_message 文本（`/compact` 等）或后续命令化接线。
      if (routes.getCommands === undefined) return { ok: false, error: "idle_no_getCommands" };
      routes.getCommands();
      return { ok: true, queued: "commands" };
    }
    case "approve": {
      // 审批决策回流（P3a）：id/decision 必备；接线未挂（非交互会话）→ 拒绝，
      // 不假装有审批通道；gate 未命中待决 id → unknown_request（宿主误投可见）。
      if (typeof cmd.id !== "string" || cmd.id === "" || typeof cmd.decision !== "string")
        return { ok: false, error: "missing_id_or_decision" };
      if (routes.approve === undefined) return { ok: false, error: "idle_no_approve" };
      const resolved = routes.approve(cmd.id, cmd.decision);
      return resolved ? { ok: true, queued: "approve" } : { ok: false, error: "unknown_request" };
    }
    case "edit_user": {
      // 用户行编辑（P3 泳道 I）：分支切到该行之前 + 新文本重跑。运行态拒绝（切支
      // 撕裂在途上下文）；rowId 未命中/非 user 消息 → unknown_row；无 startTurn
      // 接线先拒绝再切支（切支不可逆，不留半做状态）。
      if (editFamilyBusy()) return { ok: false, error: "busy_run" };
      const spath = editSessionPath();
      if (spath === null) return { ok: false, error: "idle_no_session_path" };
      if (typeof cmd.newText !== "string" || cmd.newText === "")
        return { ok: false, error: "missing_text" };
      const row = resolveRowRef(spath, cmd.rowId);
      if (row === null || row.type !== "message" || row.message.role !== "user")
        return { ok: false, error: "unknown_row" };
      if (routes.startTurn === undefined) return { ok: false, error: "idle_no_startTurn" };
      const abandonedLeaf = session.leafId(spath);
      captureTurnCheckpoint(spath, row.parentId, cmd.newText, "edit_user");
      cutBranchForRerun(spath, row, "（用户编辑了此前的消息，重跑后续轮；被弃分支可经 rewind_files 恢复文件）");
      routes.startTurn(cmd.newText, cmd.quotes);
      notifyEditEvent(routes, "branch_cut", {
        op: "edit_user",
        rowId: cmd.rowId,
        abandonedLeaf,
      });
      return { ok: true, queued: "edit_user" };
    }
    case "retry_turn": {
      // 轮重试（P3 泳道 I）：截断至轮首 + 原文重跑。轮定位语义见 resolveTurnStart。
      if (editFamilyBusy()) return { ok: false, error: "busy_run" };
      const spath = editSessionPath();
      if (spath === null) return { ok: false, error: "idle_no_session_path" };
      const turnStart = resolveTurnStart(spath, cmd.turnId);
      if (turnStart === null) return { ok: false, error: "unknown_turn" };
      const rerunText = session.messageTextOf(turnStart);
      if (rerunText === "") return { ok: false, error: "unsupported_content" };
      if (routes.startTurn === undefined) return { ok: false, error: "idle_no_startTurn" };
      const abandonedLeaf = session.leafId(spath);
      captureTurnCheckpoint(spath, turnStart.parentId, rerunText, "retry_turn");
      cutBranchForRerun(spath, turnStart, "（用户重试了此轮，重跑后续；被弃分支可经 rewind_files 恢复文件）");
      routes.startTurn(rerunText);
      notifyEditEvent(routes, "branch_cut", {
        op: "retry_turn",
        turnId: cmd.turnId,
        abandonedLeaf,
      });
      return { ok: true, queued: "retry_turn" };
    }
    case "fork_session": {
      // 会话分叉（P3 泳道 I）：root→fromRowId 复制到新文件（新 session id），源文件
      // 零写入（append-only 不变量天然成立）；fromRowId 缺省 = 当前 leaf 全量副本。
      // 回执 session_forked 携 newSessionId；不切换活跃会话（open 决策归 UI）。
      if (editFamilyBusy()) return { ok: false, error: "busy_run" };
      const spath = editSessionPath();
      if (spath === null) return { ok: false, error: "idle_no_session_path" };
      let fromEntry: SessionEntry | null = null;
      if (cmd.fromRowId !== undefined) {
        fromEntry = resolveRowRef(spath, cmd.fromRowId);
        if (fromEntry === null) return { ok: false, error: "unknown_row" };
      }
      const slash = spath.lastIndexOf("/");
      if (slash <= 0) return { ok: false, error: "bad_session_path" };
      const dir = spath.slice(0, slash);
      let dst = "";
      let newId = "";
      for (let attempt = 0; attempt < 8; attempt++) {
        newId = session.genId();
        dst = dir + "/" + newId + ".jsonl";
        if (!exists(dst)) break;
      }
      if (dst === "" || exists(dst)) return { ok: false, error: "fork_id_exhausted" };
      const newSessionId = session.forkSession(
        spath,
        dst,
        fromEntry !== null ? { fromId: fromEntry.id } : undefined,
      );
      const sourceSessionId = session.meta(spath)?.id ?? "";
      notifyEditEvent(routes, "session_forked", {
        newSessionId,
        sourceSessionId,
        fromRowId: cmd.fromRowId ?? null,
        path: dst,
      });
      return { ok: true, queued: "fork_session" };
    }
    case "rewind_files": {
      // 文件回卷（P3 泳道 I）：轮前检查点副本恢复（engine:fs 围栏内，路径必须落
      // cwd 之下）；无命中检查点 → no_checkpoint（如实拒绝，不静默 no-op）。
      if (editFamilyBusy()) return { ok: false, error: "busy_run" };
      const spath = editSessionPath();
      if (spath === null) return { ok: false, error: "idle_no_session_path" };
      const turnStart = resolveTurnStart(spath, cmd.turnId);
      if (turnStart === null) return { ok: false, error: "unknown_turn" };
      const outcome = rewindTurnFiles(spath, turnStart, cmd.paths);
      if (outcome === null) return { ok: false, error: "no_checkpoint" };
      notifyEditEvent(routes, "files_rewound", {
        turnId: cmd.turnId,
        restored: outcome.restored,
        skipped: outcome.skipped,
      });
      return { ok: true, queued: "rewind_files" };
    }
    case "set_approval": {
      // 审批模式运行期切换（P3 泳道 J）：mode 合法值只有 sandbox / ask（与
      // ApprovalGate.setMode 的归一同口径，分发侧先拒非法值，不静默归一）；
      // 接线未挂（非交互会话）→ 拒绝，与 approve 同纪律。
      if (cmd.mode !== "sandbox" && cmd.mode !== "ask")
        return { ok: false, error: "invalid_mode" };
      if (routes.setApproval === undefined) return { ok: false, error: "idle_no_setApproval" };
      routes.setApproval(cmd.mode);
      return { ok: true, queued: "set_approval" };
    }
    case "set_access": {
      // 访问模式二档（文件尾区块）：mode 合法值只有 full / sandbox（分发侧先拒非法
      // 值，不静默归一）；接线未挂（非交互会话）→ 拒绝，与 set_approval 同纪律。
      // gate.setAccessFull（审批自动放行面）经此生效；宿主 world 围栏 toggle 由
      // ThinkingLink.setAccessMode 直调（不经本分发器——围栏是宿主资产）。
      if (cmd.mode !== "full" && cmd.mode !== "sandbox")
        return { ok: false, error: "invalid_mode" };
      if (routes.setAccess === undefined) return { ok: false, error: "idle_no_setAccess" };
      routes.setAccess(cmd.mode);
      return { ok: true, queued: "set_access" };
    }
    case "set_effort": {
      // 推理力度运行期切换（fix6，effort 选择器）：档位以 effort.ts EFFORT_BUDGET 键
      // 为准严格校验（不静默归一，与 set_approval/set_access 同纪律）；接线无需宿主
      // 路由——真源是 globalThis.__config.reasoningEffort，buildBody 每请求现取
      //（effortBudgetOf），会话存活期即时生效。effort_changed 事件回流 UI 徽标
      //（ThinkingLink event 信号 → Composer 镜像）。
      if (!isEffortLevel(cmd.effort)) return { ok: false, error: "invalid_effort" };
      const effortCfg = (globalThis as { __config?: Record<string, string | undefined> }).__config;
      if (effortCfg === undefined) return { ok: false, error: "no_config" };
      effortCfg.reasoningEffort = cmd.effort;
      emit("effort_changed", { effort: cmd.effort });
      return { ok: true, queued: "set_effort" };
    }
    case "set_model": {
      // 模型切换（P3 泳道 K）：见文件尾区块注释——路由表校验 → router-state
      // custom entry 落盘 → 下一 run restore 生效（sanctioned 缓存重置语义在
      // agent.ts 既有 restore 路径，事件面 model_fallback 不变 + model_switched）。
      // 校验面 = pi 路由 ∪ OpenCode thinking 路由（缓存同步读取）。
      const targetKey = setModelTargetKey(cmd);
      if (targetKey === null) return { ok: false, error: "missing_model" };
      const routesTable: Record<string, unknown> = {
        ...modelSourceRoutes(),
        ...loadThinkingRoutesSync(),
      };
      if (routesTable[targetKey] === undefined) return { ok: false, error: "unknown_model" };
      const sessionPath = typeof (globalThis as { __config?: Record<string, string | undefined> }).__config?.sessionPath === "string"
        ? (globalThis as { __config: Record<string, string | undefined> }).__config.sessionPath
        : undefined;
      if (sessionPath === undefined || sessionPath === "") return { ok: false, error: "no_session" };
      const from = loadRouterState(sessionPath)?.model ?? getModelSource()?.selected ?? "";
      if (from === targetKey) return { ok: true, queued: "noop" }; // 幂等
      saveRouterState(sessionPath, { model: targetKey, tried: [] });
      emit("model_switched", { from, to: targetKey });
      return { ok: true, queued: "model" };
    }
    case "login": {
      // 登录入口：发出表单 providers（authed/email/orgName，不含任何密钥材料）。
      // 新 login 覆盖在途 device flow → 先取消（emit cancelled）。
      cancelLogin();
      emit("login", { state: "form", providers: listLoginProviders() });
      return { ok: true, queued: "login" };
    }
    case "login_select": {
      // 起 device flow：异步执行不阻塞命令处理（code/success/error/cancelled 走 emit）。
      const provider = typeof cmd.provider === "string" ? cmd.provider.trim() : "";
      if (provider === "" || findLoginProvider(provider) === null) {
        return { ok: false, error: "unknown_provider" };
      }
      startDeviceLogin(provider);
      return { ok: true, queued: "login_select" };
    }
    case "login_api_key": {
      // API key 登录：校验 provider 已注册且 key 非空 → 落盘 → success 事件 +
      // 目录刷新后 emit models（异步；失败不改变登录成功事实）。
      const provider = typeof cmd.provider === "string" ? cmd.provider.trim() : "";
      const key = typeof cmd.key === "string" ? cmd.key.trim() : "";
      if (provider === "" || key === "" || findLoginProvider(provider) === null) {
        return { ok: false, error: "bad_login_api_key" };
      }
      saveApiCredential(provider, key);
      emit("login", { state: "success", provider });
      const controller = createAbortController();
      const task = refreshCatalogAndEmitModels({ signal: controller.signal }).catch(() => undefined);
      register(task, () => controller.abort());
      return { ok: true, queued: "login_api_key" };
    }
    case "login_cancel": {
      cancelLogin();
      return { ok: true, queued: "login_cancel" };
    }
    case "get_models": {
      // 模型清单：source=thinking 用缓存+凭证立即 emit 一次，同时异步刷新后再 emit 更新；
      // source=pi 执行 `zu models --json`（NDJSON）→ 过滤 wire → 与 Pi 组合构建 routes
      // join 出 items（路由材料不足的模型跳过，不假装有 baseUrl/wire）。
      const source = typeof cmd.source === "string" && cmd.source !== "" ? cmd.source : "thinking";
      if (source === "pi") {
        const zuPath = typeof globalConfig().zuBinaryPath === "string"
          ? (globalConfig().zuBinaryPath as string).trim()
          : "";
        if (zuPath === "") {
          emit("models", { source: "pi", ok: false, items: [], error: "no_zu_binary" });
          return { ok: false, error: "no_zu_binary" };
        }
        const controller = createAbortController();
        const task = queryPiModels({ signal: controller.signal })
          .then((result) => {
            if (controller.signal.aborted) return;
            if (result.ok) {
              emit("models", { source: "pi", ok: true, items: result.items });
            } else {
              emit("models", {
                source: "pi",
                ok: false,
                items: result.items,
                error: result.error ?? "pi_models_failed",
              });
            }
          })
          .catch((e: unknown) => {
            if (controller.signal.aborted) return;
            emit("models", {
              source: "pi",
              ok: false,
              items: [],
              error: e instanceof Error ? e.message : String(e),
            });
          });
        register(task, () => controller.abort());
        return { ok: true, queued: "models" };
      }
      if (source !== "thinking") {
        emit("models", { source, ok: false, items: [], error: "unknown_source" });
        return { ok: false, error: "unknown_source" };
      }
      const selected = currentSelectedModelKey();
      const cached = buildCatalogFromCache();
      const initialItems = cached !== null ? markCurrentModels(cached.items, selected) : [];
      if (cached === null) {
        emit("models", { source: "thinking", ok: false, items: [], error: "cache_missing" });
      } else {
        emit("models", { source: "thinking", ok: true, items: initialItems });
      }
      const controller = createAbortController();
      const task = refreshCatalog({ signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return;
          const items = markCurrentModels(result.items, currentSelectedModelKey());
          if (result.ok) {
            emit("models", { source: "thinking", ok: true, items });
          } else {
            emit("models", {
              source: "thinking",
              ok: false,
              items: items.length > 0 ? items : initialItems,
              error: result.error ?? "refresh_failed",
            });
          }
        })
        .catch((e: unknown) => {
          if (controller.signal.aborted) return;
          emit("models", {
            source: "thinking",
            ok: false,
            items: initialItems,
            error: e instanceof Error ? e.message : String(e),
          });
        });
      register(task, () => controller.abort());
      return { ok: true, queued: "models" };
    }
    case "get_usage": {
      // 用量（仅 Go 订阅）：无 Go 凭证 / 非 go 模型 → ok:false + 明确 error；
      // 否则异步拉取并 emit opencode_usage（命令本身受理）。
      const selected = currentSelectedModelKey();
      const routesTable: Record<string, unknown> = {
        ...loadThinkingRoutesSync(),
        ...modelSourceRoutes(),
      };
      const rawRoute = routesTable[selected];
      const routeCredential =
        typeof rawRoute === "object" && rawRoute !== null
          ? (rawRoute as { credential?: unknown }).credential
          : undefined;
      const goModel = isGoModelKey(selected) || routeCredential === "opencode-go";
      if (!goModel) {
        emit("opencode_usage", { ok: false, error: "not_go_model" });
        return { ok: false, error: "not_go_model" };
      }
      if (!hasCredential("opencode-go")) {
        emit("opencode_usage", { ok: false, error: "no_credential" });
        return { ok: false, error: "no_credential" };
      }
      void refreshGoUsageAndEmit({ providerId: "opencode-go" }).catch(() => {});
      return { ok: true, queued: "usage" };
    }
    default:
      return { ok: false, error: "unknown_cmd" };
  }
}

// ---- OpenCode 命令辅助（模型清单/用量/登录）----
function globalConfig(): Record<string, string | undefined> {
  return (globalThis as { __config?: Record<string, string | undefined> }).__config ?? {};
}


// ---- Pi 模型清单（source=pi）：`zu models --json` NDJSON → wire 过滤 → 路由 join ----
// zu 输出契约（本机实测）：stdout NDJSON，一行一帧：
//   {type:"model", provider, providerName?, model, modelName?, api?, badge}
//   badge ∈ api-key|ready|needs-refresh|not-logged-in；其它帧（如 type:"error"）按错误处理。
// 模型路由材料（baseUrl/wire/contextWindow）不在 zu 帧里，从 Pi 配置目录四文件组合
// 构建（buildPiCatalog）的 routes 按 provider/modelId join；没有路由材料 → 跳过。
const SUPPORTED_PI_WIRES: ReadonlySet<string> = new Set([
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
]);
const PI_ZU_TIMEOUT_MS = 25000;
const DEFAULT_PI_CONTEXT_WINDOW = 128000;

interface PiModelItem {
  provider: string;
  id: string;
  name: string;
  providerName?: string;
  contextWindow: number;
  reasoning: boolean;
  hasKey: boolean;
  current: boolean;
}

export interface PiModelsQueryResult {
  ok: boolean;
  items: PiModelItem[];
  error?: string;
  skipped: Array<{ provider: string; id?: string; reason: string }>;
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** 解析 `zu models --json` 的 NDJSON stdout（type:model 收集；type:error / 坏行报错）。 */
export function parseZuModelsOutput(
  stdout: string,
): { ok: true; rows: Array<Record<string, unknown>> } | { ok: false; error: string } {
  const rows: Array<Record<string, unknown>> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ok: false, error: "zu_parse_failed" };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "zu_parse_failed" };
    }
    const frame = parsed as Record<string, unknown>;
    if (frame.type === "error") {
      const code =
        typeof frame.code === "string" || typeof frame.code === "number"
          ? String(frame.code)
          : "";
      const message = typeof frame.message === "string" ? frame.message : "";
      let detail = "";
      if (code !== "") detail = code;
      if (message !== "") detail = detail === "" ? message : detail + ": " + message;
      return { ok: false, error: detail === "" ? "zu_error" : "zu_error:" + detail };
    }
    if (frame.type === "model") rows.push(frame);
    // 其它未知帧类型：前向兼容忽略。
  }
  return { ok: true, rows };
}

// zu 帧 × 组合构建 routes 的 join：api 过滤 → 路由键命中 → item（name/contextWindow/
// reasoning 取 route/模型元数据；hasKey 以 zu badge 为准，not-logged-in 为 false）。
function joinPiModels(
  rows: ReadonlyArray<Record<string, unknown>>,
  source: PiCatalogResult | null,
): PiModelsQueryResult {
  const routes: Record<string, ModelRoute> =
    source !== null && source.ok ? source.routes : {};
  const metaByKey = new Map<
    string,
    { name: string; contextWindow: number; reasoning: boolean; providerName?: string }
  >();
  if (source !== null && source.ok) {
    const sourceItems = Array.isArray(source.items) ? source.items : [];
    for (const item of sourceItems) {
      metaByKey.set(item.provider + "/" + item.id, item);
    }
  }
  const items: PiModelItem[] = [];
  const skipped: Array<{ provider: string; id?: string; reason: string }> = [];
  for (const row of rows) {
    const provider = typeof row.provider === "string" ? row.provider.trim() : "";
    const id = typeof row.model === "string" ? row.model.trim() : "";
    if (provider === "" || id === "") {
      skipped.push({ provider: provider === "" ? "(unknown)" : provider, id, reason: "invalid_row" });
      continue;
    }
    if (isThinkingOwnedProvider(provider)) {
      skipped.push({ provider, id, reason: "source_owned:thinking" });
      continue;
    }
    const api = typeof row.api === "string" ? row.api.trim() : "";
    if (api === "") {
      skipped.push({ provider, id, reason: "no_api" });
      continue;
    }
    if (!SUPPORTED_PI_WIRES.has(api)) {
      skipped.push({ provider, id, reason: "wire_dialect_unsupported:" + api });
      continue;
    }
    const key = provider + "/" + id;
    const route = routes[key];
    if (route === undefined) {
      skipped.push({ provider, id, reason: "no_route_material" });
      continue;
    }
    const meta = metaByKey.get(key);
    const modelName = typeof row.modelName === "string" ? row.modelName.trim() : "";
    const name =
      modelName !== "" ? modelName : meta !== undefined && meta.name !== "" ? meta.name : id;
    const routeContext = route.contextWindow;
    const contextWindow =
      typeof routeContext === "number" && Number.isFinite(routeContext) && routeContext > 0
        ? routeContext
        : meta !== undefined && meta.contextWindow > 0
          ? meta.contextWindow
          : DEFAULT_PI_CONTEXT_WINDOW;
    const reasoning = meta !== undefined && meta.reasoning === true;
    const hasKey = row.badge !== "not-logged-in";
    const rowProviderName = typeof row.providerName === "string" ? row.providerName.trim() : "";
    const providerName =
      rowProviderName !== ""
        ? rowProviderName
        : meta !== undefined && meta.providerName !== undefined
          ? meta.providerName
          : "";
    const item: PiModelItem = { provider, id, name, contextWindow, reasoning, hasKey, current: false };
    if (providerName !== "") item.providerName = providerName;
    items.push(item);
  }
  return {
    ok: true,
    items: markCurrentModels(items, currentSelectedModelKey()),
    skipped,
  };
}

/**
 * 执行 `zu models --json` → 解析 NDJSON → 过滤/join 组合构建 routes，产出 pi 源
 * 模型清单（不 emit；dispatch get_models 负责 emit，selftest 可直接断言）。
 */
export function queryPiModels(
  opts: { signal?: AbortSignal } = {},
): Promise<PiModelsQueryResult> {
  const controller = opts.signal === undefined ? createAbortController() : null;
  const signal = opts.signal ?? controller!.signal;
  const task = queryPiModelsInner(signal);
  return register(task, controller !== null ? () => controller.abort() : undefined);
}

async function queryPiModelsInner(signal: AbortSignal): Promise<PiModelsQueryResult> {
  if (signal.aborted) return { ok: false, items: [], error: "aborted", skipped: [] };
  const cfg = globalConfig();
  const zuPath = typeof cfg.zuBinaryPath === "string" ? cfg.zuBinaryPath.trim() : "";
  if (zuPath === "") {
    return { ok: false, items: [], error: "no_zu_binary", skipped: [] };
  }
  const source = getModelSource();
  if (source !== null && !source.ok) {
    return { ok: false, items: [], error: source.error ?? "pi_source_error", skipped: [] };
  }
  let result;
  try {
    // 不传 writableRoots：zu 可能要写自己的目录；timeoutMs 25s（契约建议 20~30s）。
    result = await exec(shellQuote(zuPath) + " models --json", {
      timeoutMs: PI_ZU_TIMEOUT_MS,
      signal,
    });
  } catch (e: unknown) {
    if (signal.aborted) return { ok: false, items: [], error: "aborted", skipped: [] };
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, items: [], error: "zu_exec_failed: " + message, skipped: [] };
  }
  if (signal.aborted) return { ok: false, items: [], error: "aborted", skipped: [] };
  if (result.timedOut) {
    return { ok: false, items: [], error: "zu_timeout", skipped: [] };
  }
  const parsed = parseZuModelsOutput(result.stdout ?? "");
  if (result.exitCode !== 0) {
    if (!parsed.ok && parsed.error.startsWith("zu_error")) {
      return { ok: false, items: [], error: parsed.error, skipped: [] };
    }
    return { ok: false, items: [], error: "zu_exit_" + result.exitCode, skipped: [] };
  }
  if (!parsed.ok) {
    return { ok: false, items: [], error: parsed.error, skipped: [] };
  }
  return joinPiModels(parsed.rows, source);
}

// ─────────────────────────────────────────────────────────────────────────────
// 模型来源 + set_model 命令族（P3 泳道 K）——append 独立区块，上行命令语义不动。
//
// 模型来源引导：宿主 ThinkingLink 随 StartEntry config 注入 cfg.piAgentDir（Pi
// 配置目录）并经授予放行 models.json/auth.json/settings.json/models-store.json 只读。
// 本模块顶层在 agent.ts 读 cfg 之前（ESM import 先于 importee body）调
// pi-config.bootstrapModelSource()：经 engine:fs 读四文件 → 组合构建 routes → 把派生键
// （model/baseUrl/apiKey/contextWindow/virtualModels/fallbackModels）写回 __config——
// agent.ts 既有 cfg/router 面零改动即接入 Pi 模型真源；错误面经 model_source 事件透出
// （ok:false 带 error），绝不阻断 agent 启动。
//
// set_model：ModelPicker 选择 → ThinkingLink.setModel → PostCommand → 本命令。
// 宿主返回值通道（PostCommand 只回受理 bool）不带业务结果，故本命令自包含：
// 校验 pi-config 路由表 → saveRouterState 落 router-state custom entry →
// 下一 run main() 的 loadRouterState restore 恰为 agent.ts 既有 sanctioned
// 切换语义（assertSupportedRoute + 缓存键重建 + task 工具同步），model_fallback
// 事件面不变；本命令另发 model_switched {from,to} 供 UI 徽标收敛。
// （agent.ts 属只读边界，本区块不新增 DispatchRoutes 接线要求。）
import { bootstrapModelSource, isThinkingOwnedProvider } from "./pi-config.js";
import type { PiCatalogResult } from "./pi-config.js";
import { loadRouterState, saveRouterState } from "./router.js";
import type { ModelRoute } from "./router.js";
import { isEffortLevel } from "./effort.js";
// （emit 已在文件头从 engine:runtime 导入——set_model 区块沿用了历史重复导入，
//  tsc noEmit 门槛报 Duplicate identifier，此处不再重复。）


// 模块装载即引导（__config 此时已由宿主注入；无 cfg.piAgentDir → null no-op）。
// e2e/探针场景：probe 入口体在 agent.js 动态 import 前注入 fixture 后需再引导——
// set_model 走 getModelSource()（null 时惰性重试一次），探测/CLI 既有路径零影响。
let modelSource: ReturnType<typeof bootstrapModelSource> = null;
let modelSourceEmitted = false;

function getModelSource(): ReturnType<typeof bootstrapModelSource> {
  if (modelSource === null) modelSource = bootstrapModelSource();
  if (modelSource !== null && !modelSourceEmitted) {
    modelSourceEmitted = true;
    emit("model_source", {
      ok: modelSource.ok,
      ...(modelSource.ok ? { selected: modelSource.selected } : {}),
      error: modelSource.error,
      providers: modelSource.models.length,
      skipped: modelSource.skipped,
    });
  }
  return modelSource;
}
getModelSource();

// set_model 的目标校验面：路由表来自同一 pi-config 结果（空 = 无模型源 → 拒绝）。
function modelSourceRoutes(): Record<string, unknown> {
  return getModelSource()?.routes ?? {};
}

// 解析 set_model 目标路由键：provider+model 组合或裸键（已含 "/"）。
function setModelTargetKey(cmd: HostCommand): string | null {
  const model = typeof cmd.model === "string" ? cmd.model.trim() : "";
  const provider = typeof cmd.provider === "string" ? cmd.provider.trim() : "";
  if (model === "") return null;
  return provider !== "" && !model.includes("/") ? provider + "/" + model : model;
}

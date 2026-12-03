// 宿主控制命令分发（P0a，方案 §3.2）：宿主经 SessionHandle::PostCommand 注入的
// JSON 命令 → 既有 steering/follow-up 双队列与 RunScope（agent loop 的 drain 语义
// 完全复用 control.ts，本模块**只入队、不直插安全边界**，不新造队列）。
//
// 命令集：{cmd:"user_message"|"steer"|"follow_up"|"abort"|"close"|"get_commands", ...}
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
//   - get_commands：业务广告命令面（P0c，pi get_commands 等价）——routes.getCommands
//     由交互式入口接线（emit("commands", {items}) 回流宿主 ThinkingLink，与本地
//     内建合并出 suggest `/` 清单）；无接线拒绝（ok:false），不假装有命令面。
//   - approve（P3a，方案 §3.3）：审批决策回流（UI 审批卡 → ThinkingLink.approve →
//     PostCommand）——routes.approve 由交互式入口接线到 ApprovalGate.resolve；id 未
//     命中待决请求或 decision 非法 → ok:false（不静默吞没宿主误投）。
//
// 空闲判定复用 control.ts 的 currentRunScope()：agent loop 进入时设置、结束即清空
// （agent.ts run 结束处 setCurrentRunScope(undefined)），无额外状态。
import { currentRunScope } from "./control.js";
import type { RunScope } from "./control.js";
import type { ChatMessage } from "./session.js";

/** 宿主命令（PostCommand 注入的 JSON 反序列化形态）。 */
export interface HostCommand {
  cmd: string;
  /** user_message / steer / follow_up 的文本内容。 */
  text?: string;
  /** abort 的原因（透传业务分类；引擎侧不作解释）。 */
  reason?: string;
  /** user_message 的引用块（P0b-2，UI 篇 §10 schema；透传业务装配，不强校验）。 */
  quotes?: unknown;
  /** approve 的待决请求 id（control_request 载荷回传）。 */
  id?: string;
  /** approve 的决策：allow / deny / allow_session（未知值 gate 侧拒绝）。 */
  decision?: string;
}

/** 分发结果（业务面板/测试观测用；ok=false 时 error 说明原因）。 */
export interface DispatchResult {
  ok: boolean;
  /** 落点：steering / follow_up 队列、开新 turn、取消、幂等 no-op、会话收尾、命令面、审批决策。 */
  queued?: "steering" | "follow_up" | "turn_start" | "abort" | "noop" | "close" | "commands" | "approve";
  error?: string;
}

/** 交互式宿主接线（空闲态开 turn / 会话收尾 / 广告命令面 / 审批决策由交互式入口提供）。 */
export interface DispatchRoutes {
  startTurn?: (text: string, quotes?: unknown) => void;
  close?: () => void;
  /** get_commands 应答接线（P0c）：入口 emit("commands", {items}) 回流宿主。 */
  getCommands?: () => void;
  /** approve 决策接线（P3a）：入口接 ApprovalGate.resolve（命中返回 true）。 */
  approve?: (id: string, decision: string) => boolean;
}

// 命令文本 → user 消息（steering / follow-up 队列元素；与 agent loop 落盘路径同构）。
function userMessage(text: unknown): ChatMessage | null {
  return typeof text === "string" && text.length > 0 ? { role: "user", content: text } : null;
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
      const message = userMessage(cmd.text);
      if (message === null) return { ok: false, error: "missing_text" };
      if (scope === undefined || scope.aborted) {
        // 空闲态：开新 turn（宿主接线；无接线 → 拒绝，不静默丢弃）。quotes（UI 篇
        // §10 引用块 schema）随 turn 注入，业务以引用块形式进 prompt。
        if (routes.startTurn === undefined) return { ok: false, error: "idle_no_startTurn" };
        routes.startTurn(cmd.text as string, cmd.quotes);
        return { ok: true, queued: "turn_start" };
      }
      scope.pending.followUp(message); // pi 语义：运行中的用户消息非打断（自然停止点送达）
      return { ok: true, queued: "follow_up" };
    }
    case "steer": {
      const message = userMessage(cmd.text);
      if (message === null) return { ok: false, error: "missing_text" };
      if (scope === undefined || scope.aborted) return { ok: false, error: "idle_no_run" };
      scope.pending.steer(message); // 中途改道：下一次模型请求边界 drain（control.ts 契约）
      return { ok: true, queued: "steering" };
    }
    case "follow_up": {
      const message = userMessage(cmd.text);
      if (message === null) return { ok: false, error: "missing_text" };
      if (scope === undefined || scope.aborted) {
        if (routes.startTurn === undefined) return { ok: false, error: "idle_no_startTurn" };
        routes.startTurn(cmd.text as string);
        return { ok: true, queued: "turn_start" };
      }
      scope.pending.followUp(message);
      return { ok: true, queued: "follow_up" };
    }
    case "abort": {
      if (scope === undefined || scope.aborted) return { ok: true, queued: "noop" }; // 幂等
      scope.abort(); // RunScope → 引擎 AbortController：stream/tools/hooks 全线取消
      return { ok: true, queued: "abort" };
    }
    case "close": {
      if (routes.close === undefined) return { ok: false, error: "idle_no_close" };
      routes.close();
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
    default:
      return { ok: false, error: "unknown_cmd" };
  }
}

// control 探针（M13-b）：e2e 用（tests/control_test.py 经 `harness prompt --script` 驱动，
// mock Anthropic SSE 全链路）。先注册 agent-loop 生命周期 hooks，再 await import("./agent.js")。
//
// 剧本：
//   1) turn 1 的 turn-end（工具批结果已落盘）→ 向本 run 待发队列 steer 一条 user 消息
//      （下一次模型请求前由 loop 尾部追加）；
//   2) turn 2 的自然停止点（turn-stopping）→ 入队一条 follow-up 且**不表态**（undefined）：
//      loop 在自然停止点 drain follow-up，非空 → 继续 turn 3（而非结束）。
// 断言在 control_test.py：steering/follow-up 均落在 wire messages 尾部、前缀缓存稳定。
import { emit, exit } from "engine:runtime";
import { hooks } from "./hooks.js";
import { HOOK_TURN_END, HOOK_TURN_STOPPING } from "./agent_hooks.js";
import type { TurnStoppingDecision, TurnStoppingEvent } from "./agent_hooks.js";
import { currentRunScope } from "./control.js";
import type { ChatMessage } from "./session.js";

// 与 tests/control_test.py 保持一致的标记常量。
const STEER_TEXT = "STEER-MARKER: also check the wind.";
const FOLLOWUP_TEXT = "FOLLOWUP-MARKER: summarize the result.";

const r = { steered: false, followedUp: false };

// 1) turn-end（工具批已落盘）：steer 一条消息（尾部追加；不碰 transcript 前缀）。
hooks.on<{ turn: number }>(HOOK_TURN_END, (p) => {
  if (p.turn !== 1 || r.steered) return;
  const scope = currentRunScope();
  if (scope === undefined) return;
  const message: ChatMessage = { role: "user", content: STEER_TEXT };
  scope.pending.steer(message);
  r.steered = true;
});

// 2) 自然停止点：follow-up 入队，且不表态（让 loop 的数据驱动停止逻辑决定继续）。
hooks.on<TurnStoppingEvent, TurnStoppingDecision | undefined>(HOOK_TURN_STOPPING, (p) => {
  if (p.turn !== 2 || r.followedUp) return undefined;
  const scope = currentRunScope();
  if (scope === undefined) return undefined;
  const message: ChatMessage = { role: "user", content: FOLLOWUP_TEXT };
  scope.pending.followUp(message);
  r.followedUp = true;
  return undefined;
});

// 完整 agent loop（顶层 main 跑完，含其 exit(0)）后回到这里，发汇总标记。
await import("./agent.js");
emit("control_probe", r);
exit(0);

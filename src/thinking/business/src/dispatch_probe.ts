// dispatch 探针（P0a）：e2e 用（tests/dispatch_test.py 经 `harness prompt --script`
// 驱动，mock Anthropic SSE 全链路）。宿主命令通道（engine:host onCommand）接
// control dispatcher（./dispatch.js），并在 loop 安全边界模拟宿主命令到达——验证
// dispatcher 入队 → 既有 drain 点消费的完整时序（steering 在下一次模型请求边界、
// follow-up 在自然停止点）。
//
// 剧本（与 control_probe 同构，但命令经 dispatcher 分发）：
//   1) turn 1 的 turn-end（工具批结果已落盘）→ handleCommand({cmd:"steer"})；
//   2) turn 2 的自然停止点（turn-stopping）→ handleCommand({cmd:"follow_up"})，
//     loop drain follow-up 后继续 turn 3（而非结束）。
// 断言在 dispatch_test.py：steering/follow-up 均落在 wire messages 尾部、前缀缓存稳定。
import { emit, exit } from "engine:runtime";
import { onCommand } from "engine:host";
import { hooks } from "./hooks.js";
import { HOOK_TURN_END, HOOK_TURN_STOPPING } from "./agent_hooks.js";
import type { TurnStoppingDecision, TurnStoppingEvent } from "./agent_hooks.js";
import { handleCommand } from "./dispatch.js";

// 与 tests/dispatch_test.py 保持一致的标记常量。
const STEER_TEXT = "DISPATCH-STEER-MARKER: mind the gap.";
const FOLLOWUP_TEXT = "DISPATCH-FOLLOWUP-MARKER: one more thing.";

const r = { steered: false, followedUp: false, hostCommands: 0 };

// 宿主命令注册面（真实注入通道；CLI 场景无宿主投递，仅登记不触发）。
onCommand((json) => {
  r.hostCommands++;
  handleCommand(json);
});

// 1) turn-end（工具批已落盘 = drain steering 的安全边界）：宿主 steer 命令经 dispatcher
//    入队（下一次模型请求边界由 loop 尾部追加）。
hooks.on<{ turn: number }>(HOOK_TURN_END, (p) => {
  if (p.turn !== 1 || r.steered) return;
  r.steered = handleCommand(JSON.stringify({ cmd: "steer", text: STEER_TEXT })).ok;
});

// 2) 自然停止点：宿主 follow_up 命令经 dispatcher 入队，且不表态（undefined）——
//    loop drain follow-up 非空 → 继续 turn 3。
hooks.on<TurnStoppingEvent, TurnStoppingDecision | undefined>(HOOK_TURN_STOPPING, (p) => {
  if (p.turn !== 2 || r.followedUp) return undefined;
  r.followedUp = handleCommand(JSON.stringify({ cmd: "follow_up", text: FOLLOWUP_TEXT })).ok;
  return undefined;
});

// 完整 agent loop（顶层 main 跑完，含其 exit(0)）后回到这里，发汇总标记。
await import("./agent.js");
emit("dispatch_probe", r);
exit(0);

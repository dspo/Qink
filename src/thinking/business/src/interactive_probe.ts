// 可重入业务入口探针（P0b-2）：e2e 用（tests/interactive_entry_test.py 经 harness CLI
// 驱动，mock Anthropic SSE 全链路）。cfg.interactive=1 时 agent.js 顶层走可重入入口
// （onCommand 接 dispatch routes），首轮 turn 由 CLI 的 cfg.input 种子（user_message
// 契约同源）；本探针经 globalThis.__postCommand（agent.js 注册，与宿主 PostCommand
// 同一路径：engine:host onCommand → dispatch.handleCommand）注入命令，全链剧本：
//
//   idle → cfg.input 开新 run（turn 1：工具批）
//        → turn 1 边界 steer 命令入队（下一次模型请求边界 drain）
//   turn 2 自然停止点 → follow_up 命令入队（loop drain 后继续 turn 3，而非结束）
//   turn 3 → abort 命令（RunScope.abort：长 Bash 中途整组 kill、aborted 恰一次）
//   收尾 → 空闲探测确认后 close 命令（入口落定 = 会话结束）
//
// 断言在 interactive_entry_test.py：steer/follow_up 均落 wire 尾部、abort 快速收敛、
// 落盘无 fatal、退出码 0。
import { emit, exit, sleep } from "engine:runtime";
import { hooks } from "./hooks.js";
import { HOOK_TURN_END, HOOK_TURN_START, HOOK_TURN_STOPPING } from "./agent_hooks.js";

// 与 tests/interactive_entry_test.py 保持一致的标记常量。
export const STEER_TEXT = "INTERACTIVE-STEER: mind the gap.";
export const FOLLOWUP_TEXT = "INTERACTIVE-FOLLOWUP: one more thing.";
export const ABORT_REASON = "INTERACTIVE-ABORT: user cancelled.";
export const IDLE_TEXT = "INTERACTIVE-TURN-ONE: weather?";

type PostResult = { ok: boolean; queued?: string; error?: string };
const post = (json: string): PostResult => {
  const fn = (globalThis as { __postCommand?: (json: string) => PostResult }).__postCommand;
  return fn !== undefined ? fn(json) : { ok: false, error: "not_interactive" };
};

const r = { steered: false, followedUp: false, aborted: false, closed: false };

// 1) turn 1 边界（工具批结果已落盘 = 安全边界）：steer 命令入 steering 队列
hooks.on<{ turn: number }>(HOOK_TURN_END, (p) => {
  if (p.turn !== 1 || r.steered) return;
  r.steered = post(JSON.stringify({ cmd: "steer", text: STEER_TEXT })).ok;
});

// 2) turn 2 自然停止点：follow_up 命令入 follow-up 队列（不表态 → drain 后继续）
hooks.on<{ turn: number }>(HOOK_TURN_STOPPING, (p) => {
  if (p.turn !== 2 || r.followedUp) return undefined;
  r.followedUp = post(JSON.stringify({ cmd: "follow_up", text: FOLLOWUP_TEXT })).ok;
  return undefined;
});

// 3) turn 3：abort 命令（长 Bash 执行中取消）
hooks.on<{ turn: number }>(HOOK_TURN_START, (p) => {
  if (p.turn !== 3 || r.aborted) return;
  r.aborted = post(JSON.stringify({ cmd: "abort", reason: ABORT_REASON })).ok;
});

// 4) abort 收敛后 close：轮询空闲判据（steer 空闲态被 dispatcher 拒绝 =
// idle_no_run），再关会话——绝不误杀在途 run。
const settle = async (): Promise<void> => {
  for (let i = 0; i < 60; ++i) {
    await sleep(100);
    const probe = post(JSON.stringify({ cmd: "steer", text: "probe" }));
    if (probe.ok === false && probe.error === "idle_no_run") break;
  }
  r.closed = post(JSON.stringify({ cmd: "close" })).ok;
};
void settle();

// 长活入口：agent.js 顶层在 close 后落定，本模块尾部才继续（emit 汇总 + exit 0）。
await import("./agent.js");
emit("interactive_probe", r);
exit(0);

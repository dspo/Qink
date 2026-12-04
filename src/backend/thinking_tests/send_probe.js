// send 三模式探针（sendWithMode 面 e2e 用）：send_modes_e2e.py 经 harness CLI 驱动，
// mock Anthropic SSE 全链路。cfg.interactive=1 时 agent.js 顶层走可重入入口；本探针
// 经 globalThis.__postCommand（与宿主 PostCommand 同路径）注入 send 命令，剧本：
//
//   cfg.input 开 run1（turn 1：get_weather 工具批）
//     → turn 1 边界 send{mode:"steer"} 入 steering 队列（下一次模型请求边界 drain）
//   turn 2 自然停止点 send{mode:"queue"} 入 follow-up 队列（drain 后继续 turn 3）
//   turn 3 起跑相位 send{mode:"interrupt"} → RunScope.abort（取消先于模型请求，
//     aborted 恰一次）+ 复用 startTurn 预约新 turn（run 落定后 waiting 自动补跑）
//   run2（新 turn）→ 自然停止 → 收尾 close（入口落定 = 会话结束）
//
// 断言在 send_modes_e2e.py：steer 落 wire 尾块、queue 自然停止点送达（turn 3 入
// 上下文）、interrupt aborted 恰一次 + 新 turn 落 wire、queue 快照携 mode 字段。
// 本文件由引擎 RunFile 直接装载（不经 esbuild 业务构建），保持纯 JS 语法。
import { emit, exit, sleep } from "engine:runtime";
import { hooks } from "../../../src/thinking/business/hooks.js";
import { HOOK_TURN_END, HOOK_TURN_START, HOOK_TURN_STOPPING } from "../../../src/thinking/business/agent_hooks.js";

// 与 send_modes_e2e.py 保持一致的标记常量。
export const IDLE_TEXT = "SEND-TURN-ONE: weather?";
export const STEER_TEXT = "SEND-STEER: mind the gap.";
export const QUEUE_TEXT = "SEND-QUEUE: one more thing.";
export const INTERRUPT_TEXT = "SEND-INTERRUPT: stop that, do this.";

const post = (json) => {
  const fn = globalThis.__postCommand;
  return fn !== undefined ? fn(json) : { ok: false, error: "not_interactive" };
};

const r = {
  steered: false,
  queued: false,
  interrupted: false,
  newTurnStarted: false,
  firstTurnStartSeen: false,
  closed: false,
};

// 1) turn 1 边界（工具批结果已落盘 = 安全边界）：send{steer} 入 steering 队列。
hooks.on(HOOK_TURN_END, (p) => {
  if (p.turn !== 1 || r.steered) return;
  r.steered = post(JSON.stringify({ cmd: "send", text: STEER_TEXT, mode: "steer" })).ok;
});

// 2) turn 2 自然停止点：send{queue} 入 follow-up 队列（loop drain 后继续 turn 3）。
hooks.on(HOOK_TURN_STOPPING, (p) => {
  if (p.turn !== 2 || r.queued) return undefined;
  r.queued = post(JSON.stringify({ cmd: "send", text: QUEUE_TEXT, mode: "queue" })).ok;
  return undefined;
});

// 3) turn 3 起跑相位：send{interrupt} → abort + 新 turn 预约（取消先于模型请求，
//    与 abort 命令同相位对照；aborted 恰一次 + run 落定后 waiting 补跑）。
hooks.on(HOOK_TURN_START, (p) => {
  if (p.turn !== 3 || r.interrupted) return;
  r.interrupted = post(JSON.stringify({ cmd: "send", text: INTERRUPT_TEXT, mode: "interrupt" })).ok;
});

// 4) 新 turn 识别：run2 的 turn 1（RUN 内轮号重置——第二次 TURN_START(1) 即
//    interrupt 落定后的新 turn）。
hooks.on(HOOK_TURN_START, (p) => {
  if (p.turn !== 1) return;
  if (!r.firstTurnStartSeen) {
    r.firstTurnStartSeen = true;
    return;
  }
  r.newTurnStarted = true;
});

// 5) 新 turn 自然收尾后 close：TURN_END（新 run 的 turn 1 = 纯文本响应无工具批）
//    后延迟拍——run 落定（agent_end + finally）是钩子后的同步微任务，300ms 足够
//    跨平台余量；不轮询有副作用的命令当 idle 判据（steer 探针会污染队列）。
hooks.on(HOOK_TURN_END, (p) => {
  if (p.turn !== 1 || !r.newTurnStarted || r.closed) return;
  void (async () => {
    await sleep(300);
    r.closed = post(JSON.stringify({ cmd: "close" })).ok;
  })();
});

// 长活入口：agent.js 顶层在 close 后落定，本模块尾部才继续（emit 汇总 + exit 0）。
await import("../../../src/thinking/business/agent.js");
emit("send_probe", r);
exit(0);

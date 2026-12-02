// lifecycle 探针（M3-b1）：e2e 用（tests/e2e_test.py 经 `harness prompt --script` 驱动，
// mock Anthropic SSE 全链路；prompt/resume 子命令才装配 __config，`run` 不注入）。
// 先注册 agent-loop 生命周期 hooks，再 await import("./agent.js") —— 动态 import 保证注册
// 先于 agent 顶层 main 运行；模块名经引擎词法归一，hooks 与 agent.js 共享同一 HookBus 单例。
// 探针三件事（契约见 ./agent_hooks.js）：
//   1) pre-step（waterfall）turn 1：给最后一条 string content 的 user 消息追加 MARKER
//      （{kind:"enter", messages: rewritten}；决策的 messages 即 loop 活跃序列，改写随之
//      在后续请求可见，transcript 不回写——e2e 分别断言）；其余 turn next() 直通（委托计数）。
//   2) turn-stopping（serial）turn 2：首次自然停止点返回 {continue:true}（steer 强制多跑
//      一个 turn）；此后不表态（undefined → 数据驱动停止）。
//   3) turn-start / turn-end（emit）观察计数。
// agent.js 顶层 exit(0) 只标记 DRAINING（drain 点延迟销毁，depth>0 不销毁），import 完成后
// 控制权回到本探针，仍可 emit 汇总；随后探针自行 exit(0)。
import { emit, exit } from "engine:runtime";
import { hooks } from "./hooks.js";
import {
  HOOK_PRE_STEP,
  HOOK_TURN_END,
  HOOK_TURN_START,
  HOOK_TURN_STOPPING,
} from "./agent_hooks.js";
import type {
  PreStepDecision,
  PreStepEvent,
  TurnStoppingDecision,
  TurnStoppingEvent,
} from "./agent_hooks.js";

const MARKER = "[lifecycle:prestep]"; // e2e_test.py 断言同一常量

const r = {
  preStepFired: 0, // pre-step 触发次数（每 turn 恰一次）
  preStepRewrote: false, // turn 1 是否返回了改写决策
  preStepPassed: 0, // next() 直通次数（turn>1 委托）
  steerApplied: 0, // {continue:true} 次数（应恰 1）
  turnStarts: [] as number[], // agent/turn-start 观察
  turnEnds: [] as number[], // agent/turn-end 观察
};

// 1) pre-step：turn 1 改写（marker 追加到最后一条 user 文本消息）；其余 next() 直通。
hooks.on<PreStepEvent, PreStepDecision>(HOOK_PRE_STEP, async (p, next) => {
  r.preStepFired++;
  if (p.turn !== 1) {
    r.preStepPassed++;
    return next();
  }
  const msgs = p.messages.slice();
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role === "user" && typeof m.content === "string") {
      msgs[i] = { role: "user", content: m.content + " " + MARKER };
      r.preStepRewrote = true;
      break;
    }
  }
  return { kind: "enter", messages: msgs };
});

// 2) turn-stopping：仅 turn 2 的首次自然停止点 steer 一次，其余不表态。
let steered = false;
hooks.on<TurnStoppingEvent, TurnStoppingDecision | undefined>(HOOK_TURN_STOPPING, (p) => {
  if (p.turn === 2 && !steered) {
    steered = true;
    r.steerApplied++;
    return { continue: true };
  }
  return undefined;
});

// 3) turn-start / turn-end 观察计数。
hooks.on<{ turn: number }>(HOOK_TURN_START, (p) => {
  r.turnStarts.push(p.turn);
});
hooks.on<{ turn: number }>(HOOK_TURN_END, (p) => {
  r.turnEnds.push(p.turn);
});

// 完整 agent loop（顶层 main 跑完，含其 exit(0)）后回到这里，发汇总标记。
await import("./agent.js");
emit("lifecycle_probe", r);
exit(0);

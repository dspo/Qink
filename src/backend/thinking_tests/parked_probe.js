// 停靠架 e2e 探针（send_modes_e2e.py parked 场景）：经真实 agent main() 验证
//   run1：turn1 起跑相位 send{queue}=PARKED_ITEM → abort（未发请求即落定）→
//         run 落定 finally 停靠并推非空 queue 快照（停靠）
//   停靠后新发一条开 run2 → main 开头 importQueued 推快照（领取）
//   run2：turn1 文本自然停止 → drain follow-up 送达 PARKED_ITEM 继续 turn2 → 文本停止
//   close：末次 queue 快照为空；PARKED_ITEM 已落盘并进入第二个 wire 请求。
// 本文件由引擎 RunFile 直接装载，保持纯 JS 语法。
import { emit, exit, sleep } from "engine:runtime";
import { hooks } from "../../../src/thinking/business/hooks.js";
import { HOOK_TURN_END, HOOK_TURN_START } from "../../../src/thinking/business/agent_hooks.js";

export const PARKED_SEED = "PARKED-SEED: start run one.";
export const PARKED_ITEM = "PARKED-ITEM: survive abort and deliver.";
export const PARKED_SECOND = "PARKED-SECOND: start run two.";

const post = (json) => {
  const fn = globalThis.__postCommand;
  return fn !== undefined ? fn(json) : { ok: false, error: "not_interactive" };
};

const r = {
  queued: false,
  aborted: false,
  secondSendOk: false,
  run2TurnEnds: 0,
  closed: false,
};

hooks.on(HOOK_TURN_START, (p) => {
  if (r.queued || p.turn !== 1) return;
  r.queued = post(JSON.stringify({ cmd: "send", text: PARKED_ITEM, mode: "queue" })).ok;
  r.aborted = post(JSON.stringify({ cmd: "abort", reason: "parked_e2e" })).ok;
  void (async () => {
    await sleep(300);
    r.secondSendOk = post(JSON.stringify({ cmd: "send", text: PARKED_SECOND, mode: "queue" })).ok;
  })();
});

hooks.on(HOOK_TURN_END, (p) => {
  if (!r.secondSendOk) return;
  r.run2TurnEnds++;
  if (r.run2TurnEnds !== 2 || r.closed) return;
  void (async () => {
    await sleep(300);
    r.closed = post(JSON.stringify({ cmd: "close" })).ok;
  })();
});

await import("../../../src/thinking/business/agent.js");
emit("parked_probe", r);
exit(0);

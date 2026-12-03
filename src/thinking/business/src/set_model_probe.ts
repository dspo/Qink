// set_model 探针（P3 泳道 K）：e2e 用（tests/set_model_test.py 经 harness CLI 驱动，
// mock Anthropic SSE 全链路）。剧本：
//
//   probe 入口体：注入 Pi fixture（providers alpha/beta，baseUrl 随 CLI --endpoint
//   指向 mock server）→ bootstrapModelSource() 写回 __config（agent.js 动态 import
//   前完成，cfg.model/virtualModels 生效）→ await import("./agent.js")（interactive=1
//   长活入口）
//   turn 1（wire model=alpha-a）边界 → set_model beta/beta-b（router-state 落盘，
//   本 run 不切——sanctioned 语义：切换下一 run restore 生效）+ follow_up 开 turn 2
//   turn 2（wire model 仍 alpha-a）→ close（入口落定）
//
// python 第二阶段 resume 同会话：restore 读 router-state → wire model=beta-b、
// x-api-key=k-beta（route 级鉴权随切换）。断言与标记常量与 tests/set_model_test.py
// 保持一致。
import { emit, exit } from "engine:runtime";
import { hooks } from "./hooks.js";
import { HOOK_TURN_END } from "./agent_hooks.js";
import { bootstrapModelSource } from "./pi-config.js";
import { handleCommand } from "./dispatch.js";

export const FOLLOWUP_TEXT = "SET-MODEL-FOLLOWUP: second turn.";

type PostResult = { ok: boolean; queued?: string; error?: string };
const post = (json: string): PostResult => {
  const fn = (globalThis as { __postCommand?: (json: string) => PostResult }).__postCommand;
  return fn !== undefined ? fn(json) : { ok: false, error: "not_interactive" };
};

// fixture 注入 + 引导（必须在 agent.js 装载前：agent body 读 cfg.model/virtualModels）。
const cfg = (globalThis as { __config?: Record<string, string | undefined> }).__config ?? {};
const base = typeof cfg.baseUrl === "string" ? cfg.baseUrl : "https://invalid.example";
cfg.piModelsJson = JSON.stringify({
  providers: {
    alpha: {
      name: "Alpha",
      api: "anthropic-messages",
      baseUrl: base,
      models: [{ id: "alpha-a", name: "Alpha A", contextWindow: 100000, reasoning: false }],
    },
    beta: {
      name: "Beta",
      api: "anthropic-messages",
      baseUrl: base,
      models: [{ id: "beta-b", name: "Beta B", contextWindow: 200000, reasoning: true }],
    },
  },
});
cfg.piAuthJson = JSON.stringify({
  alpha: { type: "api", key: "k-alpha" },
  beta: { type: "api", key: "k-beta" },
});
cfg.piSettingsJson = JSON.stringify({ defaultProvider: "alpha", defaultModel: "alpha-a" });
const source = bootstrapModelSource();

const r = {
  bootstrapped: source !== null && source.ok,
  selected: source?.selected ?? "",
  switched: false,
  switchedTo: "",
  followQueued: false,
  closed: false,
};

hooks.on<{ turn: number }>(HOOK_TURN_END, (p) => {
  if (p.turn !== 1 || r.switched) return;
  const sm = handleCommand(JSON.stringify({ cmd: "set_model", provider: "beta", model: "beta-b" }));
  r.switched = sm.ok;
  r.switchedTo = sm.ok ? "beta/beta-b" : String(sm.error);
  const fu = handleCommand(JSON.stringify({ cmd: "follow_up", text: FOLLOWUP_TEXT }));
  r.followQueued = fu.ok;
});
hooks.on<{ turn: number }>(HOOK_TURN_END, (p) => {
  if (p.turn !== 2 || !r.switched) return;
  r.closed = post(JSON.stringify({ cmd: "close" })).ok;
});

// 长活入口：agent.js 顶层在 close 后落定，本模块尾部才继续（emit 汇总 + exit 0）。
await import("./agent.js");
emit("set_model_probe", r);
exit(0);

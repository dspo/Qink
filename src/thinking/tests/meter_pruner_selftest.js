// M18 token 计量 / 工具结果剪枝 seam 自测：
//   - DefaultTokenMeter：provider usage 权威 + 尾部估算兜底；
//   - DefaultToolResultPruner：容量门 / 保留最近 N / 幂等 / append-only（前缀字节不变）；
//   - seam swap：setTokenMeter/setPruner 后 compaction 导出函数委托到新实现。
// 经 `harness run tests/meter_pruner_selftest.js` 执行（ctest meter_pruner）；
// 结果以 {"kind":"selftest","suite":"meter_pruner",...} raw JSON 写 stdout。
import { exit, print } from "engine:runtime";
import { mkdir } from "engine:fs";
import * as session from "../business/session.js";
import { estimateContextTokens, microcompact } from "../business/compaction.js";
import {
  DefaultTokenMeter,
  estimateTokens,
  getTokenMeter,
  setTokenMeter,
} from "../business/tokenmeter.js";
import {
  CLEARED_TOOL_RESULT,
  DefaultToolResultPruner,
  getPruner,
  setPruner,
} from "../business/pruner.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// n token 的文本（estimateTokens = ceil(len/4) = n）。
function tok(n) {
  return "x".repeat(n * 4);
}

// ---- 1. estimateTokens：chars/4 向上取整 ----

check("estimate_empty", estimateTokens("") === 0);
check("estimate_one", estimateTokens("a") === 1);
check("estimate_four", estimateTokens("abcd") === 1);
check("estimate_five", estimateTokens("abcde") === 2);
check("estimate_4000", estimateTokens("x".repeat(4000)) === 1000);

// ---- 2. DefaultTokenMeter：usage 已计量前缀 + 尾部估算 ----

const meter = new DefaultTokenMeter();
const usage = { input: 1000, output: 10, cacheRead: 4000, cacheWrite: 500, cacheWrite1h: 0 };
const chatMessages = [
  { role: "user", content: tok(100) }, // 100
  { role: "assistant", content: [{ type: "text", text: tok(100) }] }, // 100
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: tok(200) }] }, // 200
];
check("meter_no_usage_estimates_all", meter.measure(chatMessages) === 400);
// 边界 = 最后一条 assistant（index 1）：base 5000 + assistant 100 + tool_result 200
check("meter_usage_authoritative", meter.measure(chatMessages, usage) === 5300);
check(
  "meter_usage_without_assistant_falls_back",
  meter.measure([{ role: "user", content: tok(100) }], usage) === 100,
);
// cacheWrite 不计入基；contextWindow 仅作提示、不改变计量。
check("meter_ignores_cache_write", meter.measure(chatMessages, { ...usage, cacheWrite: 999999 }) === 5300);
check(
  "meter_accepts_context_window_hint",
  meter.measure(chatMessages, usage, { contextWindow: 200000 }) === 5300,
);
check("meter_system_message_zero", meter.measure([{ role: "system", content: tok(100) }]) === 0);
check("meter_default_registered", getTokenMeter() instanceof DefaultTokenMeter);

// ---- 3. DefaultToolResultPruner：容量门 / keepRecent / 幂等 / append-only ----

const dir = "/tmp/tjs-meter-pruner-selftest-" + Date.now() + "-" + session.genId();
mkdir(dir);
const pruner = new DefaultToolResultPruner();
let seq = 0;

// 8 条工具结果（每条 100 token）+ 8 条 assistant 文本；总估算 ≈ 816 token。
function makeToolSession(name) {
  const path = dir + "/" + name + ".jsonl";
  session.createSession(path, session.genId(), "/tmp/proj");
  for (let i = 0; i < 8; i++) {
    session.appendMessage(path, { role: "assistant", content: [{ type: "text", text: "call-" + i }] });
    session.appendMessage(path, {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t" + (++seq), content: tok(100) }],
    });
  }
  return path;
}

function projectionText(entry) {
  const content = entry.message.content;
  return Array.isArray(content) ? content.map((b) => b.text || "").join("\n") : content;
}

function flattenEntries(nodes) {
  const out = [];
  for (const node of nodes) {
    out.push(node.entry);
    for (const child of flattenEntries(node.children)) out.push(child);
  }
  return out;
}

function toolResultsOf(path) {
  return session
    .buildSessionProjection(path)
    .filter((e) => e.type === "message" && e.message.role === "toolResult");
}

// 无容量信息 / 未越门 → 不动作。
const gatePath = makeToolSession("gate");
check("prune_no_opts_noop", pruner.prune(gatePath) === 0);
check("prune_large_window_noop", pruner.prune(gatePath, { contextWindow: 200000 }) === 0);
check("prune_invalid_window_noop", pruner.prune(gatePath, { contextWindow: -1 }) === 0);
check("prune_invalid_max_noop", pruner.prune(gatePath, { maxContextTokens: 0 }) === 0);

// window 500 × 0.9 = 450 → 越门，保留最近 5 条 → 清 3 条。
check("prune_capacity_gate_clears_old", pruner.prune(gatePath, { contextWindow: 500 }) === 3);
let projected = toolResultsOf(gatePath);
check("prune_keeps_all_entries", projected.length === 8);
check(
  "prune_old_results_cleared",
  projected.slice(0, 3).every((e) => projectionText(e) === CLEARED_TOOL_RESULT),
);
check(
  "prune_recent_results_intact",
  projected.slice(3).every((e) => projectionText(e) === tok(100)),
);
const rawEntries = flattenEntries(session.getTree(gatePath));
const rawMessages = rawEntries.filter((e) => e.type === "message");
check("prune_raw_history_unchanged", rawMessages.length === 16 && rawEntries.length === 19);
const rawToolEntries = rawMessages.filter((e) => e.message.role === "toolResult");
check(
  "prune_raw_results_unchanged",
  rawToolEntries.length === 8 && rawToolEntries.every((e) => projectionText(e) === tok(100)),
);
check(
  "prune_append_only_context_edit",
  rawEntries.filter((e) => e.type === "context_edit").length === 3,
);
check("prune_idempotent", pruner.prune(gatePath, { contextWindow: 500 }) === 0);
check("prune_idempotent_no_new_edits", flattenEntries(session.getTree(gatePath)).length === 19);

// 显式 maxContextTokens 优先于 contextWindow。
const maxPath = makeToolSession("max");
check("prune_max_high_noop", pruner.prune(maxPath, { maxContextTokens: 100000 }) === 0);
check(
  "prune_max_wins_over_window",
  pruner.prune(maxPath, { maxContextTokens: 450, contextWindow: 200000 }) === 3,
);

// keepRecent 可调（8 组 − 保留 6 = 清 2；结果体量加大以满足 256 tokens 最小节省门槛）。
const keepPath = dir + "/keep.jsonl";
session.createSession(keepPath, session.genId(), "/tmp/proj");
for (let i = 0; i < 8; i++) {
  session.appendMessage(keepPath, { role: "assistant", content: [{ type: "text", text: "call-" + i }] });
  session.appendMessage(keepPath, {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "k" + (++seq), content: tok(200) }],
  });
}
check("prune_keep_recent_custom", pruner.prune(keepPath, { maxContextTokens: 450, keepRecent: 6 }) === 2);
check(
  "prune_keep_recent_respected",
  toolResultsOf(keepPath).slice(2).every((e) => projectionText(e) === tok(200)),
);

// 工具结果不足以清（keep ≥ 条数）→ 不动作。
const fewPath = dir + "/few.jsonl";
session.createSession(fewPath, session.genId(), "/tmp/proj");
for (let i = 0; i < 2; i++) {
  session.appendMessage(fewPath, { role: "assistant", content: [{ type: "text", text: "big-" + i }] });
  session.appendMessage(fewPath, {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "f" + i, content: tok(500) }],
  });
}
check("prune_too_few_results_noop", pruner.prune(fewPath, { maxContextTokens: 100 }) === 0);

// 自定义 keepRecent 下限：0 按 1 处理（8 − 1 = 清 7）。
const floorPath = makeToolSession("floor");
check("prune_keep_recent_floor_one", pruner.prune(floorPath, { maxContextTokens: 450, keepRecent: 0 }) === 7);

// ---- 4. seam swap：compaction 导出函数委托到替换后的实现 ----

let seenLastUsage;
let seenMessages = 0;
const fakeMeter = {
  measure(messages, lastUsage) {
    seenMessages = messages.length;
    seenLastUsage = lastUsage;
    return 4242;
  },
};
setTokenMeter(fakeMeter);
check("meter_swap_registered", getTokenMeter() === fakeMeter);
check("meter_swap_estimation_delegates", estimateContextTokens(chatMessages, usage) === 4242);
check("meter_swap_receives_messages", seenMessages === 3);
check("meter_swap_receives_usage", seenLastUsage === usage);
setTokenMeter(undefined);
check("meter_swap_reset_default", getTokenMeter() instanceof DefaultTokenMeter);
check("meter_swap_reset_behavior", estimateContextTokens(chatMessages, usage) === 5300);

const pruneCalls = [];
const fakePruner = {
  prune(path, opts) {
    pruneCalls.push({ path, opts });
    return 7;
  },
};
setPruner(fakePruner);
check("pruner_swap_registered", getPruner() === fakePruner);
check("pruner_swap_microcompact_delegates", microcompact("/tmp/not-a-session.jsonl", {
  contextWindow: 1000,
  keepRecentToolResults: 3,
  triggerRatio: 0.5,
}) === 7);
check("pruner_swap_call_count", pruneCalls.length === 1);
check("pruner_swap_path", pruneCalls[0].path === "/tmp/not-a-session.jsonl");
check("pruner_swap_keep_recent", pruneCalls[0].opts.keepRecent === 3);
check("pruner_swap_threshold", pruneCalls[0].opts.maxContextTokens === 500);
check("pruner_swap_window", pruneCalls[0].opts.contextWindow === 1000);
// 无效窗口在 seam 之前短路：不再触达 provider。
check("pruner_swap_invalid_window_short_circuit", microcompact("/tmp/x.jsonl", { contextWindow: 0 }) === 0);
check("pruner_swap_short_circuit_no_call", pruneCalls.length === 1);
setPruner(undefined);
check("pruner_swap_reset_default", getPruner() instanceof DefaultToolResultPruner);

// 重置后默认 provider 仍走 append-only 剪枝。
const resetPath = makeToolSession("reset");
check("pruner_swap_reset_behavior", microcompact(resetPath, { contextWindow: 500 }) === 3);
check(
  "pruner_swap_reset_append_only",
  flattenEntries(session.getTree(resetPath)).filter((e) => e.type === "context_edit").length === 3,
);

const ok = failures.length === 0;
print(
  JSON.stringify({
    kind: "selftest",
    suite: "meter_pruner",
    ok,
    failures,
    ...checks,
  }),
);
exit(ok ? 0 : 1);
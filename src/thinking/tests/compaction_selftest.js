// 上下文管理纯函数自测（M12）：token 估算 / 阈值判定 / 切点选择 / 摘要序列化。
// 经 `harness run tests/compaction_selftest.js` 执行（ctest compaction）；
// 结果以 {"kind":"selftest","suite":"compaction",...} raw JSON 写 stdout。
// 纯函数断言（generateSummary/compactSession 的 LLM 全链路见 compaction_e2e）。
import { exit, print } from "engine:runtime";
import { mkdir } from "engine:fs";
import * as session from "../business/session.js";
import {
  CLEARED_TOOL_RESULT,
  SUMMARIZATION_PROMPT,
  estimateContextTokens,
  estimateTokens,
  findCutPoint,
  microcompact,
  serializeConversation,
  shouldCompact,
} from "../business/compaction.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// ---- 1. estimateTokens：chars/4 向上取整 ----

check("estimate_empty", estimateTokens("") === 0);
check("estimate_one", estimateTokens("a") === 1);
check("estimate_four", estimateTokens("abcd") === 1);
check("estimate_five", estimateTokens("abcde") === 2);
check("estimate_4000", estimateTokens("x".repeat(4000)) === 1000);

// ---- 2. shouldCompact：严格大于 window − reserve ----

check("should_compact_below", shouldCompact(900, 1000, 100) === false);
check("should_compact_boundary", shouldCompact(900, 1000, 0) === false);
check("should_compact_above", shouldCompact(901, 1000, 100) === true);
check("should_compact_zero_reserve_boundary", shouldCompact(1000, 1000, 0) === false);
check("should_compact_zero_reserve_above", shouldCompact(1001, 1000, 0) === true);
check("should_compact_over_window", shouldCompact(1200, 1000, 100) === true);

// ---- 3. findCutPoint：只在 user/assistant 边界切，绝不切 toolResult ----

let seq = 0;
const TS = "2026-01-01T00:00:00.000Z";
// 生成 n token 的文本（estimateTokens = ceil(len/4) = n）。
function tok(n) {
  return "x".repeat(n * 4);
}
function msgEntry(role, text) {
  const id = (++seq).toString(16).padStart(8, "0");
  let message;
  if (role === "assistant") message = { role, content: [{ type: "text", text }] };
  else if (role === "toolResult")
    message = { role, toolCallId: "t" + seq, toolName: "Read", content: [{ type: "text", text }] };
  else message = { role, content: text };
  return { type: "message", id, parentId: null, timestamp: TS, message };
}

// A：预算在 assistant 边界处达成 → 切在该 assistant。
const entriesA = [
  msgEntry("user", tok(100)), // 0
  msgEntry("assistant", tok(100)), // 1
  msgEntry("toolResult", tok(100)), // 2
  msgEntry("assistant", tok(100)), // 3
  msgEntry("user", tok(100)), // 4
  msgEntry("assistant", tok(100)), // 5
];
const cutA = findCutPoint(entriesA, 250);
check("cut_a_boundary_assistant", cutA === 3 && entriesA[cutA].message.role === "assistant");

// B：预算恰在 toolResult 达成 → 向前对齐到其 tool_use assistant（工具结果随调用保留）。
const entriesB = [
  msgEntry("user", tok(100)), // 0
  msgEntry("assistant", tok(100)), // 1 —— tool_use 调用
  msgEntry("toolResult", tok(100)), // 2
  msgEntry("toolResult", tok(100)), // 3
  msgEntry("assistant", tok(100)), // 4
];
const cutB = findCutPoint(entriesB, 250);
check("cut_b_never_tool_result", cutB === 1 && entriesB[cutB].message.role === "assistant");
check("cut_b_keeps_tool_pair", cutB < 2 && cutB <= 1);

// C：整段历史仍在预算内 → 不切（返回 entries.length）。
check("cut_none_within_budget", findCutPoint(entriesB, 10000) === entriesB.length);

// D：含 tool_result 块的 user 消息不是边界（避免孤立结果）。
const mixedUser = {
  type: "message",
  id: (++seq).toString(16).padStart(8, "0"),
  parentId: null,
  timestamp: TS,
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "t1", content: tok(100) }],
  },
};
const entriesD = [msgEntry("assistant", tok(100)), mixedUser, msgEntry("assistant", tok(100))];
const cutD = findCutPoint(entriesD, 150);
check("cut_d_skip_embedded_tool_result", cutD === 0 && entriesD[cutD].message.role === "assistant");

// E：compaction entry 不是边界 → 向后找第一条合法消息边界。
const compEntry = {
  type: "compaction",
  id: (++seq).toString(16).padStart(8, "0"),
  parentId: null,
  timestamp: TS,
  summary: tok(50),
  firstKeptEntryId: "deadbeef",
  tokensBefore: 1,
};
const entriesE = [compEntry, msgEntry("user", tok(100)), msgEntry("assistant", tok(100))];
const cutE = findCutPoint(entriesE, 250);
check("cut_e_skip_compaction_entry", cutE === 1 && entriesE[cutE].type === "message");

// F：空历史。
check("cut_empty", findCutPoint([], 100) === 0);

// G：预算 0 → 至少保留最后一条消息（assistant 边界）。
const cutG = findCutPoint(entriesA, 0);
check("cut_zero_budget_last_boundary", cutG === 5 && entriesA[cutG].message.role === "assistant");

// ---- 4. estimateContextTokens：usage 已计量前缀 + 尾部估算 ----

const usage = { input: 1000, output: 10, cacheRead: 4000, cacheWrite: 500, cacheWrite1h: 0 };
const chatMessages = [
  { role: "user", content: tok(100) }, // 100
  { role: "assistant", content: [{ type: "text", text: tok(100) }] }, // 100
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: tok(200) }] }, // 200
];
check("context_tokens_no_usage", estimateContextTokens(chatMessages) === 400);
// 边界 = 最后一条 assistant（index 1）：base 5000 + assistant 100 + tool_result 200
check("context_tokens_with_usage", estimateContextTokens(chatMessages, usage) === 5300);
// 无 assistant 锚点 → 退化为全量估算（不把 usage 当整段前缀）。
check(
  "context_tokens_usage_without_assistant",
  estimateContextTokens([{ role: "user", content: tok(100) }], usage) === 100,
);

// ---- 5. serializeConversation：角色前缀 / tool call / 截断 / thinking 省略 ----

const bigResult = "A".repeat(2000) + "TAIL-MARKER-SHOULD-BE-OMITTED";
const serialized = serializeConversation([
  { role: "user", content: "Hello there" },
  {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "SECRET-REASONING" },
      { type: "text", text: "Calling tool." },
      { type: "tool_use", id: "t1", name: "Read", input: { path: "/a" } },
    ],
  },
  { role: "toolResult", toolCallId: "t1", toolName: "Read", content: [{ type: "text", text: bigResult }] },
  { role: "assistant", content: [{ type: "text", text: "Done." }] },
]);
check("serialize_user", serialized.includes("[User]: Hello there"));
check("serialize_assistant", serialized.includes("[Assistant]: Calling tool."));
check("serialize_assistant_tool_calls", serialized.includes('[Assistant tool calls]: Read({"path":"/a"})'));
check("serialize_tool_result", serialized.includes("[Tool result]: " + "A".repeat(2000)));
check("serialize_tool_result_truncation_marker", serialized.includes("truncated"));
check("serialize_tool_result_omits_tail", !serialized.includes("TAIL-MARKER-SHOULD-BE-OMITTED"));
check("serialize_omits_thinking", !serialized.includes("SECRET-REASONING"));
check("serialize_final_assistant", serialized.includes("[Assistant]: Done."));

// 纯 user tool_result 块（兼容桥形状）也渲染为工具结果而非用户文本。
const bridgeSerialized = serializeConversation([
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t9", content: "result-body" }] },
]);
check("serialize_bridge_tool_result", bridgeSerialized === "[Tool result]: result-body");

// ---- 6. summarization prompt：固定分节 + 迭代合并语义 ----

check("prompt_goal", SUMMARIZATION_PROMPT.includes("## Goal"));
check("prompt_constraints", SUMMARIZATION_PROMPT.includes("## Constraints & Preferences"));
check("prompt_progress", SUMMARIZATION_PROMPT.includes("## Progress"));
check("prompt_progress_done", SUMMARIZATION_PROMPT.includes("### Done"));
check("prompt_progress_in_progress", SUMMARIZATION_PROMPT.includes("### In Progress"));
check("prompt_progress_blocked", SUMMARIZATION_PROMPT.includes("### Blocked"));
check("prompt_key_decisions", SUMMARIZATION_PROMPT.includes("## Key Decisions"));
check("prompt_next_steps", SUMMARIZATION_PROMPT.includes("## Next Steps"));
check("prompt_critical_context", SUMMARIZATION_PROMPT.includes("## Critical Context"));
check("prompt_iterative_merge", SUMMARIZATION_PROMPT.includes("previous summary"));

// ---- 7. microcompact：仅贴近容量时清旧工具结果（append-only context_edit）----

const dir = "/tmp/tjs-compaction-selftest-" + Date.now() + "-" + session.genId();
mkdir(dir);
const microPath = dir + "/micro.jsonl";
session.createSession(microPath, session.genId(), "/tmp/proj");
const toolIds = [];
for (let i = 0; i < 8; i++) {
  session.appendMessage(microPath, { role: "assistant", content: [{ type: "text", text: "call-" + i }] });
  toolIds.push(
    session.appendMessage(microPath, {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t" + i, content: tok(100) }],
    }),
  );
}
const rawPath = dir + "/micro-small.jsonl";
session.createSession(rawPath, session.genId(), "/tmp/proj");
session.appendMessage(rawPath, { role: "user", content: "small" });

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

// 8×100 token 工具结果 ≈ 800+ token；window 500 × 0.9 = 450 → 越阈值，保留最近 5 条 → 清 3 条。
const cleared = microcompact(microPath, { contextWindow: 500 });
check("microcompact_clears_old_results", cleared === 3);
let projection = session.buildSessionProjection(microPath);
const projectedToolResults = projection.filter(
  (e) => e.type === "message" && e.message.role === "toolResult",
);
check("microcompact_keeps_all_entries", projectedToolResults.length === 8);
check(
  "microcompact_old_results_cleared",
  projectedToolResults.slice(0, 3).every((e) => projectionText(e) === CLEARED_TOOL_RESULT),
);
check(
  "microcompact_recent_results_intact",
  projectedToolResults.slice(3).every((e) => projectionText(e) === tok(100)),
);
const rawEntries = flattenEntries(session.getTree(microPath));
const rawMessages = rawEntries.filter((e) => e.type === "message");
check(
  "microcompact_raw_history_unchanged",
  rawMessages.length === 16 && rawEntries.length === 19,
);
const rawToolEntries = rawMessages.filter((e) => e.message.role === "toolResult");
check(
  "microcompact_raw_results_unchanged",
  rawToolEntries.length === 8 && rawToolEntries.every((e) => projectionText(e) === tok(100)),
);
check(
  "microcompact_appends_context_edit",
  rawEntries.filter((e) => e.type === "context_edit").length === 3,
);
// 幂等：已清空的条目不再重复清；小上下文完全不动。
check("microcompact_idempotent", microcompact(microPath, { contextWindow: 500 }) === 0);
check("microcompact_small_context_noop", microcompact(rawPath, { contextWindow: 200000 }) === 0);

const ok = failures.length === 0;
print(
  JSON.stringify({
    kind: "selftest",
    suite: "compaction",
    ok,
    failures,
    ...checks,
  }),
);
exit(ok ? 0 : 1);

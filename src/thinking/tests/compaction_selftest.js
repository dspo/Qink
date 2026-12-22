// 上下文管理纯函数自测（M12+）：token 估算 / 阈值判定 / 切点选择 / 摘要序列化 /
// 有效 usage 判定 / microcompact 触发门与保护规则 / 压缩熔断守卫。
// 经 `harness run tests/compaction_selftest.js` 执行（ctest compaction）；
// 结果以 {"kind":"selftest","suite":"compaction",...} raw JSON 写 stdout。
// 纯函数断言（generateSummary/compactSession 的 LLM 全链路 + agent loop 级熔断见 compaction_test.py）。
import { exit, print } from "engine:runtime";
import { mkdir } from "engine:fs";
import * as session from "../business/session.js";
import {
  AUTOCOMPACT_BUFFER_TOKENS,
  autoCompactThresholdTokens,
  CLEARED_TOOL_RESULT,
  compactionDisabled,
  evaluateRapidRefill,
  initialCompactionGuardState,
  isUsableContextUsage,
  MICROCOMPACT_KEEP_RECENT_GROUPS,
  MICROCOMPACT_MIN_TOKEN_SAVINGS,
  SUMMARIZATION_PROMPT,
  estimateContextTokens,
  estimateTokens,
  findCutPoint,
  microcompact,
  microcompactThresholdTokens,
  outputReserveTokens,
  recordCompactionFailure,
  recordCompactionSuccess,
  recordToolTurn,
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

// ---- 2. shouldCompact：严格大于 window − reserve − 固定 buffer（13K，ZCode preflight-v1）----

check("buffer_constant", AUTOCOMPACT_BUFFER_TOKENS === 13000);
// buffer 生效面：window 100K、reserve 20K → 阈值 67K；等值不触发，+1 触发。
check("should_compact_below", shouldCompact(67000, 100000, 20000) === false);
check("should_compact_boundary", shouldCompact(67000, 100000, 20000) === false);
check("should_compact_above", shouldCompact(67001, 100000, 20000) === true);
// 阈值夹零：小窗口（window−reserve−buffer < 0）→ 阈值 0，任何非空上下文都触发
//（真实模型窗口远大于此；夹零保证极小测试窗口下 compaction 检查永不失效）。
check("threshold_clamped_zero", autoCompactThresholdTokens(1000, 100) === 0);
check("should_compact_small_window", shouldCompact(1, 1000, 100) === true);
check("should_compact_over_window", shouldCompact(120000, 100000, 20000) === true);

// ---- 2b. outputReserveTokens：min(maxOutput||32K, max(21K, 8%×window)) ----

check("reserve_small_window_floor", outputReserveTokens(100000) === 21000); // max(21K, 8K)=21K
check("reserve_200k", outputReserveTokens(200000) === 21000); // max(21K, 16K)=21K
check("reserve_1m_ratio", outputReserveTokens(1000000) === 32000); // max(21K, 80K) → min(32K, 80K)
check("reserve_max_output_override", outputReserveTokens(1000000, 64000) === 64000); // min(64K, 80K)
check("reserve_max_output_capped", outputReserveTokens(200000, 64000) === 21000); // min(64K, 21K)
check("reserve_invalid_max_output", outputReserveTokens(200000, 0) === 21000); // 非法 maxOutput → 缺省 32K 与 21K 取小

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

// ---- 4b. 有效 usage 判定 + 无 usage 长会话兜底（真实事故回归面）----

// 全零 usage（provider 不回传 usage 的 wire，如 bailian/deepseek）不作基线。
const zeroUsage = { input: 0, output: 0, reasoningTokens: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
check("usage_validity_undefined", isUsableContextUsage(undefined) === false);
check("usage_validity_zero", isUsableContextUsage(zeroUsage) === false);
check("usage_validity_input_only", isUsableContextUsage({ ...zeroUsage, input: 10 }) === true);
check("usage_validity_cache_read_only", isUsableContextUsage({ ...zeroUsage, cacheRead: 500 }) === true);
check("usage_validity_non_finite", isUsableContextUsage({ ...zeroUsage, input: NaN }) === false);

// 事故回归：长会话无任何有效 usage → 全量 chars/4 估算仍能越过阈值触发压缩。
// （agent loop 侧的端到端回归见 compaction_test.py 剧本五 no_usage。）
const noUsageSession = [
  { role: "user", content: tok(30000) },
  { role: "assistant", content: [{ type: "text", text: tok(2000) }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: tok(10000) }] },
];
const estNoUsage = estimateContextTokens(noUsageSession, undefined);
check("no_usage_full_estimate_total", estNoUsage === 42000);
const reserveNoUsage = outputReserveTokens(60000); // 21000 → 阈值 60000−21000−13000 = 26000
check("no_usage_compaction_triggers", shouldCompact(estNoUsage, 60000, reserveNoUsage) === true);
check(
  "no_usage_below_threshold_no_trigger",
  shouldCompact(estimateContextTokens([{ role: "user", content: tok(100) }], undefined), 60000, reserveNoUsage) === false,
);
// 同一会话若被错误地以零 usage 作基线，估算会抵成尾部增量（旧缺陷面，钉住不回潮）。
check(
  "zero_usage_baseline_would_underestimate",
  estimateContextTokens(noUsageSession, zeroUsage) === 10000 + 2000,
);

// ---- 4c. microcompact 触发门：min(0.9×阈值, 阈值−2K) ----

check("micro_threshold_ratio_dominates", microcompactThresholdTokens(67000) === 60300); // 60300 < 65000
check("micro_threshold_buffer_dominates", microcompactThresholdTokens(21000) === 18900); // 18900 < 19000
check("micro_threshold_zero", microcompactThresholdTokens(0) === 0);
check("micro_keep_groups_constant", MICROCOMPACT_KEEP_RECENT_GROUPS === 5);
check("micro_min_savings_constant", MICROCOMPACT_MIN_TOKEN_SAVINGS === 256);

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

// ---- 7b. microcompact 保护规则 / 组语义 / 最小节省门槛 ----

const dir2 = "/tmp/tjs-compaction-selftest2-" + Date.now() + "-" + session.genId();
mkdir(dir2);
const guardPath = dir2 + "/micro-guard.jsonl";
session.createSession(guardPath, session.genId(), "/tmp/proj");
// 三个旧组（每组锚点 assistant(tool_use) + 2 条结果）+ 一个受保护旧组（is_error + 图像）+ 新组。
// 组内锚点用 tool_use 块开组；受保护结果夹在旧组里，验证组内保护不清。
function assistantToolUse(id, name) {
  return { role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] };
}
// 旧组 1：2 条大结果（各 200 token）→ 可清，节省 2×(200−9) = 382 ≥ 256。
session.appendMessage(guardPath, assistantToolUse("u1", "Read"));
session.appendMessage(guardPath, { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: tok(200) }] });
session.appendMessage(guardPath, { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: tok(200) }] });
// 旧组 2：错误结果（保护）+ 图像结果（保护）+ 一条可清结果。
session.appendMessage(guardPath, assistantToolUse("u2", "Bash"));
session.appendMessage(guardPath, { role: "user", content: [{ type: "tool_result", tool_use_id: "u2", content: tok(200), is_error: true }] });
session.appendMessage(guardPath, { role: "user", content: [{ type: "tool_result", tool_use_id: "u2", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] }] });
session.appendMessage(guardPath, { role: "user", content: [{ type: "tool_result", tool_use_id: "u2", content: tok(200) }] });
// 新组（保留面，keepRecentToolResults=1）：2 条小结果原文必须完好。
session.appendMessage(guardPath, assistantToolUse("u3", "Grep"));
session.appendMessage(guardPath, { role: "user", content: [{ type: "tool_result", tool_use_id: "u3", content: tok(100) }] });
session.appendMessage(guardPath, { role: "user", content: [{ type: "tool_result", tool_use_id: "u3", content: tok(100) }] });

function projectedResults(path) {
  return session
    .buildSessionProjection(path)
    .filter((e) => e.type === "message" && e.message.role === "toolResult");
}

// 组语义：keepRecentToolResults=1 → 保留最近 1 组；旧组 1（可清，2条）与旧组 2（保护外
// 只剩 1 条可清）进入清理面；预计节省 = 3×(200−9) = 573 ≥ 256 → 动手。
const clearedGuard = microcompact(guardPath, {
  contextWindow: 100000,
  maxContextTokens: 500,
  keepRecentToolResults: 1,
});
check("micro_group_clears_old_clearable", clearedGuard === 3);
const pg = projectedResults(guardPath);
// pg 序：组1×2、组2×3、新组×2；受保护条目投影内容逐字保留。
const imageResultIntact = pg[3].message.content.some((b) => b.type === "image");
check("micro_protects_error_result", projectionText(pg[2]) === tok(200));
check("micro_protects_image_result", imageResultIntact);
check("micro_clearable_in_protected_group_cleared", projectionText(pg[4]) === CLEARED_TOOL_RESULT);
check("micro_newest_group_intact", projectionText(pg[5]) === tok(100) && projectionText(pg[6]) === tok(100));

// 最小节省门槛：仅 2 条小结果可清（2×(100−9) = 182 < 256）→ 全有全无地不动手、不追加编辑。
const smallSavingsPath = dir2 + "/micro-savings.jsonl";
session.createSession(smallSavingsPath, session.genId(), "/tmp/proj");
session.appendMessage(smallSavingsPath, assistantToolUse("v1", "Read"));
session.appendMessage(smallSavingsPath, { role: "user", content: [{ type: "tool_result", tool_use_id: "v1", content: tok(100) }] });
session.appendMessage(smallSavingsPath, { role: "user", content: [{ type: "tool_result", tool_use_id: "v1", content: tok(100) }] });
session.appendMessage(smallSavingsPath, assistantToolUse("v2", "Read"));
session.appendMessage(smallSavingsPath, { role: "user", content: [{ type: "tool_result", tool_use_id: "v2", content: tok(100) }] });
session.appendMessage(smallSavingsPath, { role: "user", content: [{ type: "tool_result", tool_use_id: "v2", content: tok(100) }] });
const editCount = (path) => flattenEntries(session.getTree(path)).filter((e) => e.type === "context_edit").length;
check(
  "micro_min_savings_blocks",
  microcompact(smallSavingsPath, { contextWindow: 100000, maxContextTokens: 100, keepRecentToolResults: 1 }) === 0,
);
check("micro_min_savings_no_edits_appended", editCount(smallSavingsPath) === 0);

// ---- 8. 熔断守卫：连续失败 / rapid-refill（run 级，ZCode 语义映射）----

// 连续失败 ≥3 → 失败熔断；成功不清除已置位的本 run 停用（设计语义：本 run 停止尝试）。
const gf = initialCompactionGuardState();
check("guard_initial_active", compactionDisabled(gf) === false);
recordCompactionFailure(gf);
recordCompactionFailure(gf);
check("guard_two_failures_still_active", compactionDisabled(gf) === false);
recordCompactionFailure(gf);
check("guard_three_failures_disabled", compactionDisabled(gf) === true);
recordCompactionSuccess(gf, 0);
check("guard_success_not_revive_disabled", compactionDisabled(gf) === true);

// 失败计数在成功后清零（未达阈值前）。
const gf2 = initialCompactionGuardState();
recordCompactionFailure(gf2);
recordCompactionFailure(gf2);
recordCompactionSuccess(gf2, 0);
recordCompactionFailure(gf2);
check("guard_failure_count_resets_on_success", compactionDisabled(gf2) === false);

// rapid-refill：首次压缩前的触发不计；压缩后不足 3 个工具轮再触发 → 连续计数；
// 第 3 次连续 refill 熔断拦下。
const gr = initialCompactionGuardState();
let rr = evaluateRapidRefill(gr);
check("refill_first_trigger_uncounted", rr.blocked === false && rr.consecutive === 0);
recordCompactionSuccess(gr, rr.consecutive);
rr = evaluateRapidRefill(gr);
check("refill_first_rapid_uncounted_not_blocked", rr.blocked === false && rr.consecutive === 1);
recordCompactionSuccess(gr, rr.consecutive);
rr = evaluateRapidRefill(gr);
check("refill_second_rapid_not_blocked", rr.blocked === false && rr.consecutive === 2);
recordCompactionSuccess(gr, rr.consecutive);
rr = evaluateRapidRefill(gr);
check("refill_third_rapid_blocked", rr.blocked === true && rr.consecutive === 3);
check("refill_disabled_after_third", compactionDisabled(gr) === true);

// 间隔足够（≥3 个工具轮）→ 连续计数清零。
const gr2 = initialCompactionGuardState();
evaluateRapidRefill(gr2);
recordCompactionSuccess(gr2, 0);
evaluateRapidRefill(gr2); // consecutive 1
recordCompactionSuccess(gr2, 1);
recordToolTurn(gr2);
recordToolTurn(gr2);
recordToolTurn(gr2);
rr = evaluateRapidRefill(gr2);
check("refill_interval_resets", rr.consecutive === 0 && rr.blocked === false);
// 工具轮计数只对已压缩过的会话增长（未压缩前无视）。
const gr3 = initialCompactionGuardState();
recordToolTurn(gr3);
check("tool_turn_before_compaction_ignored", gr3.rapidRefill === undefined);
recordCompactionSuccess(gr3, 0);
recordToolTurn(gr3);
check("tool_turn_counted_after_compaction", gr3.rapidRefill.toolTurnsSinceCompact === 1);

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

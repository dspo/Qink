// Agent 控制流纯函数/信号自测（M13-b）：PendingMessageQueue / DoomLoopGuard /
// RunScope 取消作用域 / AbortSignal 贯穿 dispatch + runBatch。
// 经 `harness run tests/control_selftest.js` 执行（ctest control）；
// 结果以 {"kind":"selftest","suite":"control",...} raw JSON 写 stdout，失败抛错（非零退出）。
import { exit, print } from "engine:runtime";
import {
  DOOM_WARN_THRESHOLD,
  DoomLoopGuard,
  PendingMessageQueue,
  RunScope,
  createApprovalGate,
  createRunScope,
  setCurrentApprovalGate,
} from "../business/control.js";
import { defineTool, dispatch } from "../business/tools.js";
import { runBatch } from "../business/scheduler.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// ---- 1. PendingMessageQueue：steer / followUp 独立 FIFO + drain 顺序 + 空判 ----

const q = new PendingMessageQueue();
check("queue_initially_empty", q.isEmpty === true);

q.steer({ role: "user", content: "steer-1" });
q.steer({ role: "user", content: "steer-2" });
q.followUp({ role: "user", content: "follow-1" });
check("queue_not_empty_with_pending", q.isEmpty === false);
check("queue_counts", q.steeringCount === 2 && q.followUpCount === 1);

const steerDrained = q.drainSteering();
check(
  "queue_steer_fifo",
  steerDrained.length === 2 &&
    steerDrained[0].message.content === "steer-1" &&
    steerDrained[1].message.content === "steer-2",
);
check("queue_steer_drain_clears_only_steering", q.steeringCount === 0 && q.followUpCount === 1);
check("queue_steer_second_drain_empty", q.drainSteering().length === 0);

const followDrained = q.drainFollowUp();
check("queue_followup_fifo", followDrained.length === 1 && followDrained[0].message.content === "follow-1");
check("queue_empty_after_both_drains", q.isEmpty === true);

// 再次入队（drain 后可复用）+ drain 返回快照（追加不影响已取走的数组）。
q.followUp({ role: "user", content: "follow-2" });
const snapshot = q.drainFollowUp();
q.followUp({ role: "user", content: "follow-3" });
check(
  "queue_drain_returns_snapshot",
  snapshot.length === 1 && snapshot[0].message.content === "follow-2" && q.followUpCount === 1,
);

// ---- 1b. 队列运维：quotes 冻结 / 重排（同泳道）/ 清空 / 导出导入（停靠架换手）----

{
  const pq = new PendingMessageQueue();
  const quotes = [{ text: "引用", comment: "批注" }];
  pq.steer({ role: "user", content: "s1 <quote>" }, "steer", quotes, "s1");
  pq.steer({ role: "user", content: "s2" }, "steer", [], "s2");
  pq.followUp({ role: "user", content: "f1" }, "queue", [], "f1");
  const ids = pq.listQueued().map((it) => it.id);
  const snapshot = pq.listQueued();
  check("queue_item_quotes_text", snapshot[0].text === "s1" &&
    snapshot[0].quotes.length === 1 && snapshot[0].quotes[0].text === "引用");
  check("queue_item_visible_text_separate", snapshot[0].text === "s1" &&
    !String(snapshot[0].text).includes("<quote>"));
  check("queue_reorder_up", pq.reorderQueued(ids[1], ids[0]) === "ok" &&
    pq.listQueued().map((it) => it.text).join(",") === "s2,s1,f1");
  check("queue_reorder_noop", pq.reorderQueued(ids[1], ids[0]) === "noop");
  check("queue_reorder_tail", pq.reorderQueued(ids[0], "") === "ok" &&
    pq.listQueued().map((it) => it.text).join(",") === "s1,s2,f1");
  check("queue_reorder_cross_lane", pq.reorderQueued(ids[0], ids[2]) === "cross_lane");
  check("queue_reorder_unknown", pq.reorderQueued("zz", "") === "unknown_id" &&
    pq.reorderQueued(ids[0], "zz") === "unknown_before");
  const exported = pq.exportQueued();
  check("queue_export_shape", exported.length === 3 && exported[0].id === ids[0] &&
    exported[0].lane === "steering" && exported[0].quotes.length === 1);
  const parked = new PendingMessageQueue();
  parked.importQueued(exported);
  check("queue_import_preserves", parked.listQueued().map((it) => it.text).join(",") === "s1,s2,f1" &&
    parked.listQueued()[0].id === ids[0] && parked.listQueued()[0].quotes.length === 1);
  pq.clearQueued();
  check("queue_clear", pq.isEmpty === true);
  parked.drainSteering();
  check("queue_drain_quotes", parked.listQueued().length === 1 &&
    parked.listQueued()[0].lane === "follow_up");
  const follow2 = new PendingMessageQueue();
  follow2.followUp({ role: "user", content: "wire" }, "queue", quotes, "vis");
  const di = follow2.drainFollowUp();
  check("queue_drain_item_fields", di.length === 1 && di[0].text === "vis" &&
    di[0].message.content === "wire" && di[0].quotes.length === 1);
}

// ---- 2. DoomLoopGuard：单调用签名 streak + 提醒阈值（warning 语义，不断路）----

check("doom_warn_threshold", DOOM_WARN_THRESHOLD === 3);
const guard = new DoomLoopGuard(3);
const callA = [{ name: "Read", args: { path: "/a", opts: { b: 1, a: 2 } } }];
const callAReordered = [{ name: "Read", args: { opts: { a: 2, b: 1 }, path: "/a" } }];
const callB = [{ name: "Read", args: { path: "/b" } }];

// 键序归一化（含嵌套对象）：同语义入参恒同签名。
const o1 = guard.observe(callA);
check(
  "doom_first_streak_1",
  o1.warning === false && o1.streak === 1 && typeof o1.signature === "string" && o1.tool === "Read",
);
const o2 = guard.observe(callAReordered); // 键序不同但语义相同 → 同签名
check("doom_stable_signature_key_order", o2.signature === o1.signature && o2.streak === 2);
// 达阈值（3）→ warning 恰一次；streak 继续增长不再重复提醒（每情节恰一次）。
const o3 = guard.observe(callA);
check("doom_warns_at_threshold", o3.warning === true && o3.streak === 3);
const o4 = guard.observe(callA);
check("doom_streak_continues_no_rewarn", o4.warning === false && o4.streak === 4);
check("doom_streak_getter", guard.observe(callA).streak === 5 && guard.streak === 5);

// 断档：不同签名 → streak 重置为 1；已提醒记录清除（新情节可再次提醒）。
const oDifferent = guard.observe(callB);
check(
  "doom_different_call_resets",
  oDifferent.warning === false && oDifferent.streak === 1 && oDifferent.signature !== o1.signature,
);
const oSameAgain = guard.observe(callB);
check("doom_new_streak_counts_from_1", oSameAgain.streak === 2);
const oWarnAgain = guard.observe(callB);
check("doom_new_episode_warns_again", oWarnAgain.warning === true && oWarnAgain.streak === 3);
const oB4 = guard.observe(callB);
check("doom_episode_no_rewarn", oB4.warning === false && oB4.streak === 4);
// A 断档后已从已提醒记录中剪除：新情节再次达阈 → 再次提醒。
guard.observe(callA); // A 重新出现：streak 1
guard.observe(callA); // streak 2
const oARenew3 = guard.observe(callA); // streak 3 → 新情节再次提醒
check("doom_pruned_signature_rewarns", oARenew3.warning === true && oARenew3.streak === 3);

// reset（真实用户输入 / 无工具 turn）→ 计数与已提醒记录全清。
guard.reset();
check("doom_reset_clears_streak", guard.streak === 0);
const oAfterReset = guard.observe(callB);
check("doom_after_reset_streak_1", oAfterReset.streak === 1 && oAfterReset.warning === false);

const oEmpty = guard.observe([]);
check(
  "doom_empty_batch_resets",
  oEmpty.warning === false && oEmpty.streak === 0 && oEmpty.signature === undefined && guard.streak === 0,
);

// 多调用批：逐调用签名——同签名批内重复只计一次（不加速 streak），跨批重复累计。
const guard2 = new DoomLoopGuard(3);
const ab = [{ name: "A", args: {} }, { name: "B", args: {} }];
const aDup = [{ name: "A", args: {} }, { name: "A", args: {} }];
const p1 = guard2.observe(ab);
check("doom_multi_call_first_batch", p1.streak === 1 && p1.warning === false);
const p2 = guard2.observe(aDup); // A 连续第 2 批（批内重复不加速）
check("doom_multi_call_dedup_in_batch", p2.streak === 2 && p2.signature === p1.signature);
const p3 = guard2.observe(aDup);
check("doom_multi_call_warns_at_3", p3.streak === 3 && p3.warning === true);

// 非法阈值回落缺省（构造面容错）。
const guard3 = new DoomLoopGuard(0);
let g3warn = false;
for (let i = 0; i < DOOM_WARN_THRESHOLD; i++) g3warn = guard3.observe(callA).warning;
check("doom_invalid_threshold_falls_back", g3warn === true);

// ---- 3. RunScope：abort 幂等 / onAbort 恰一次 / 解绑 / 已取消立即回调 ----

const scope = createRunScope();
check("scope_initially_live", scope.aborted === false && scope.signal.aborted === false);
let fired = 0;
const unbindA = scope.onAbort(() => {
  fired += 1;
});
const unbindB = scope.onAbort(() => {
  fired += 10;
});
unbindB(); // 解绑后不回调
scope.abort();
scope.abort();
check(
  "scope_abort_once_and_unbind",
  fired === 1 && scope.aborted === true && scope.signal.aborted === true && unbindA !== undefined,
);
const unbindAfter = scope.onAbort(() => {
  fired += 100;
});
check("scope_late_listener_fires_immediately", fired === 101 && typeof unbindAfter === "function");

const dead = createRunScope();
dead.abort();
let deadFired = 0;
dead.onAbort(() => {
  deadFired += 1;
});
check("scope_pre_aborted_immediate_callback", deadFired === 1);

// 一个 scope 的取消不影响另一个（controller 独立）。
const independent = createRunScope();
check("scope_independent", independent.aborted === false);

// ---- 4. AbortSignal 贯穿工具：dispatch / runBatch → execute(args, signal) ----

let seenSignal = null;
defineTool({
  name: "control_signal_probe",
  description: "test-only probe",
  input_schema: { type: "object", properties: {} },
  execute: (args, signal) => {
    seenSignal = signal;
    return { output: "ok", details: args };
  },
});

const live = createRunScope();
seenSignal = null;
const dispatched = await dispatch("control_signal_probe", {}, undefined, live.signal);
check(
  "dispatch_forwards_signal",
  dispatched.output === "ok" && dispatched.isError === false && seenSignal === live.signal,
);

seenSignal = null;
const dispatchedNoSignal = await dispatch("control_signal_probe", {});
check(
  "dispatch_without_signal_passes_undefined",
  dispatchedNoSignal.output === "ok" && seenSignal === undefined,
);

seenSignal = null;
const batchResults = await runBatch([{ id: "c1", name: "control_signal_probe", args: {} }], {
  signal: live.signal,
});
check(
  "runbatch_forwards_signal",
  batchResults.length === 1 && batchResults[0].output === "ok" && seenSignal === live.signal,
);

// 已取消信号：dispatch 不执行工具（无副作用），直接收敛为 aborted 错误面。
const abortedScope = createRunScope();
abortedScope.abort();
seenSignal = null;
const abortedDispatch = await dispatch("control_signal_probe", {}, undefined, abortedScope.signal);
check(
  "dispatch_pre_aborted_skips_execute",
  seenSignal === null && abortedDispatch.output === "aborted" && abortedDispatch.isError === true,
);

// 已取消信号的批次：调用不启动，结果仍与 calls 同序（aborted 结算）。
const abortedBatch = await runBatch(
  [
    { id: "a", name: "control_signal_probe", args: {} },
    { id: "b", name: "control_signal_probe", args: {} },
  ],
  { signal: abortedScope.signal },
);
check(
  "runbatch_pre_aborted_synthesizes_results",
  abortedBatch.length === 2 &&
    abortedBatch.every((r) => r.output === "aborted" && r.isError === true) &&
    seenSignal === null,
);

// ---- 5. 审批 gate（P3a，方案 §3.3）：ApprovalGate 三态 + dispatch 执行前询问 ----

// 收集器 emit（gate 注入面）：control_request 事件落表供断言。
const approvalEvents = [];
const gate = createApprovalGate((type, payload) => {
  if (type === "control_request") approvalEvents.push(payload);
});

// 默认 sandbox：自动放行、零事件（默认模式零行为变化）。
check("gate_default_sandbox", gate.approvalMode === "sandbox");
check("gate_sandbox_auto_allow", (await gate.request("any_tool", { a: 1 })) === "allow");
check("gate_sandbox_zero_events", approvalEvents.length === 0);

// ask 模式：发 control_request（kind permission + 有界摘要）并 await 决策。
gate.setMode("ask");
check("gate_mode_ask", gate.approvalMode === "ask");
const pendingAllow = gate.request("write_file", { path: "a.txt" });
check(
  "gate_ask_emits_control_request",
  approvalEvents.length === 1 &&
    approvalEvents[0].kind === "permission" &&
    approvalEvents[0].tool === "write_file" &&
    typeof approvalEvents[0].id === "string" &&
    approvalEvents[0].id !== "" &&
    approvalEvents[0].summary.includes("a.txt"),
);
check("gate_pending_count", gate.pendingCount === 1);
check("gate_resolve_ok", gate.resolve(approvalEvents[0].id, "allow") === true);
check("gate_allow_outcome", (await pendingAllow) === "allow");
check("gate_allow_not_memorized", gate.isSessionAllowed("write_file") === false);

// deny：未知 decision / 未命中 id 拒绝（不吞没误投），deny 结算。
const pendingDeny = gate.request("bash", { cmd: "x" });
const denyId = approvalEvents[1].id;
check("gate_resolve_bad_decision_false", gate.resolve(denyId, "explode") === false);
check("gate_resolve_unknown_id_false", gate.resolve("nope", "allow") === false);
check("gate_still_pending", gate.pendingCount === 1);
check("gate_resolve_deny_ok", gate.resolve(denyId, "deny") === true);
check("gate_deny_outcome", (await pendingDeny) === "deny");

// allow_session：会话级记忆——同工具二次免问（无新 control_request）。
const pendingSession = gate.request("edit_file", {});
check("gate_session_first_asks", gate.pendingCount === 1);
gate.resolve(approvalEvents[2].id, "allow_session");
check("gate_session_outcome_allow", (await pendingSession) === "allow");
check("gate_session_memorized", gate.isSessionAllowed("edit_file") === true);
check("gate_session_second_skips", (await gate.request("edit_file", {})) === "allow");
check("gate_session_second_zero_events", approvalEvents.length === 3);

// dispatch 集成（真实工具执行前 gate）：callId 作待决 id（UI 卡同 rowId 配对）。
setCurrentApprovalGate(gate);
defineTool({
  name: "approval_probe",
  description: "test-only probe",
  input_schema: { type: "object", properties: {} },
  execute: () => ({ output: "ran" }),
});

const denyRun = dispatch("approval_probe", {}, undefined, undefined, "call-1");
check("dispatch_ask_emits_with_call_id", approvalEvents.length === 4 && approvalEvents[3].id === "call-1");
check("dispatch_resolve_deny", gate.resolve("call-1", "deny") === true);
const denyResult = await denyRun;
check(
  "dispatch_deny_error_face",
  denyResult.isError === true && denyResult.output.includes("user denied"),
);

const allowRun = dispatch("approval_probe", { k: 1 }, undefined, undefined, "call-2");
check("dispatch_resolve_allow", gate.resolve("call-2", "allow") === true);
const allowResult = await allowRun;
check("dispatch_allow_executes", allowResult.output === "ran" && allowResult.isError === false);

// sandbox 模式 dispatch：零询问直跑（默认模式零行为变化）。
gate.setMode("sandbox");
const sandboxEventsBefore = approvalEvents.length;
const autoResult = await dispatch("approval_probe", {}, undefined, undefined, "call-3");
check(
  "dispatch_sandbox_zero_ask",
  autoResult.output === "ran" && approvalEvents.length === sandboxEventsBefore,
);

// 等待审批中 run 取消：gate 立即结算 → dispatch 收敛 aborted 错误面（工具不执行）。
gate.setMode("ask");
const cancelScope = createRunScope();
const cancelRun = dispatch("approval_probe", {}, undefined, cancelScope.signal, "call-4");
check("dispatch_abort_while_pending_asks", approvalEvents.length === sandboxEventsBefore + 1);
cancelScope.abort();
const cancelResult = await cancelRun;
check(
  "dispatch_abort_while_pending_aborted",
  cancelResult.output === "aborted" && cancelResult.isError === true,
);
check("gate_pending_drained_after_abort", gate.pendingCount === 0);

setCurrentApprovalGate(undefined); // 入口结束时的清理动作（agent.ts 同款）

// ---- 汇总 ----

const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "control", ok, checks, failures }));
if (!ok) throw new Error("control_selftest failed: " + JSON.stringify(failures));
exit(0);

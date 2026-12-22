// <harness> 运行时提醒通道自测（runtime reminders 改造）：
//   ① stable-JSON 签名归一化（键序无关 / 嵌套对象）经 TURN_END 观测管线 → doom streak；
//   ② doom 提醒注入 + harness_reminder customType 落盘 + loadContext 回放 round-trip +
//      同字节内容已在活序列时跳过（双条件去重的保留侧）；
//   ③ 预算三线（50/25/10%）状态机：逐线触发、边界严格小于、一次观测只注最深未触发线、
//      真实用户输入 re-anchor、活序列缩短（compaction/pre-step 重建）re-arm、
//      budgetReminders=off 只关预算通道（doom 不受影响）；
//   ④ 每轮注入上限（MAX_WARNINGS_PER_TURN=3）：超限丢弃不重发、每 turn 计数复位。
// 经 `harness run tests/reminders_selftest.js` 执行（ctest reminders）；
// 结果以 {"kind":"selftest","suite":"reminders",...} raw JSON 写 stdout，失败抛错（非零退出）。
// 各驱动步骤间自然 await（钩子分发即切续体），不依赖时钟。
import { exit, print } from "engine:runtime";
import { mkdir } from "engine:fs";
import { hooks } from "../business/hooks.js";
import { HOOK_PRE_STEP, HOOK_TURN_END } from "../business/agent_hooks.js";
import * as session from "../business/session.js";
import {
  BUDGET_REMINDER_LINES,
  HARNESS_REMINDER_CUSTOM_TYPE,
  MAX_WARNINGS_PER_TURN,
  buildBudgetReminder,
  buildDoomReminder,
  configureReminders,
  reminderStatus,
  resetReminders,
} from "../business/reminders.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// 生成 n token 的文本（estimateTokens = ceil(len/4) = n；长度取 4 的倍数保证精确）。
function tok(n) {
  return "x".repeat(n * 4);
}
function userMsg(text) {
  return { role: "user", content: text };
}
// 工具结果消息（块数组内容）：算上下文占用，但不作「真实用户文本」参与 re-anchor 判定。
function toolResultMsg(n) {
  return { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: tok(n) }] };
}

function turnEnd(turn, calls, messages, contextWindow) {
  return hooks.emit(HOOK_TURN_END, { turn, calls: calls || [], messages, contextWindow });
}
function preStep(messages, turn) {
  return hooks.waterfall(HOOK_PRE_STEP, { messages, turn }, () => ({ kind: "enter", messages }));
}
function linesOf(status) {
  return JSON.stringify(status.budgetTriggeredLines);
}

function flattenEntries(nodes) {
  const out = [];
  for (const node of nodes) {
    out.push(node.entry);
    for (const child of flattenEntries(node.children)) out.push(child);
  }
  return out;
}

const dir = "/tmp/tjs-reminders-selftest-" + Date.now() + "-" + session.genId();
mkdir(dir);
function newSessionPath(name) {
  const p = dir + "/" + name + ".jsonl";
  session.createSession(p, session.genId(), "/tmp/proj");
  return p;
}

// ---- 常量与纯 builder（字节确定性）----

check("lines_constant", JSON.stringify(BUDGET_REMINDER_LINES) === JSON.stringify([0.5, 0.25, 0.1]));
check("max_per_turn_constant", MAX_WARNINGS_PER_TURN === 3);
check("custom_type_constant", HARNESS_REMINDER_CUSTOM_TYPE === "harness_reminder");

const budgetBytes = buildBudgetReminder(480, 1000).content;
check("budget_bytes_deterministic", buildBudgetReminder(480, 1000).content === budgetBytes);
check(
  "budget_format",
  budgetBytes ===
    '<harness type="budget">Context budget: approximately 480 tokens remaining (48% of window). Wrap up: deliver your conclusions from what you have; avoid starting broad new investigation.</harness>',
);
check(
  "budget_negative_clamps",
  buildBudgetReminder(-50, 1000).content.includes("approximately 0 tokens remaining (0% of window)"),
);
check(
  "doom_format",
  buildDoomReminder("Read", 3).content ===
    '<harness type="doom">You have called Read with the same input 3 times in a row. Use the existing result to take a different next step, explain the blocker, or ask the user for guidance.</harness>',
);

// ---- ① 签名归一化（键序无关 / 嵌套对象）经 TURN_END 管线 ----

const pathSig = newSessionPath("sig");
configureReminders({ sessionPath: pathSig, budgetReminders: true });
const seedMsgs = [userMsg("seed question")];
const callA = { name: "Read", args: { path: "/a", opts: { b: 1, a: 2 } } };
const callAReordered = { name: "Read", args: { opts: { a: 2, b: 1 }, path: "/a" } };

await turnEnd(1, [callA], seedMsgs, 100000);
check("sig_streak1_no_queue", reminderStatus().doomStreak === 1 && reminderStatus().pending === 0);
await turnEnd(2, [callAReordered], seedMsgs, 100000);
check("sig_key_order_same_streak", reminderStatus().doomStreak === 2 && reminderStatus().pending === 0);
await turnEnd(3, [callAReordered], seedMsgs, 100000);
check("sig_threshold_queues_warning", reminderStatus().doomStreak === 3 && reminderStatus().pending === 1);
await turnEnd(4, [callAReordered], seedMsgs, 100000);
check("sig_streak4_no_requeue", reminderStatus().doomStreak === 4 && reminderStatus().pending === 1);

// ---- ② doom 注入 + harness_reminder 落盘 + 回放 round-trip ----

const decision = await preStep(seedMsgs, 4);
check("prestep_enter_decision", decision.kind === "enter");
const out = decision.messages;
check("doom_injected_one_tail", out.length === seedMsgs.length + 1);
const injected = out[out.length - 1];
check(
  "doom_injected_meta_user",
  injected.role === "user" && typeof injected.content === "string" && injected.content.startsWith('<harness type="doom">'),
);
check("doom_names_tool_and_count", injected.content.includes("Read") && injected.content.includes("3 times in a row"));
check("doom_queue_drained", reminderStatus().pending === 0);

// 落盘：custom_message（customType=harness_reminder）恰一条，content 与注入字节一致。
const recordsSig = flattenEntries(session.getTree(pathSig));
const customs = recordsSig.filter(
  (e) => e.type === "custom_message" && e.customType === HARNESS_REMINDER_CUSTOM_TYPE,
);
check("doom_persisted_once_same_bytes", customs.length === 1 && customs[0].content === injected.content);

// resume 回放：loadContext 把 custom_message 重建为 user 消息（wire 历史仍含提醒）。
const replayed = session.loadContext(pathSig);
check(
  "resume_roundtrip_replay",
  replayed.length === 1 && replayed[0].role === "user" && replayed[0].content === injected.content,
);

// 断档后新情节再次达阈 → 再次入队；活序列已含同字节提醒 → 跳过（不重复注入）。
await turnEnd(5, [{ name: "Ls", args: { path: "/b" } }], seedMsgs, 100000); // A 断档：剪除已提醒记录
await turnEnd(6, [callA], seedMsgs, 100000);
await turnEnd(7, [callA], seedMsgs, 100000);
await turnEnd(8, [callA], seedMsgs, 100000);
check("new_episode_requeued", reminderStatus().pending === 1);
const dedupDecision = await preStep([userMsg("later"), injected], 8);
check(
  "dedup_identical_present_skipped",
  dedupDecision.messages.length === 2 && reminderStatus().pending === 0,
);

// ---- ③ 预算三线（50/25/10%）状态机 ----

const pathBudget = newSessionPath("budget");
configureReminders({ sessionPath: pathBudget, budgetReminders: true });
const win = 1000;
// 真实用户消息内容跨 turn 稳定（tok(10)）：上下文增长全走工具结果（块数组），不触发 re-anchor。
const goal = [userMsg(tok(10))];
const live = (n) => [...goal, toolResultMsg(n)];

let l = live(400); // 410/1000 → 59%：无线触发
await turnEnd(1, [], l, win);
await preStep(l, 1);
check("budget_59pct_no_fire", reminderStatus().pending === 0 && reminderStatus().budgetTriggeredLines.length === 0);

l = live(490); // 500/1000 → 恰 50%：严格小于才触发
await turnEnd(2, [], l, win);
await preStep(l, 2);
check("budget_boundary_no_fire", reminderStatus().budgetTriggeredLines.length === 0);

l = live(520); // 530/1000 → 47%：破 50% 线
await turnEnd(3, [], l, win);
check("budget_crosses_50", reminderStatus().pending === 1 && linesOf(reminderStatus()) === JSON.stringify([0.5]));
const d50 = await preStep(l, 3);
const r50 = d50.messages[d50.messages.length - 1].content;
check("budget50_bytes", r50.startsWith('<harness type="budget">') && r50.includes("approximately 470 tokens remaining (47% of window)"));
check("budget50_drained", reminderStatus().pending === 0);

await turnEnd(4, [], l, win); // 持续低于 50%：同线不重触发
await preStep(l, 4);
check("budget_50_no_refire", reminderStatus().pending === 0 && reminderStatus().budgetTriggeredLines.length === 1);

l = live(750); // 760/1000 → 24%：破 25% 线，数字更新
await turnEnd(5, [], l, win);
check("budget_crosses_25", reminderStatus().pending === 1 && reminderStatus().budgetTriggeredLines.length === 2);
const d25 = await preStep(l, 5);
check("budget25_bytes", d25.messages[d25.messages.length - 1].content.includes("approximately 240 tokens remaining (24% of window)"));

// 跳变连穿多线：一次观测只注最深未触发线（全新状态单独验证）。
resetReminders();
const lJump = live(950); // 960/1000 → 4%：三线同时跌破
await turnEnd(1, [], lJump, win);
check("budget_jump_deepest_only", reminderStatus().pending === 1 && linesOf(reminderStatus()) === JSON.stringify([0.1]));
const dJump = await preStep(lJump, 2);
check("budget_jump_bytes", dJump.messages[dJump.messages.length - 1].content.includes("approximately 40 tokens remaining (4% of window)"));

// 真实用户输入 → re-anchor：已触发线清空，同量级上下文按新周期再次触发。
resetReminders();
l = live(520); // 47% → fire 0.5
await turnEnd(1, [], l, win);
await preStep(l, 2);
check("reanchor_first_fire", reminderStatus().budgetTriggeredLines.length === 1);
const withNewInput = [...l, userMsg("actually use bun instead")]; // 新真实用户输入（插话/新 turn 输入同形）
await preStep(withNewInput, 3); // 观测点：re-anchor（无待发 → 直通）
check("reanchor_lines_cleared", reminderStatus().budgetTriggeredLines.length === 0);
await turnEnd(3, [], withNewInput, win); // 新输入后剩余 464 → 46%：再次破 50%
check("reanchor_refires", reminderStatus().pending === 1 && reminderStatus().budgetTriggeredLines.length === 1);

// 活序列缩短（compaction/pre-step 重建）→ 预算 re-arm（触发线清空、剩余量重算）。
// 重建摘要内容取与原 goal 相同字节：隔离出「纯缩短」路径（不混入用户输入分支）。
resetReminders();
l = live(520);
await turnEnd(1, [], l, win);
await preStep(l, 2);
check("shrink_armed_first", reminderStatus().budgetTriggeredLines.length === 1);
const compacted = [userMsg(tok(10))]; // 压缩后重建的短活序列（同内容、更短）
await turnEnd(2, [], compacted, win);
check("shrink_rearms", reminderStatus().budgetTriggeredLines.length === 0);
check("shrink_no_immediate_fire", reminderStatus().pending === 0); // 重建后剩余 ~99%：不立即触发

// budgetReminders=off：预算通道关断；doom 不受该旋钮影响。
resetReminders();
const pathOff = newSessionPath("off");
configureReminders({ sessionPath: pathOff, budgetReminders: false });
const lOff = live(950); // 4%：预算若开会触发
await turnEnd(1, [], lOff, win);
check("budget_disabled_no_queue", reminderStatus().pending === 0 && reminderStatus().budgetTriggeredLines.length === 0);
await turnEnd(2, [{ name: "Bash", args: { command: "tail /var/log/app" } }], lOff, win);
await turnEnd(3, [{ name: "Bash", args: { command: "tail /var/log/app" } }], lOff, win);
await turnEnd(4, [{ name: "Bash", args: { command: "tail /var/log/app" } }], lOff, win);
check("doom_not_gated_by_budget_knob", reminderStatus().pending === 1);

// ---- ④ 每轮注入上限（3 条）：超限丢弃不重发、每 turn 计数复位 ----

resetReminders();
const pathCap = newSessionPath("cap");
configureReminders({ sessionPath: pathCap, budgetReminders: true });
const doomCall = { name: "Bash", args: { command: "tail /var/log/app" } };
await turnEnd(1, [doomCall], live(400), win); // streak 1；41% 无预算线
check("cap_turn1_no_queue", reminderStatus().pending === 0);
await turnEnd(2, [doomCall], live(520), win); // streak 2 + 破 50%
check("cap_turn2_budget_only", reminderStatus().pending === 1);
await turnEnd(3, [doomCall], live(520), win); // streak 3 → doom 入队
check("cap_turn3_doom_joins", reminderStatus().pending === 2);
await turnEnd(4, [doomCall], live(750), win); // streak 4 不再警告 + 破 25%
check("cap_turn4_pending3", reminderStatus().pending === 3);
await turnEnd(5, [doomCall], live(950), win); // 破 10% → 待发 4（超限）
check("cap_turn5_pending4", reminderStatus().pending === 4);

const capBase = live(950);
const dCap = await preStep(capBase, 6);
check("cap_injects_max_3", dCap.messages.length === capBase.length + MAX_WARNINGS_PER_TURN);
check("cap_queue_drained", reminderStatus().pending === 0);
check("cap_warnings_this_turn", reminderStatus().warningsThisTurn === 3);
// 注入序 = 入队序：budget50 → doom → budget25；budget10（4%）超限丢弃。
const tail3 = dCap.messages.slice(-3).map((m) => String(m.content));
check("cap_first_budget50", tail3[0].startsWith('<harness type="budget">') && tail3[0].includes("(47% of window)"));
check("cap_second_doom", tail3[1].startsWith('<harness type="doom">'));
check("cap_third_budget25", tail3[2].startsWith('<harness type="budget">') && tail3[2].includes("(24% of window)"));
check("cap_overflow_dropped", dCap.messages.every((m) => !String(m.content).includes("(4% of window)")));

// 每 turn 计数复位：下一 preStep 重新从 0 计。
await preStep(capBase, 7);
check("cap_counter_resets_per_turn", reminderStatus().warningsThisTurn === 0);

// ---- 汇总 ----

const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "reminders", ok, checks, failures }));
if (!ok) throw new Error("reminders_selftest failed: " + JSON.stringify(failures));
exit(0);

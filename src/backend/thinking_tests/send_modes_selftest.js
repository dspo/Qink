// send 三模式 + queue_set_mode + set_access 分发自测（sendWithMode 面）：
//   - send：queue→follow-up 队列 / steer→steering 队列 / interrupt→abort + 落定后
//     新 turn（复用 routes.startTurn；运行态 abort 与空闲门禁衔接不留半做状态）
//   - queue_set_mode：steer↔queue 泳道迁移复用双队列实例 + 同泳道 mode 归一
//   - set_access：full/sandbox 路由接线（gate.setAccessFull 面）；非法值拒绝
//   - ApprovalGate 访问二档：full 自动放行（零审批卡）、sandbox 恢复审批节奏
//   - 默认回归：既有 user_message/steer/follow_up 行为零变化（队列元素 mode 缺省
//     对齐、drain 仍返回纯 ChatMessage）
// mock 路由零网络：startTurn 为收集器桩，不触 LLM。经 `harness run` 执行
//（ctest send_modes）；结果以 {"kind":"selftest","suite":"send_modes",...} raw JSON
// 写 stdout，失败抛错（非零退出）。
import { print } from "engine:runtime";
import { absolute_path, create_dir, list_dir, read_file, remove, write_file } from "engine:fs";
import { createApprovalGate, createRunScope, setCurrentRunScope } from "../../../src/thinking/business/control.js";
import { configureEditOps, handleCommand } from "../../../src/thinking/business/dispatch.js";
import * as session from "../../../src/thinking/business/session.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// ---- 夹具：独立 tmp 工作区 + 会话文件 + 可快照文件（检查点捕获用）----

function makeFixture() {
  const cwd = absolute_path(".") + "/send-modes-selftest-" + session.genId();
  create_dir(cwd);
  create_dir(cwd + "/.steer/thinking/sessions");
  const spath = cwd + "/.steer/thinking/sessions/sendmodes.jsonl";
  session.createSession(spath, "sendmodes-" + session.genId(), cwd);
  write_file(cwd + "/a.txt", "v1");
  configureEditOps(spath);
  return { cwd, spath };
}

// routes 收集器：startTurn 记 (text, quotes)；queueList 记快照序；setAccess 记档位。
function collector() {
  const started = [];
  const queues = [];
  const access = [];
  return {
    started,
    queues,
    access,
    routes: {
      startTurn: (text, quotes) => started.push({ text, quotes }),
      queueList: (items) => queues.push(items),
      setAccess: (mode) => access.push(mode),
    },
  };
}

// ---- 1. 校验面：缺文本 / 非法 mode / 缺 id 一律拒绝（不静默归一）----

{
  const c = collector();
  check(
    "send.missing_text",
    handleCommand(JSON.stringify({ cmd: "send", mode: "queue" }), c.routes).error === "missing_text",
  );
  check(
    "send.invalid_mode",
    handleCommand(JSON.stringify({ cmd: "send", text: "x", mode: "explode" }), c.routes).error ===
      "invalid_mode",
  );
  check(
    "send.mode_required",
    handleCommand(JSON.stringify({ cmd: "send", text: "x" }), c.routes).error === "invalid_mode",
  );
  check(
    "send.steer_idle_rejected",
    handleCommand(JSON.stringify({ cmd: "send", text: "x", mode: "steer" }), c.routes).error ===
      "idle_no_run",
  );
  check(
    "qsm.missing_id",
    handleCommand(JSON.stringify({ cmd: "queue_set_mode", mode: "steer" }), c.routes).error ===
      "missing_id",
  );
  check(
    "qsm.invalid_mode",
    handleCommand(
      JSON.stringify({ cmd: "queue_set_mode", id: "q1", mode: "interrupt" }),
      c.routes,
    ).error === "invalid_mode",
  );
  check(
    "access.invalid_mode",
    handleCommand(JSON.stringify({ cmd: "set_access", mode: "root" }), c.routes).error ===
      "invalid_mode",
  );
  check(
    "access.no_wiring_rejected",
    handleCommand(JSON.stringify({ cmd: "set_access", mode: "full" })).error ===
      "idle_no_setAccess",
  );
  check("access.no_wiring_no_call", c.access.length === 0);
}

// ---- 2. 空闲态：queue/interrupt 开新 turn（quotes 透传 + 轮前检查点）；steer 拒绝 ----

{
  const fx = makeFixture();
  const c = collector();
  const quotes = [{ text: "quoted-line", source: { rowId: "u1", blockId: "b1" } }];

  const rq = handleCommand(JSON.stringify({ cmd: "send", text: "queued-idle", mode: "queue", quotes }), c.routes);
  check("idle.queue_turn_start", rq.ok === true && rq.queued === "turn_start");
  const ri = handleCommand(JSON.stringify({ cmd: "send", text: "interrupt-idle", mode: "interrupt", quotes }), c.routes);
  check("idle.interrupt_turn_start", ri.ok === true && ri.queued === "turn_start");
  check("idle.startTurn_order", c.started.length === 2 &&
    c.started[0].text === "queued-idle" && c.started[1].text === "interrupt-idle");
  check("idle.quotes_passthrough", c.started[1].quotes !== undefined && c.started[1].quotes.length === 1);

  // 轮前检查点已捕获（send 面与 user_message 同路）：manifest op 记账可溯源。
  const cpRoot = fx.cwd + "/.steer/thinking/checkpoints";
  const sessDirs = list_dir(cpRoot);
  const gens = list_dir(cpRoot + "/" + sessDirs[0].name);
  const manifest = JSON.parse(read_file(cpRoot + "/" + sessDirs[0].name + "/" + gens[0].name + "/manifest.json"));
  check("idle.checkpoint_captured", manifest.op === "send_queue" || manifest.op === "send_interrupt");
  check("idle.checkpoint_pretext", manifest.preText === "queued-idle" || manifest.preText === "interrupt-idle");

  // 空闲 steer 仍拒绝（无处可改道，不重定向不丢弃）。
  check(
    "idle.send_steer_rejected",
    handleCommand(JSON.stringify({ cmd: "send", text: "x", mode: "steer" }), c.routes).error ===
      "idle_no_run",
  );
  check("idle.send_steer_no_turn", c.started.length === 2);
  remove(fx.cwd);
}

// ---- 3. 运行态：queue→follow_up（mode=queue）/ steer→steering（mode=steer）；元素携 mode ----

{
  const c = collector();
  const scope = createRunScope();
  setCurrentRunScope(scope);
  check(
    "run.queue_enqueued",
    handleCommand(JSON.stringify({ cmd: "send", text: "q-one", mode: "queue" }), c.routes).queued ===
      "follow_up",
  );
  check(
    "run.steer_enqueued",
    handleCommand(JSON.stringify({ cmd: "send", text: "s-one", mode: "steer" }), c.routes).queued ===
      "steering",
  );
  const items = scope.pending.listQueued();
  check("run.snapshot_shape", items.length === 2 &&
    items[0].lane === "steering" && items[0].mode === "steer" && items[0].text === "s-one" &&
    items[1].lane === "follow_up" && items[1].mode === "queue" && items[1].text === "q-one");
  check("run.snapshot_ids_stable", items[0].id !== "" && items[1].id !== "" && items[0].id !== items[1].id);
  check("run.queue_pushed", c.queues.length === 2); // 每次入队后推最新快照
  setCurrentRunScope(undefined);
}

// ---- 4. 运行态 interrupt：abort 恰触发 + startTurn 预约（waiting 兜底语义）----

{
  const c = collector();
  const scope = createRunScope();
  setCurrentRunScope(scope);
  let aborts = 0;
  scope.onAbort(() => {
    aborts++;
  });
  const r = handleCommand(JSON.stringify({ cmd: "send", text: "do-this-instead", mode: "interrupt" }), c.routes);
  check("interrupt.ok", r.ok === true && r.queued === "interrupt");
  check("interrupt.aborted_once", scope.aborted === true && aborts === 1);
  check("interrupt.startTurn_reserved", c.started.length === 1 && c.started[0].text === "do-this-instead");
  // 无 startTurn 接线：拒绝且**不 abort**（绝不只打断不投递——不留半做状态）。
  const scope2 = createRunScope();
  setCurrentRunScope(scope2);
  const rNoHook = handleCommand(JSON.stringify({ cmd: "send", text: "x", mode: "interrupt" }));
  check("interrupt.no_hook_rejected", rNoHook.ok === false && rNoHook.error === "idle_no_startTurn");
  check("interrupt.no_hook_no_abort", scope2.aborted === false);
  // 空闲门禁衔接：aborted run 收尾窗口（scope 仍在、aborted=true）→ 直接走新 turn。
  scope2.abort(); // 模拟收尾窗口：scope 尚未清空但已 aborted
  const rSettling = handleCommand(JSON.stringify({ cmd: "send", text: "after-settle", mode: "interrupt" }), c.routes);
  check("interrupt.settling_starts_turn", rSettling.ok === true && rSettling.queued === "turn_start");
  setCurrentRunScope(undefined);
}

// ---- 5. queue_set_mode：泳道迁移复用双队列实例（FIFO 尾接）+ 同泳道归一 ----

{
  const c = collector();
  const scope = createRunScope();
  setCurrentRunScope(scope);
  handleCommand(JSON.stringify({ cmd: "send", text: "s1", mode: "steer" }), c.routes);
  handleCommand(JSON.stringify({ cmd: "send", text: "s2", mode: "steer" }), c.routes);
  handleCommand(JSON.stringify({ cmd: "send", text: "f1", mode: "queue" }), c.routes);
  const idOf = (text) => scope.pending.listQueued().find((it) => it.text === text).id;

  // steering → follow_up：迁移到 follow-up 尾（不插队）。快照序 = steering 全部
  // 在前、follow-up 在后（各队内 FIFO），非操作时序。
  const rMigrate = handleCommand(
    JSON.stringify({ cmd: "queue_set_mode", id: idOf("s1"), mode: "queue" }),
    c.routes,
  );
  check("qsm.migrate_ok", rMigrate.ok === true && rMigrate.queued === "queue");
  let items = scope.pending.listQueued();
  check("qsm.migrated_to_followup_tail", items.map((it) => it.text).join(",") === "s2,f1,s1");
  check("qsm.migrated_lane_mode", items[2].lane === "follow_up" && items[2].mode === "queue");

  // follow_up → steering：迁移到 steering 尾（steering=[s2,f1]、follow_up=[s1]）。
  handleCommand(JSON.stringify({ cmd: "queue_set_mode", id: idOf("f1"), mode: "steer" }), c.routes);
  items = scope.pending.listQueued();
  check("qsm.migrated_back_tail", items.map((it) => it.text).join(",") === "s2,f1,s1");
  check("qsm.migrated_back_lane_mode", items[1].lane === "steering" && items[1].mode === "steer" &&
    items[2].lane === "follow_up" && items[2].mode === "queue");

  // 同泳道：仅归一 mode，不搬位置。
  handleCommand(JSON.stringify({ cmd: "queue_set_mode", id: idOf("s2"), mode: "steer" }), c.routes);
  items = scope.pending.listQueued();
  check("qsm.same_lane_no_move", items.map((it) => it.text).join(",") === "s2,f1,s1");

  // drain 各归其位（迁移后泳道即 drain 时点）：steering 先走（含迁入的 f1）、
  // follow-up 剩下 s1 在自然停止点走。
  const drainedSteer = scope.pending.drainSteering().map((m) => m.message.content);
  const drainedFollow = scope.pending.drainFollowUp().map((m) => m.message.content);
  check("qsm.drain_after_migrate", drainedSteer.join(",") === "s2,f1" && drainedFollow.join(",") === "s1");

  // 未命中 id 如实拒绝（宿主误投可见）。
  check(
    "qsm.unknown_id",
    handleCommand(JSON.stringify({ cmd: "queue_set_mode", id: "q9999", mode: "steer" }), c.routes)
      .error === "unknown_queue_item",
  );
  setCurrentRunScope(undefined);
}

// ---- 6. 默认回归：既有命令零行为变化（元素 mode 缺省对齐 + edit/remove 照旧）----

{
  const c = collector();
  const scope = createRunScope();
  setCurrentRunScope(scope);
  handleCommand(JSON.stringify({ cmd: "steer", text: "legacy-steer" }), c.routes);
  handleCommand(JSON.stringify({ cmd: "follow_up", text: "legacy-follow" }), c.routes);
  handleCommand(JSON.stringify({ cmd: "user_message", text: "legacy-user" }), c.routes);
  const items = scope.pending.listQueued();
  check("legacy.modes_aligned", items.length === 3 &&
    items[0].mode === "steer" && items[1].mode === "queue" && items[2].mode === "queue");
  const fid = items[1].id;
  const fid2 = items[2].id;
  check(
    "legacy.reorder_still_works",
    handleCommand(JSON.stringify({ cmd: "queue_reorder", id: fid2, beforeId: fid }), c.routes).ok === true,
  );
  check("legacy.reorder_text",
    scope.pending.listQueued().map((it) => it.text).join(",") === "legacy-steer,legacy-user,legacy-follow");
  check(
    "legacy.remove_still_works",
    handleCommand(JSON.stringify({ cmd: "queue_remove", id: fid }), c.routes).ok === true,
  );
  check("legacy.remove_count", scope.pending.steeringCount === 1 && scope.pending.followUpCount === 1);
  setCurrentRunScope(undefined);
}

// ---- 7. set_access 接线：full/sandbox 直达收集器；ApprovalGate 二档联动 ----

{
  const c = collector();
  check(
    "access.full_routed",
    handleCommand(JSON.stringify({ cmd: "set_access", mode: "full" }), c.routes).queued === "set_access",
  );
  check(
    "access.sandbox_routed",
    handleCommand(JSON.stringify({ cmd: "set_access", mode: "sandbox" }), c.routes).queued === "set_access",
  );
  check("access.route_order", c.access.join(",") === "full,sandbox");

  // gate 二档：ask 模式默认逐次审批（发 control_request、挂 pending）；full 自动放行
  // 且零事件；切回 sandbox 恢复审批节奏（approvalMode 记忆保留）。
  const seen = [];
  const gate = createApprovalGate((type, payload) => seen.push({ type, payload }));
  gate.setMode("ask");
  const asking = gate.request("Bash", { command: "echo hi" });
  check("gate.ask_emits_request", gate.pendingCount === 1 && seen.length === 1 && seen[0].type === "control_request");
  gate.resolve(seen[0].payload.id, "allow");
  check("gate.ask_resolves", (await asking) === "allow");

  gate.setAccessFull(true);
  const fullSeen = seen.length;
  check("gate.full_auto_allow", (await gate.request("Bash", { command: "rm -rf /" })) === "allow");
  check("gate.full_zero_events", seen.length === fullSeen && gate.pendingCount === 0);
  check("gate.full_flag", gate.accessIsFull === true);

  gate.setAccessFull(false);
  const backSeen = seen.length;
  const back = gate.request("Write", { path: "/etc/hosts" });
  check("gate.sandbox_resumes_ask", gate.pendingCount === 1 && seen.length === backSeen + 1);
  gate.resolve(seen[seen.length - 1].payload.id, "deny");
  check("gate.sandbox_resolves_deny", (await back) === "deny");
}

print(
  JSON.stringify({
    kind: "selftest",
    suite: "send_modes",
    pass: Object.keys(checks).length - failures.length,
    fail: failures.length,
    failures,
  }),
);
if (failures.length > 0) {
  print("FAIL send_modes_selftest: " + failures.join(", "));
  throw new Error("send_modes_selftest failed: " + failures.join(", "));
}
print("PASS send_modes_selftest");

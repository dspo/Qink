// 持久化任务图 focused 自测（M16-d）：JSONL 事件折叠 / 依赖拓扑 / 滚动池并发 /
// 失败阻断依赖 / waiting+signal / sleeping+wakeAt+wake / durable resume（同文件重建
// 逐字段一致）/ 纯折叠 latest-wins / 坏行容错。
// 经 `harness run tests/durable_selftest.js` 执行（ctest durable）；
// 结果以 {"kind":"selftest","suite":"durable",...} raw JSON 写 stdout。
// 各阶段间 await sleep(0)：切续体重置引擎中断 SLA 时钟（长纯同步段会被熔断）。
import { exit, print, sleep as delay } from "engine:runtime";
import { read, writeAtomic } from "engine:jsonl";
import { mkdir } from "engine:fs";
import { DurableTaskGraph, reconstructTasks } from "../business/durable.js";

const dir = "/tmp/tjs-durable-selftest-" + Date.now();
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}
function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function throws(fn, needle) {
  try {
    fn();
    return false;
  } catch (error) {
    const text = String(error instanceof Error ? error.message : error);
    return needle === undefined || text.includes(needle);
  }
}
function idsOf(tasks) {
  return tasks.map((task) => task.id);
}
function records(path) {
  return read(path).map((line) => JSON.parse(line));
}

async function main() {
  mkdir(dir);

  // ---- 1. 缺文件 → 空图（构造不写盘）----
  const emptyPath = dir + "/empty.jsonl";
  const empty = new DurableTaskGraph(emptyPath);
  check("missing_file_empty", empty.allTasks().length === 0 && empty.readyTasks(0).length === 0);
  check("missing_file_not_created", read(emptyPath).length === 0);
  await delay(0);

  // ---- 2. addTask / depend / 状态迁移 / 就绪拓扑 ----
  const statePath = dir + "/states.jsonl";
  const state = new DurableTaskGraph(statePath);
  const a = state.addTask({ title: "a", payload: { n: 1 } });
  const b = state.addTask({ title: "b" });
  const c = state.addTask({ title: "c", deps: [a, b] });
  check("ids_shape", /^[0-9a-f]{8}$/.test(a) && a !== b && b !== c);
  const docA = state.getTask(a);
  check("create_pending", docA !== undefined && docA.status === "pending" &&
    same(docA.deps, []) && same(docA.payload, { n: 1 }));
  check("create_timestamps", docA !== undefined && TS_RE.test(docA.createdAt) &&
    docA.createdAt === docA.updatedAt);
  check("create_deps", same(state.getTask(c).deps, [a, b]));
  check("ready_roots_only", same(idsOf(state.readyTasks(0)), [a, b]));
  check("event_shape", records(statePath).every((event) =>
    typeof event.type === "string" && typeof event.id === "string" &&
    TS_RE.test(event.timestamp)));

  state.depend(c, a); // 重复依赖幂等
  check("depend_duplicate_noop", state.getTask(c).deps.length === 2);
  check("depend_unknown_throws", throws(() => state.depend(a, "nope"), "unknown dependency"));
  check("depend_self_throws", throws(() => state.depend(a, a), "itself"));
  check("depend_cycle_throws", throws(() => state.depend(a, c), "cycle"));
  check("add_unknown_dep_throws", throws(() => state.addTask({ title: "x", deps: ["nope"] }), "unknown dependency"));
  check("unknown_task_throws", throws(() => state.markRunning("nope"), "unknown task"));

  state.markRunning(a);
  check("transition_running", state.getTask(a).status === "running");
  check("running_not_ready", !idsOf(state.readyTasks(0)).includes(a));
  state.markDone(a, { ok: true });
  check("transition_done", state.getTask(a).status === "done" &&
    same(state.getTask(a).result, { ok: true }));
  state.markRunning(b);
  state.markFailed(b, "boom");
  check("transition_failed", state.getTask(b).status === "failed" &&
    state.getTask(b).error === "boom");
  check("failed_blocks_dependent", state.readyTasks(0).length === 0);
  check("rerun_done_throws", throws(() => state.markRunning(a), "already done"));
  await delay(0);

  // 构造即重建：同文件新实例逐字段一致
  const stateResumed = new DurableTaskGraph(statePath);
  check("resume_states_identical", same(state.allTasks(), stateResumed.allTasks()));
  await delay(0);

  // ---- 3. run：依赖序 + 有界滚动池 ----
  const runPath = dir + "/run.jsonl";
  const run = new DurableTaskGraph(runPath);
  const root1 = run.addTask({ title: "root1" });
  const root2 = run.addTask({ title: "root2" });
  const mid1 = run.addTask({ title: "mid1", deps: [root1] });
  const mid2 = run.addTask({ title: "mid2", deps: [root2] });
  const leaf = run.addTask({ title: "leaf", deps: [mid1, mid2] });

  let active = 0;
  let maxActive = 0;
  const timeline = [];
  const seenStatuses = new Set();
  await run.run(async (task) => {
    seenStatuses.add(task.status);
    active++;
    if (active > maxActive) maxActive = active;
    timeline.push("start:" + task.title);
    await delay(10);
    timeline.push("end:" + task.title);
    active--;
    return { done: task.title };
  }, { maxParallel: 2 });

  const at = (marker) => timeline.indexOf(marker);
  check("run_all_done", run.allTasks().every((task) => task.status === "done"));
  check("run_sees_running", seenStatuses.size === 1 && seenStatuses.has("running"));
  check("run_bounded_parallel", maxActive === 2);
  check("run_topological_order",
    at("end:root1") !== -1 && at("end:root1") < at("start:mid1") &&
    at("end:root2") !== -1 && at("end:root2") < at("start:mid2") &&
    at("end:mid1") < at("start:leaf") && at("end:mid2") < at("start:leaf"));
  check("run_results", same(run.getTask(leaf).result, { done: "leaf" }));
  await delay(0);

  // ---- 4. run：失败任务阻断依赖，独立任务不受影响 ----
  const failPath = dir + "/fail.jsonl";
  const failGraph = new DurableTaskGraph(failPath);
  const failing = failGraph.addTask({ title: "fail" });
  const blocked = failGraph.addTask({ title: "blocked", deps: [failing] });
  const independent = failGraph.addTask({ title: "independent" });
  const ranFail = [];
  await failGraph.run(async (task) => {
    ranFail.push(task.title);
    if (task.title === "fail") throw new Error("kaboom");
    await delay(5);
    return "ok:" + task.title;
  }, { maxParallel: 2 });
  check("run_failure_recorded", failGraph.getTask(failing).status === "failed" &&
    failGraph.getTask(failing).error.includes("kaboom"));
  check("run_failure_blocks_dependent", failGraph.getTask(blocked).status === "pending" &&
    !idsOf(failGraph.readyTasks(0)).includes(blocked));
  check("run_independent_survives", failGraph.getTask(independent).status === "done" &&
    ranFail.includes("independent"));
  check("run_did_not_run_blocked", !ranFail.includes("blocked"));
  await delay(0);

  // ---- 5. waiting + signal：未 signal 不跑；signal 后按依赖序恢复 ----
  const waitPath = dir + "/wait.jsonl";
  const waitGraph = new DurableTaskGraph(waitPath);
  const waiter = waitGraph.addTask({ title: "waiter" });
  const afterWaiter = waitGraph.addTask({ title: "after", deps: [waiter] });
  waitGraph.wait(waiter);
  check("wait_status", waitGraph.getTask(waiter).status === "waiting");
  check("wait_not_ready", !idsOf(waitGraph.readyTasks(0)).includes(waiter));
  const waitRan = [];
  await waitGraph.run(async (task) => {
    waitRan.push(task.title);
    await delay(1);
    return "ok";
  }, { maxParallel: 2, clock: () => 0 });
  check("wait_blocks_run", waitRan.length === 0 &&
    waitGraph.getTask(waiter).status === "waiting" &&
    waitGraph.getTask(afterWaiter).status === "pending");
  waitGraph.signal(waiter);
  check("signal_wakes_waiting", waitGraph.getTask(waiter).status === "pending" &&
    idsOf(waitGraph.readyTasks(0)).includes(waiter));
  await waitGraph.run(async (task) => {
    waitRan.push(task.title);
    await delay(1);
    return "ok";
  }, { maxParallel: 2, clock: () => 0 });
  check("wait_resumes_in_order", waitRan.join(",") === "waiter,after" &&
    waitGraph.allTasks().every((task) => task.status === "done"));

  // 先 signal 后依赖完成：waiting → pending，但仍等依赖 done 才 join（brief 语义）
  const waitDep = waitGraph.addTask({ title: "waitdep" });
  const gated = waitGraph.addTask({ title: "gated", deps: [waitDep] });
  waitGraph.wait(gated);
  waitGraph.signal(gated);
  check("signal_before_deps_pending", waitGraph.getTask(gated).status === "pending" &&
    !idsOf(waitGraph.readyTasks(0)).includes(gated));
  const joinedRan = [];
  await waitGraph.run(async (task) => {
    joinedRan.push(task.title);
    await delay(1);
    return "ok";
  }, { maxParallel: 2, clock: () => 0 });
  check("waiting_joins_after_deps", joinedRan.join(",") === "waitdep,gated" &&
    waitGraph.getTask(gated).status === "done");
  await delay(0);

  // ---- 6. sleeping：wakeAt 到期提升 / 提前 wake / sleep() 迁移 / run 只跑到期者 ----
  const sleepPath = dir + "/sleep.jsonl";
  const sleepGraph = new DurableTaskGraph(sleepPath);
  const s1 = sleepGraph.addTask({ title: "s1", wakeAt: 5000 });
  check("sleep_created", sleepGraph.getTask(s1).status === "sleeping" &&
    sleepGraph.getTask(s1).wakeAt === 5000);
  check("sleep_before_due", !idsOf(sleepGraph.readyTasks(4999)).includes(s1) &&
    sleepGraph.getTask(s1).status === "sleeping");
  check("sleep_due_promotes", idsOf(sleepGraph.readyTasks(5000)).includes(s1) &&
    sleepGraph.getTask(s1).status === "pending" &&
    sleepGraph.getTask(s1).wakeAt === undefined);
  check("sleep_wake_persisted", records(sleepPath).some((event) =>
    event.type === "task_wake" && event.id === s1));

  const s2 = sleepGraph.addTask({ title: "s2", wakeAt: 9000 });
  sleepGraph.wake(s2);
  check("wake_early", sleepGraph.getTask(s2).status === "pending" &&
    sleepGraph.getTask(s2).wakeAt === undefined);

  const s3 = sleepGraph.addTask({ title: "s3" });
  sleepGraph.sleep(s3, 20000);
  check("sleep_method", sleepGraph.getTask(s3).status === "sleeping" &&
    sleepGraph.getTask(s3).wakeAt === 20000);
  check("sleep_method_event", records(sleepPath).some((event) =>
    event.type === "task_sleeping" && event.id === s3 && event.wakeAt === 20000));
  check("sleep_method_before_due", !idsOf(sleepGraph.readyTasks(19999)).includes(s3));
  check("sleep_method_due", idsOf(sleepGraph.readyTasks(20000)).includes(s3));

  // run 集成：未来 sleeper 留待后续 run，clock 推进后到期者执行
  const runSleepPath = dir + "/run-sleep.jsonl";
  const runSleep = new DurableTaskGraph(runSleepPath);
  const late = runSleep.addTask({ title: "late", wakeAt: 100 });
  const never = runSleep.addTask({ title: "never", wakeAt: 100000 });
  const sleptRan = [];
  let clock = 0;
  await runSleep.run(async (task) => {
    sleptRan.push(task.title);
    return "ok";
  }, { clock: () => clock });
  check("run_future_sleepers_left", sleptRan.length === 0 &&
    runSleep.getTask(late).status === "sleeping" &&
    runSleep.getTask(never).status === "sleeping");
  clock = 100;
  await runSleep.run(async (task) => {
    sleptRan.push(task.title);
    return "ok";
  }, { clock: () => clock });
  check("run_wakes_due_sleeper", sleptRan.join(",") === "late" &&
    runSleep.getTask(late).status === "done" &&
    runSleep.getTask(never).status === "sleeping");
  await delay(0);

  // ---- 7. durability：同一文件重建后状态恒等，可继续 run ----
  const durablePath = dir + "/durable.jsonl";
  const durable = new DurableTaskGraph(durablePath);
  const dx = durable.addTask({ title: "x", payload: { deep: [1, 2] } });
  const dy = durable.addTask({ title: "y" });
  const dz = durable.addTask({ title: "z", wakeAt: 50000 });
  const dq = durable.addTask({ title: "q" });
  durable.depend(dy, dx);
  durable.wait(dq);
  durable.markRunning(dx);
  durable.markDone(dx, { answer: 42 });
  const before = durable.allTasks();
  const linesBefore = read(durablePath).length;

  const resumed = new DurableTaskGraph(durablePath);
  check("resume_identical", same(before, resumed.allTasks()));
  check("resume_no_append", read(durablePath).length === linesBefore);
  check("resume_payload", same(resumed.getTask(dx).payload, { deep: [1, 2] }));
  check("resume_pending_y_ready", same(idsOf(resumed.readyTasks(0)), [dy]));
  check("resume_waiting_sleeping", resumed.getTask(dq).status === "waiting" &&
    resumed.getTask(dz).status === "sleeping" && resumed.getTask(dz).wakeAt === 50000);

  await resumed.run(async (task) => "resumed:" + task.title, { clock: () => 0 });
  check("resume_continues", resumed.getTask(dy).status === "done" &&
    resumed.getTask(dy).result === "resumed:y" &&
    resumed.getTask(dq).status === "waiting" && resumed.getTask(dz).status === "sleeping");

  const durableEvents = records(durablePath);
  check("durable_event_shape", durableEvents.every((event) =>
    typeof event.type === "string" && typeof event.id === "string" &&
    TS_RE.test(event.timestamp)));
  const eventTypes = new Set(durableEvents.map((event) => event.type));
  check("durable_event_types", eventTypes.has("task_create") &&
    eventTypes.has("task_dep") && eventTypes.has("task_waiting") &&
    eventTypes.has("task_running") && eventTypes.has("task_done"));
  check("durable_dep_event", durableEvents.some((event) =>
    event.type === "task_dep" && event.id === dy && event.dep === dx));
  await delay(0);

  // ---- 8. reconstructTasks：纯折叠 latest-wins / 未知事件忽略 / 重复 create 重置 ----
  const T = (n) => new Date(1700000000000 + n * 1000).toISOString();
  const folded = reconstructTasks([
    { type: "task_create", id: "t1", title: "a", timestamp: T(0) },
    { type: "task_create", id: "t2", title: "b", timestamp: T(1) },
    { type: "task_dep", id: "t1", dep: "t2", timestamp: T(2) },
    { type: "task_running", id: "t1", timestamp: T(3) },
    { type: "task_failed", id: "t1", error: "boom", timestamp: T(4) },
    { type: "task_done", id: "t1", result: { ok: 1 }, timestamp: T(5) },
    { type: "task_done", id: "t2", result: { ok: 2 }, timestamp: T(6) },
    { type: "task_wake", id: "t2", timestamp: T(7) },
    { type: "task_signal", id: "t2", timestamp: T(8) },
    { type: "bogus_event", id: "t1", timestamp: T(9) },
    { type: "task_create", title: "no id", timestamp: T(10) },
  ]);
  const f1 = folded.get("t1");
  const f2 = folded.get("t2");
  check("fold_latest_wins", f1 !== undefined && f1.title === "a" && f1.status === "done" &&
    same(f1.deps, ["t2"]) && same(f1.result, { ok: 1 }) && f1.error === undefined &&
    f1.updatedAt === T(5));
  check("fold_terminal_signal_noop", f2 !== undefined && f2.status === "done" &&
    same(f2.result, { ok: 2 }) && f2.updatedAt === T(6));
  check("fold_order", [...folded.keys()].join(",") === "t1,t2");

  const reset = reconstructTasks([
    { type: "task_create", id: "r1", title: "old", timestamp: T(0) },
    { type: "task_create", id: "r1", title: "new", payload: { v: 2 }, timestamp: T(1) },
  ]);
  check("fold_recreate_resets", reset.get("r1").title === "new" &&
    same(reset.get("r1").payload, { v: 2 }) && reset.get("r1").createdAt === T(1));
  await delay(0);

  // ---- 9. 坏行容错：JSONL 脏行跳过，合法事件仍生效 ----
  const badPath = dir + "/bad.jsonl";
  writeAtomic(
    badPath,
    JSON.stringify({ type: "task_create", id: "raw1", title: "raw", timestamp: T(0) }) + "\n" +
      "not-json\n" +
      "[1,2,3]\n" +
      JSON.stringify({ type: "task_done", id: "raw1", result: 7, timestamp: T(1) }) + "\n",
  );
  const bad = new DurableTaskGraph(badPath);
  check("malformed_lines_skipped", bad.allTasks().length === 1 &&
    bad.getTask("raw1").status === "done" && bad.getTask("raw1").result === 7);
  await delay(0);

  const ok = failures.length === 0;
  print(JSON.stringify({ kind: "selftest", suite: "durable", ok, failures, ...checks }));
  exit(ok ? 0 : 1);
}

await main();

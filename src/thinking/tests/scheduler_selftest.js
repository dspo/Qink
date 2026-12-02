// 批次调度器 focused 自测（M3-b2）：runBatch DAG 调度 + per-file mutation lock。
// 并发：两个 read-only 工具在 disjoint 路径上真并发（重叠在飞计数 maxInFlight=2 证明，
// 与 hook_selftest parallel 同款、不用时钟）；乱序完成（不同时长并发）仍按调用序收敛结果。
// 串行：同路径 Write 批内不重叠（DAG 边 + 锁双保险）且按发射序；跨批两个并发 runBatch 的
// 同路径写也互斥（per-file mutation lock，FileMutationQueue）；Sequential（Bash 形）工具
// 对批内一切调用成屏障（前段完成才开跑、跑完才放后段）。退化：空批 / 单调用（= 一次
// dispatch）。收敛：未知工具 / execute 抛异常按 isError 收敛且 hooks（tools/result）仍逐
// 调用生效。内置工具 hints 形状（Read 只读 / Write 提取路径 / Bash sequential）断言。
// 经 `harness run tests/scheduler_selftest.js` 执行（e2e_test.py 断言）；
// 结果以 {"kind":"schedulerselftest",...} raw JSON 写 stdout。
// 各阶段间 await sleep(0)：切续体重置引擎中断 SLA 时钟（长纯同步段会被熔断）。
import { print, sleep } from "engine:runtime";
import { defineTool, getTool, dispatch } from "../business/tools.js";
import { runBatch } from "../business/scheduler.js";
import { hooks } from "../business/hooks.js";
import "../business/tools/fs.js";  // 内置 FS 工具（side-effect 注册，hints 断言用）
import "../business/tools/bash.js";

// ---- 探针工具（defineTool 注册，受控延时 + 副作用旗标）----
// 共享观测：in-flight 计数（重叠并发证明）+ start/end 时间线 trace（顺序证明）。
let inFlight = 0;
let maxInFlight = 0;
let trace = [];

function reset() {
  inFlight = 0;
  maxInFlight = 0;
  trace = [];
}

// 受控延时探针主体：起跑记 start + 计数，睡 ms，终态记 end。
async function probe(args, tag) {
  const t = args.tag === undefined ? tag : args.tag;
  inFlight++;
  if (inFlight > maxInFlight) maxInFlight = inFlight;
  trace.push("start:" + t);
  await sleep(args.ms === undefined ? 10 : args.ms);
  inFlight--;
  trace.push("end:" + t);
  return { output: "done:" + t };
}

const PROBE_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string" },
    tag: { type: "string" },
    ms: { type: "integer" },
  },
  required: ["path"],
};

// read-only：disjoint 路径彼此并发（read × read 无边）。
defineTool({
  name: "sched_read",
  description: "read-only probe (scheduler selftest)",
  input_schema: PROBE_SCHEMA,
  isReadOnly: true,
  extractPaths: (args) => [args.path],
  execute: (args) => probe(args, "read"),
});

// 变异：同路径调用互斥（批内 DAG 边 + dispatch per-file 锁；跨批仅锁）。
defineTool({
  name: "sched_write",
  description: "mutating probe (scheduler selftest)",
  input_schema: PROBE_SCHEMA,
  isReadOnly: false,
  extractPaths: (args) => [args.path],
  execute: (args) => probe(args, "write"),
});

// Sequential（Bash 形）：与批内一切调用冲突（屏障）；路径不可知（无 extractPaths）。
defineTool({
  name: "sched_bash",
  description: "sequential probe (scheduler selftest)",
  input_schema: { type: "object", properties: { tag: { type: "string" }, ms: { type: "integer" } } },
  isReadOnly: false,
  executionMode: "sequential",
  execute: (args) => probe(args, "bash"),
});

// 异常工具：execute 抛 → dispatch 收敛 isError（批次内错误面）。
defineTool({
  name: "sched_boom",
  description: "throwing probe (scheduler selftest)",
  input_schema: { type: "object", properties: {} },
  execute: async () => { throw new Error("boom-marker"); },
});

async function main() {
  const r = {};

  // ---- 内置工具 hints 形状（fs.ts / bash.ts 声明面）----
  r.hintsOk =
    getTool("Read") !== null && getTool("Read").isReadOnly === true &&
    getTool("Read").extractPaths !== undefined &&
    getTool("Write") !== null && getTool("Write").isReadOnly === false &&
    getTool("Write").extractPaths({ path: "/f" }).join(",") === "/f" &&
    getTool("Edit") !== null && getTool("Edit").isReadOnly === false &&
    getTool("Ls") !== null && getTool("Ls").isReadOnly === true &&
    getTool("Grep") !== null && getTool("Grep").isReadOnly === true &&
    getTool("Glob") !== null && getTool("Glob").isReadOnly === true &&
    getTool("Bash") !== null && getTool("Bash").executionMode === "sequential" &&
    getTool("Bash").isReadOnly === false;
  await sleep(0);

  // ---- 并发：同批两个 read-only disjoint 路径 → 重叠在飞（maxInFlight=2），结果按调用序 ----
  reset();
  const conc = await runBatch([
    { id: "c1", name: "sched_read", args: { path: "/a", tag: "ra", ms: 20 } },
    { id: "c2", name: "sched_read", args: { path: "/b", tag: "rb", ms: 20 } },
  ]);
  r.concurrencyOk =
    maxInFlight === 2 &&
    conc.length === 2 &&
    conc[0].isError === false && conc[0].output === "done:ra" &&
    conc[1].isError === false && conc[1].output === "done:rb";
  await sleep(0);

  // ---- 串行（批内）：同路径两个 Write 不重叠（maxInFlight=1）且按发射序 start/end ----
  reset();
  const ser = await runBatch([
    { id: "w1", name: "sched_write", args: { path: "/shared.txt", tag: "w1", ms: 10 } },
    { id: "w2", name: "sched_write", args: { path: "/shared.txt", tag: "w2", ms: 10 } },
  ]);
  r.writeSerializeOk =
    maxInFlight === 1 &&
    trace.join("|") === "start:w1|end:w1|start:w2|end:w2" &&
    ser.length === 2 && ser.every((x) => x.isError === false);
  await sleep(0);

  // ---- 串行（跨批）：两个并发 runBatch 的同路径写也互斥（per-file mutation lock）----
  // DAG 只管批内；跨批靠 dispatch execute 段的 FileMutationQueue。两种交错都合法。
  reset();
  const [xb1, xb2] = await Promise.all([
    runBatch([{ id: "b1", name: "sched_write", args: { path: "/x.txt", tag: "b1", ms: 10 } }]),
    runBatch([{ id: "b2", name: "sched_write", args: { path: "/x.txt", tag: "b2", ms: 10 } }]),
  ]);
  const tline = trace.join("|");
  r.crossBatchLockOk =
    maxInFlight === 1 &&
    (tline === "start:b1|end:b1|start:b2|end:b2" || tline === "start:b2|end:b2|start:b1|end:b1") &&
    xb1[0].output === "done:b1" && xb2[0].output === "done:b2";
  await sleep(0);

  // ---- Sequential 屏障：[read /a, bash, read /c] —— 前段完成才开跑，跑完才放后段；
  //      bash 与一切冲突 → 全程无并发（maxInFlight=1）----
  reset();
  await runBatch([
    { id: "r1", name: "sched_read", args: { path: "/a", tag: "ra", ms: 5 } },
    { id: "s1", name: "sched_bash", args: { tag: "sh", ms: 5 } },
    { id: "r3", name: "sched_read", args: { path: "/c", tag: "rc", ms: 5 } },
  ]);
  const idx = (t) => trace.indexOf(t);
  r.barrierOk =
    idx("end:ra") !== -1 && idx("end:ra") < idx("start:sh") &&
    idx("end:sh") < idx("start:rc") && idx("end:rc") !== -1 &&
    maxInFlight === 1;
  await sleep(0);

  // ---- 同路径 read→write 定序：变异等待同路径先行的 read 完成（读在写前锚定）----
  reset();
  await runBatch([
    { id: "rd", name: "sched_read", args: { path: "/f.txt", tag: "rd", ms: 5 } },
    { id: "wr", name: "sched_write", args: { path: "/f.txt", tag: "wr", ms: 5 } },
  ]);
  r.readWriteBarrierOk = trace.join("|") === "start:rd|end:rd|start:wr|end:wr";
  await sleep(0);

  // ---- 顺序：乱序完成仍按调用序收敛（三个 disjoint read 并发、时长递减 → 完成序反_call 序，
  //      但结果数组恒 [slow, mid, fast]）----
  reset();
  const ord = await runBatch([
    { id: "o1", name: "sched_read", args: { path: "/p1", tag: "slow", ms: 50 } },
    { id: "o2", name: "sched_read", args: { path: "/p2", tag: "mid", ms: 25 } },
    { id: "o3", name: "sched_read", args: { path: "/p3", tag: "fast", ms: 1 } },
  ]);
  r.orderOk =
    maxInFlight === 3 &&
    ord.map((x) => x.output).join(",") === "done:slow,done:mid,done:fast" &&
    trace.indexOf("end:fast") < trace.indexOf("end:mid") && trace.indexOf("end:mid") < trace.indexOf("end:slow");
  await sleep(0);

  // ---- 退化：空批 → []；单调用 → 一次 dispatch（形状与串行逐位一致）----
  r.emptyOk = (await runBatch([])).length === 0;
  reset();
  const single = await runBatch([
    { id: "one", name: "sched_read", args: { path: "/q.txt", tag: "one", ms: 1 } },
  ]);
  const direct = await dispatch("sched_read", { path: "/q.txt", tag: "one", ms: 1 });
  r.singleOk =
    single.length === 1 && single[0].isError === false && single[0].output === "done:one" &&
    direct.isError === false && direct.output === single[0].output;
  await sleep(0);

  // ---- 收敛：未知工具 / 抛异常工具 按 isError 收敛且不炸批次；hooks（tools/result）仍逐调用生效 ----
  let resultEvents = 0;
  const offObs = hooks.on("tools/result", () => { resultEvents++; });
  const mixed = await runBatch([
    { id: "m1", name: "sched_boom", args: {} },
    { id: "m2", name: "no-such-tool", args: {} },
    { id: "m3", name: "sched_read", args: { path: "/z.txt", tag: "ok", ms: 1 } },
  ]);
  offObs();
  r.errorConvergeOk =
    mixed.length === 3 &&
    mixed[0].isError === true && mixed[0].output.includes("boom-marker") &&
    mixed[1].isError === true && mixed[1].output.includes("unknown tool: no-such-tool") &&
    mixed[2].isError === false && mixed[2].output === "done:ok" &&
    resultEvents === 3;
  await sleep(0);

  const ok = r.hintsOk && r.concurrencyOk && r.writeSerializeOk && r.crossBatchLockOk &&
    r.barrierOk && r.readWriteBarrierOk && r.orderOk && r.emptyOk && r.singleOk && r.errorConvergeOk;
  print(JSON.stringify({ kind: "schedulerselftest", ok, ...r }));
}

await main();

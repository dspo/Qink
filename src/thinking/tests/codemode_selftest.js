// engine:codemode 沙箱执行器 focused 自测（M4-a）：text/return/console/store/load
// 结果契约、隔离面（无 fetch/require/process/timers、eval 中和、动态 import 被拒、
// 无 engine:* 泄漏）、hang 检测（await 永不落定 → Sandbox/Hang 且快速）、中断熔断
// （while(true) 与 while(true) await null 快速死）、@options deadline（Timeout 分类）、
// execute options 参数覆盖、软截断（头尾 + omission marker）、tools stub 即刻 reject、
// 脚本错误分类（Script + partial output 保留）、store 超限 RangeError、exit()、
// options.signal 宿主取消面（等待嵌套工具期间 abort / 紧循环中 abort → Aborted 且
// 快速；启动前已取消 / 排队等槽期间取消 → Aborted；非 AbortSignal 拒绝）、缺省截止
// 不关闭 burst SLA（紧循环仍 Sandbox）。
// 经 `harness run tests/codemode_selftest.js` 执行（e2e_test.py 断言）；结果以
// {"kind":"codemodeselftest",...} raw JSON 写 stdout（print），并 emit("codemode_selftest")。
// 每次执行 = 独立后台线程 + 全新 runtime/context；各用例 await 串行落定。
import { createAbortController, emit, print, sleep } from "engine:runtime";
import { execute } from "engine:codemode";

async function main() {
  const r = {};

  // ---- 结果契约：text() / console / store/load / return ----
  const a = await execute(`
  text("hello 1 true");
  console.log("c1", {x: 2});
  console.warn("cw");
  store("k", {v: [1, 2]});
  const v = load("k");
  text("loaded " + v.v.length);
  return {sum: 1 + 2, got: v.v};
`);
  r.contractOk =
    a.text === 'hello 1 true\nloaded 2\n<console_output>\nc1 {"x":2}\ncw\n</console_output>' &&
    a.value === '{"sum":3,"got":[1,2]}' &&
    a.error === null &&
    a.output.length === 4 &&
    a.output[0].type === "text" && a.output[0].console === false &&
    a.output[2].console === true &&
    a.storeWrites.set.length === 1 && a.storeWrites.set[0][0] === "k" &&
    a.storeWrites.set[0][1] === '{"v":[1,2]}' &&
    a.storeWrites.delete.length === 0 &&
    typeof a.wallTimeMs === "number" && a.wallTimeMs >= 0;

  // ---- 隔离：裸 VM（无 fetch/require/process/timers）、eval 中和、动态 import 被拒 ----
  const b = await execute(`
  text([typeof fetch, typeof require, typeof process, typeof setTimeout, typeof setInterval, typeof engine]
    .every((t) => t === "undefined") ? "bare-ok" : "leak");
  let mod = "IMPORTED";
  try { await import("engine:runtime"); } catch { mod = "blocked"; }
  text(mod);
  let ev = "EVAL-RAN";
  try { eval("1+1"); } catch { ev = "blocked"; }
  text(ev);
  return typeof globalThis.engine === "undefined" && typeof globalThis.__config === "undefined";
`);
  r.isolationOk = b.text === "bare-ok\nblocked\nblocked" && b.value === "true" && b.error === null;

  // ---- hang 检测：等待永不落定的 promise → Sandbox 且快速（无 timers，无唤醒源）----
  const t0 = Date.now();
  const c = await execute(`
  await new Promise(function () {});
`);
  const hangDt = Date.now() - t0;
  r.hangOk =
    c.error !== null && c.error.kind === "Sandbox" &&
    c.error.message.includes("can never settle") &&
    hangDt < 3000;

  // ---- 中断熔断：同步死循环（SLA 熔断，uncatchable interrupted，快速死）----
  const t1 = Date.now();
  const d = await execute(`
  while (true) {}
`);
  r.interruptOk = d.error !== null && d.error.kind === "Sandbox" && Date.now() - t1 < 3000;

  // ---- 中断熔断：await 自续微任务死循环（drain 相位 SLA 同样熔断）----
  const t2 = Date.now();
  const d2 = await execute(`
  while (true) { await null; }
`);
  r.asyncInterruptOk = d2.error !== null && d2.error.kind === "Sandbox" && Date.now() - t2 < 3000;

  // ---- @options deadline：显式预算即契约 → Timeout 分类 ----
  const t3 = Date.now();
  const e = await execute(`// @options: {"timeout_ms": 300}
  while (true) {}
`);
  r.optTimeoutOk =
    e.error !== null && e.error.kind === "Timeout" &&
    e.error.message.includes("timed out after 300 ms") && Date.now() - t3 < 3000;

  // ---- execute options 参数覆盖 @options（显式参数 > 源指令 > 默认值）----
  const m = await execute(`// @options: {"max_output_tokens": 10}
  text("x".repeat(100));
`, { maxOutputTokens: 10000 });
  r.optsArgOk = m.text === "x".repeat(100) && m.error === null;

  // ---- 脚本错误：Script 分类 + 失败前 partial output 保留 + 栈行号 = 源码行号 ----
  const g = await execute(`
  text("before");
  throw new RangeError("boom");
`);
  r.scriptErrOk =
    g.error !== null && g.error.kind === "Script" && g.error.message === "RangeError: boom" &&
    typeof g.error.stack === "string" && g.error.stack.includes("codemode.js:3") &&
    g.text === "before" && g.value === null;

  // ---- 语法错误：Script 分类（编译期）----
  const i = await execute(`
  const = ;
`);
  r.syntaxOk = i.error !== null && i.error.kind === "Script" && i.error.message.includes("SyntaxError");

  // ---- tools stub：M4-a 调用即 reject（可捕获）；声明面恒空 ----
  const h = await execute(`
  try {
    await tools.read({ path: "x" });
    text("no-reject");
  } catch {
    text("rejected");
  }
  return JSON.stringify(ALL_TOOLS) + ":" + String(describeTool("read"));
`);
  r.toolsStubOk = h.text === "rejected" && h.value === '"[]:undefined"' && h.error === null;

  // ---- store 超限：RangeError（VM 内可捕获）----
  const j = await execute(`
  try { store("big", "x".repeat(300000)); text("stored"); } catch (e2) { text("capped " + e2.name); }
`);
  r.storeCapOk = j.text === "capped RangeError" && j.error === null;

  // ---- 软截断：budget=40 字符 → 头尾各 20 + omission marker ----
  const k = await execute(`// @options: {"max_output_tokens": 10}
  text("x".repeat(100));
`);
  r.truncOk =
    k.text.startsWith("xxxxxxxxxxxxxxxxxxxx") && k.text.endsWith("xxxxxxxxxxxxxxxxxxxx") &&
    k.text.includes("[... 60 characters omitted ...]") && k.error === null;

  // ---- exit()：成功收尾、后续输出不再发生 ----
  const l = await execute(`
  text("a");
  exit();
  text("unreachable");
`);
  r.exitOk = l.text === "a" && l.value === null && l.error === null;

  // ---- async：await 已落定 promise 链照常驱动 ----
  const f = await execute(`
  const parts = [];
  for (let i = 0; i < 5; i++) {
    const v = await Promise.resolve(i).then(function (x) { return x * 2; });
    parts.push(v);
  }
  text("async done " + parts.length);
  return parts.join("");
`);
  r.asyncOk = f.text === "async done 5" && f.value === '"02468"' && f.error === null;

  // ---- options.signal：等待嵌套工具期间 abort → Aborted 且快速（回调永不落定）----
  const ac1 = createAbortController();
  const t4 = Date.now();
  const p1 = execute("await tools.never({});", { signal: ac1.signal }, () => new Promise(() => {}));
  await sleep(50);
  ac1.abort();
  const s1 = await p1;
  r.signalAbortOk =
    s1.error !== null && s1.error.kind === "Aborted" && Date.now() - t4 < 3000;

  // ---- options.signal：紧循环中 abort → Aborted（显式长 deadline 关掉 SLA 竞态；abort
  // 优先于 deadline 分类）----
  const ac2 = createAbortController();
  const p2 = execute("while (true) {}", { signal: ac2.signal, timeoutMs: 60000 });
  await sleep(50);
  ac2.abort();
  const s2 = await p2;
  r.signalAbortLoopOk = s2.error !== null && s2.error.kind === "Aborted";

  // ---- options.signal：启动前已取消 → Aborted（不起 VM；旧实现落 Sandbox「prelude
  // failed to evaluate: interrupted」）----
  const ac3 = createAbortController();
  ac3.abort();
  const t5 = Date.now();
  const s3 = await execute("text(1);", { signal: ac3.signal });
  r.signalPreAbortedOk =
    s3.error !== null && s3.error.kind === "Aborted" && s3.text === "" &&
    Date.now() - t5 < 3000;

  // ---- options.signal：排队等执行槽期间取消 → Aborted（槽位满时不白等到授予/超时）----
  // 两个占位执行各吃一个槽（显式 1500ms deadline 的紧循环 → Timeout 收尾），第三个
  // 只能排队：排队中 abort → 一个步长（25ms）内 Aborted，远早于占位的 1500ms
  //（阈值 200ms：锁住「取消真唤醒」，谓词只在 Release/超时重查的旧实现要等 ~1470ms）。
  const hold = () => execute("while (true) {}", { timeoutMs: 1500 });
  const h1 = hold();
  const h2 = hold();
  await sleep(50);  // 让两个占位进入运行（各占一槽）
  const ac4 = createAbortController();
  const t6 = Date.now();
  const p4 = execute("text(1);", { signal: ac4.signal });
  await sleep(30);
  ac4.abort();
  const s4 = await p4;
  const queueDt = Date.now() - t6;
  const e1 = await h1;
  const e2 = await h2;
  r.signalQueueAbortOk =
    s4.error !== null && s4.error.kind === "Aborted" && queueDt < 200 &&
    e1.error !== null && e1.error.kind === "Timeout" && e2.error !== null &&
    e2.error.kind === "Timeout";

  // ---- options.signal 非 AbortSignal → TypeError（可捕获），脚本不执行 ----
  let signalTypeRejected = false;
  try {
    await execute("text(1);", { signal: {} });
  } catch {
    signalTypeRejected = true;
  }
  r.signalTypeOk = signalTypeRejected;

  const allOk =
    r.contractOk && r.isolationOk && r.hangOk && r.interruptOk && r.asyncInterruptOk &&
    r.optTimeoutOk && r.optsArgOk && r.scriptErrOk && r.syntaxOk && r.toolsStubOk &&
    r.storeCapOk && r.truncOk && r.exitOk && r.asyncOk && r.signalAbortOk &&
    r.signalAbortLoopOk && r.signalPreAbortedOk && r.signalQueueAbortOk && r.signalTypeOk;
  print(JSON.stringify({ kind: "codemodeselftest", ok: allOk, ...r }));
  emit("codemode_selftest", { ok: allOk });  // 事件观测面 marker（宿主 events）
  if (!allOk) throw new Error("codemode_selftest failed: " + JSON.stringify(r));
}

await main();

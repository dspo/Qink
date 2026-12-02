// engine:runtime AbortController + engine:process.exec 取消自测（M13-a）。
// 经 `harness run tests/abort_selftest.js` 执行（ctest abort）；结果以
// {"kind":"abortselftest",...} raw JSON 写 stdout（print），失败抛错（CLI 非 0 退出）。
// 覆盖：
//   - createAbortController：aborted 初始 false；abort() 置位且幂等；
//   - addEventListener("abort") 恰好触发一次（其他 type 忽略；异常监听器不影响后续）；
//   - throwIfAborted：未取消 no-op；已取消抛可捕获 Error（message="aborted"）；
//   - exec 未取消信号：正常 resolve（既有行为不变）；
//   - exec 中途取消：sleep 5 在 ~100ms 后 abort → reject "aborted" 且远快于 timeout；
//   - exec 预取消信号：立即 reject（命令不等待执行完）；
//   - 非法 signal（非 AbortSignal）：可捕获 TypeError。
import { createAbortController, print, setTimeout as later } from "engine:runtime";
import { exec } from "engine:process";

const r = { kind: "abortselftest" };

// ---- 基本面：aborted / abort() 幂等 / 监听器恰一次 ----
const c1 = createAbortController();
r.initiallyNotAborted = c1.signal.aborted === false;
let fired = 0;
c1.signal.addEventListener("abort", () => {
  fired += 1;
});
// 其他 type 静默忽略（不登记、不报错）
c1.signal.addEventListener("progress", () => {
  fired += 100;
});
c1.abort();
c1.abort(); // 幂等：不重复触发
r.abortedAfterAbort = c1.signal.aborted === true;
r.listenerFiredExactlyOnce = fired === 1;

// ---- 监听器内读 signal.aborted 必为 true（先置位后派发）----
let sawAbortedInListener = false;
const c2 = createAbortController();
c2.signal.addEventListener("abort", () => {
  sawAbortedInListener = c2.signal.aborted === true;
});
c2.abort();
r.listenerSeesAborted = sawAbortedInListener === true;

// ---- 监听器抛错：不破坏 loop，后续监听器仍触发 ----
let afterThrowFired = false;
const c3 = createAbortController();
c3.signal.addEventListener("abort", () => {
  throw new Error("listener boom");
});
c3.signal.addEventListener("abort", () => {
  afterThrowFired = true;
});
c3.abort();
r.listenerThrowIsolated = afterThrowFired === true && c3.signal.aborted === true;

// ---- throwIfAborted：未取消 no-op；已取消抛可捕获 Error ----
const c4 = createAbortController();
let noopOk = true;
try {
  c4.signal.throwIfAborted();
} catch {
  noopOk = false;
}
c4.abort();
let abortErr = null;
try {
  c4.signal.throwIfAborted();
} catch (e) {
  abortErr = e;
}
r.throwIfAbortedNoopBefore = noopOk;
r.throwIfAbortedThrowsAfter =
  abortErr !== null && String(abortErr.message) === "aborted" &&
  String(abortErr.name) === "AbortError";

// ---- 解构后的 abort 仍有效（绑定 signal 对象，不依赖 this）----
const detached = createAbortController();
const { abort: detachedAbort } = detached;
detachedAbort.call(undefined);
r.detachedAbortWorks = detached.signal.aborted === true;

// ---- exec 未取消：正常 resolve（signal 不影响既有行为）----
const live = createAbortController();
const okRun = await exec("printf abort-ok", { signal: live.signal, timeoutMs: 5000 });
r.execUnabortedResolves =
  okRun.exitCode === 0 && okRun.stdout === "abort-ok" && okRun.timedOut === false &&
  live.signal.aborted === false;

// ---- exec 中途取消：sleep 5，~100ms 后 abort → reject "aborted"，远快于 30s timeout ----
const mid = createAbortController();
const t0 = Date.now();
later(() => mid.abort(), 100);
let midErr = null;
let midResolved = false;
try {
  await exec("sleep 5", { signal: mid.signal, timeoutMs: 30000 });
  midResolved = true;
} catch (e) {
  midErr = e;
}
const midMs = Date.now() - t0;
r.execAbortRejects =
  midResolved === false && midErr !== null && String(midErr.message) === "aborted";
r.execAbortFast = midMs < 2000;

// ---- 同一信号取消多个在途 exec（共享 AbortState，一次 abort 全部中断）----
const shared = createAbortController();
const tShared = Date.now();
later(() => shared.abort(), 100);
const sharedRuns = await Promise.allSettled([
  exec("sleep 5", { signal: shared.signal, timeoutMs: 30000 }),
  exec("sleep 5", { signal: shared.signal, timeoutMs: 30000 }),
]);
r.sharedSignalAbortsAll =
  sharedRuns.every((x) => x.status === "rejected" && String(x.reason.message) === "aborted") &&
  Date.now() - tShared < 2000;

// ---- 预取消信号：立即 reject（不等待命令）----
const pre = createAbortController();
pre.abort();
const tPre = Date.now();
let preErr = null;
try {
  await exec("sleep 5", { signal: pre.signal, timeoutMs: 30000 });
} catch (e) {
  preErr = e;
}
r.execPreAbortedRejects = preErr !== null && String(preErr.message) === "aborted";
r.execPreAbortedFast = Date.now() - tPre < 2000;

// ---- 非法 signal：可捕获 TypeError（非 AbortSignal 绝不静默降级为不可取消）----
let typeErr = null;
try {
  await exec("true", { signal: {} });
} catch (e) {
  typeErr = e;
}
r.invalidSignalTypeError = typeErr !== null && typeErr instanceof TypeError;

// ---- 句柄销毁路径（finalizer）：未触发的监听器随 signal 对象释放 ----
// 该 controller 保持存活到会话结束（未 abort），监听器只能由 finalizer 释放；引擎在
// JS_FreeRuntime 前断言 gc_obj_list 为空（Debug 构建的泄漏硬验收）。
const lingering = createAbortController();
let lingeringFired = false;
lingering.signal.addEventListener("abort", () => {
  lingeringFired = true;
});
r.lingeringListenerNotFired =
  lingeringFired === false && lingering.signal.aborted === false;

// ---- 汇总（kind 之外全 true）----
r.ok = Object.keys(r).filter((k) => k !== "kind").every((k) => r[k] === true);
print(JSON.stringify(r));
if (!r.ok) throw new Error("abort_selftest failed: " + JSON.stringify(r));

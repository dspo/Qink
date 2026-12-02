// Hook 基底 + 工具拦截 focused 自测（M3-a）。HookBus 五种分发模式（ 语义移植）：
// emit（注册序观察 + throw/rejected promise 错误包含 + 无返回值）、waterfall（next() 委托链 +
// 值逐层包装 + 短路跳过下游与 finalNext）、serial（注册序 + 最后一个非 undefined 胜出）、
// bail（首个非 undefined 即停，后续不跑）、parallel（真并发——重叠在飞计数证明 + 错误包含）；
// scope 整组解绑（跨事件）/ 解绑函数幂等 / 非 scope 注册不受影响。
// 工具拦截（harness 单例 hooks + tools.dispatch）：tools/pre-execute waterfall deny ——
// dispatch isError 且 execute 未执行（副作用旗标仍 false 证明）；按名过滤（其余工具 next()
// 委托直通照常执行）；tools/post-execute waterfall replace（包 next() 改写 output）；
// tools/result emit 全终态观察（base/deny/直通/改写各恰一条）；offScope 解绑后行为还原。
// 经 `harness run tests/hook_selftest.js` 执行（e2e_test.py 断言）；
// 结果以 {"kind":"hookselftest",...} raw JSON 写 stdout。
// 各阶段间 await sleep(0)：切续体重置引擎中断 SLA 时钟（长纯同步段会被熔断）。
import { print, sleep } from "engine:runtime";
import { HookBus, hooks } from "../business/hooks.js";
import { defineTool, dispatch } from "../business/tools.js";

async function main() {
  const r = {};

  // ---- emit：注册序逐个观察；单监听器 throw / rejected promise 都被包含；await 结果为 undefined ----
  {
    const bus = new HookBus();
    const order = [];
    bus.on("e", () => { order.push("a"); });
    bus.on("e", () => { order.push("b"); throw new Error("sync-boom"); });
    bus.on("e", async (p) => { await sleep(1); order.push(p.tag); });
    bus.on("e2", async () => { await sleep(1); throw new Error("async-boom"); });  // rejected promise
    const v = await bus.emit("e", { tag: "c" });
    await bus.emit("e2", {});  // 含失败监听器也照常解决
    r.emitOk = v === undefined && order.join(",") === "a,b,c";
  }
  await sleep(0);

  // ---- waterfall：around-middleware——L1→L2→finalNext 委托链，值经 next() 返回逐层包装；
  //      短路（不调 next()）→ 下游监听器与 finalNext 都不执行 ----
  {
    const bus = new HookBus();
    const calls = [];
    bus.on("w", async (p, next) => { calls.push("L1"); return "L1(" + (await next()) + ")"; });
    bus.on("w", (p, next) => { calls.push("L2"); return next().then((v) => "L2(" + v + ")"); });
    let coreRan = false;
    const wrapped = await bus.waterfall("w", {}, () => { coreRan = true; return "core"; });

    const bus2 = new HookBus();
    let downstreamRan = false;
    bus2.on("w", () => "S");  // 不调 next() → 短路
    bus2.on("w", () => { downstreamRan = true; return "never"; });
    const short = await bus2.waterfall("w", {}, () => { downstreamRan = true; return "core"; });
    r.waterfallOk =
      wrapped === "L1(L2(core))" && coreRan && calls.join(",") === "L1,L2" &&
      short === "S" && !downstreamRan;
  }
  await sleep(0);

  // ---- serial：注册序 await；最后一个非 undefined 结果胜出（undefined = 观察者不表态）----
  {
    const bus = new HookBus();
    const order = [];
    bus.on("s", () => { order.push("1"); return "x"; });
    bus.on("s", () => { order.push("2"); });  // undefined：不表态
    bus.on("s", async () => { await sleep(1); order.push("3"); return "z"; });
    const v = await bus.serial("s", {});
    r.serialOk = v === "z" && order.join(",") === "1,2,3";
  }
  await sleep(0);

  // ---- bail：注册序跑到首个非 undefined 即停（first bail wins），后续监听器不执行 ----
  {
    const bus = new HookBus();
    let thirdRan = false;
    bus.on("b", () => undefined);
    bus.on("b", async () => { await sleep(1); return "B"; });
    bus.on("b", () => { thirdRan = true; return "C"; });
    const v = await bus.bail("b", {});
    r.bailOk = v === "B" && !thirdRan;
  }
  await sleep(0);

  // ---- parallel：真并发（两监听器重叠在飞 maxInFlight=2 证明，不用时钟避免抖动）+ 错误包含 ----
  {
    const bus = new HookBus();
    let inFlight = 0;
    let maxInFlight = 0;
    const track = async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(5);
      inFlight--;
    };
    let ran2 = false;
    bus.on("p", track);
    bus.on("p", track);
    bus.on("p2", () => Promise.reject(new Error("parallel-boom")));  // contained
    bus.on("p2", () => { ran2 = true; });
    await bus.parallel("p", {});
    await bus.parallel("p2", {});
    r.parallelOk = maxInFlight === 2 && ran2;
  }
  await sleep(0);

  // ---- scope：offScope 跨事件整组解绑；解绑函数幂等；无 scope 注册不受影响 ----
  {
    const bus = new HookBus();
    const seen = [];
    const off1 = bus.on("x", () => { seen.push("s1"); }, { scope: "ext" });
    bus.on("y", () => { seen.push("s2"); }, { scope: "ext" });
    bus.on("x", () => { seen.push("keep"); });
    off1();
    off1();  // 幂等
    const n = bus.offScope("ext");  // 只剩 y 的那条 → 1
    await bus.emit("x", {});  // → 只跑无 scope 的 keep
    await bus.emit("y", {});  // → 空（ext 组已整组解绑）
    r.scopeOk = n === 1 && seen.join(",") === "keep";
  }
  await sleep(0);

  // ---- 工具拦截（harness 单例 hooks）：探针工具 + 副作用旗标 ----
  let sideEffect = false;
  defineTool({
    name: "tjs_hooked",
    description: "hook interception probe",
    input_schema: { type: "object", properties: { msg: { type: "string" } } },
    execute: async (args) => { sideEffect = true; return { output: "ran:" + args.msg }; },
  });
  defineTool({
    name: "tjs_free",
    description: "allow-path probe",
    input_schema: { type: "object", properties: {} },
    execute: async () => ({ output: "ran:free" }),
  });

  const observed = [];
  const offObs = hooks.on("tools/result", (e) => { observed.push(e); }, { scope: "obs" });

  // 基线：无拦截 hooks → dispatch 行为与 M2 契约一致（向后兼容）
  sideEffect = false;
  const base = await dispatch("tjs_hooked", { msg: "base" });
  r.baselineOk = base.isError === false && base.output === "ran:base" && sideEffect === true;
  await sleep(0);

  // pre-execute deny：dispatch isError（reason 即 output），且 execute 未跑（副作用旗标仍 false）
  sideEffect = false;
  hooks.on("tools/pre-execute", async (p, next) => {
    if (p.name === "tjs_hooked") return { kind: "deny", reason: "hook-deny-marker" };
    return next();  // 其余工具：next() 委托直通（allow）
  }, { scope: "deny" });
  const denied = await dispatch("tjs_hooked", { msg: "x" });
  r.denyOk = denied.isError === true && denied.output === "hook-deny-marker" && sideEffect === false;
  await sleep(0);

  // deny 按名过滤：其余工具走 next() 委托（allow 直通）照常执行
  const free = await dispatch("tjs_free", {});
  r.denyOk = r.denyOk && free.isError === false && free.output === "ran:free";
  await sleep(0);

  // post-execute replace：包住 next()（先取下游 accept）→ 改写 output
  hooks.on("tools/post-execute", async (p, next) => {
    const d = await next();
    if (d.kind !== "accept") return d;
    return { kind: "replace", result: { ...p.result, output: p.result.output + "|hooked" } };
  }, { scope: "mod" });
  sideEffect = false;
  hooks.offScope("deny");  // 撤销 deny → 放行
  const modified = await dispatch("tjs_hooked", { msg: "y" });
  r.modifyOk =
    modified.isError === false && modified.output === "ran:y|hooked" && sideEffect === true;
  await sleep(0);

  // tools/result（emit 观察面）：每次 dispatch 恰一条 {name,args,result}，含 deny 与改写终态
  r.resultEmitOk = typeof offObs === "function" && observed.length === 4 &&
    observed[0].name === "tjs_hooked" && observed[0].args.msg === "base" &&
    observed[0].result.output === "ran:base" &&
    observed[1].result.output === "hook-deny-marker" && observed[1].result.isError === true &&
    observed[2].name === "tjs_free" && observed[2].result.output === "ran:free" &&
    observed[3].name === "tjs_hooked" && observed[3].args.msg === "y" &&
    observed[3].result.output === "ran:y|hooked";
  await sleep(0);

  // 解绑（scope 整组）→ 行为还原：无改写、无新观察、execute 照常
  hooks.offScope("mod");
  hooks.offScope("obs");
  sideEffect = false;
  const restored = await dispatch("tjs_hooked", { msg: "z" });
  r.unregisterOk =
    restored.isError === false && restored.output === "ran:z" && sideEffect === true &&
    observed.length === 4;
  await sleep(0);

  const ok = r.emitOk && r.waterfallOk && r.serialOk && r.bailOk && r.parallelOk &&
    r.scopeOk && r.baselineOk && r.denyOk && r.modifyOk && r.resultEmitOk && r.unregisterOk;
  print(JSON.stringify({ kind: "hookselftest", ok, ...r }));
}

await main();

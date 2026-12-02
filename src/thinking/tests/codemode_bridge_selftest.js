// engine:codemode 工具桥接 focused 自测（M4-b）：toolCallback 派发（mock 工具带延迟，
// 主循环执行）——单调用结果契约（text/value/calls/totalCalls 记录）、Promise.all 真
// 并发扇出（start/end 区间重叠证明）、嵌套工具结果不进模型上下文（不 text()/return
// 就不出现在 result.text/output）、错误面三向（回调抛错 → 沙箱可捕获 reject、
// isError 结果仍 resolve 但记录 error、未知工具经派发面收敛）、per-script 在途上限
// （40 并发 → 8 拒绝 32 ok，totalCalls 恒 40）、image() 输出变体（base64 接受 +
// MIME 签名探测 + 远程 URL/坏 base64 拒绝）、软截断 fullOutput 带出全文、hang 检测
// 在桥接存在下仍快速、toolCallback 位置简写（函数第二参）、进程级执行槽（3 个并发
// execute，上限 2 → 第三个排队，结果与记录互不串扰）。
// 经 `harness run tests/codemode_bridge_selftest.js` 执行（e2e_test.py 断言）；结果以
// {"kind":"codemodebridgeselftest",...} raw JSON 写 stdout（print），并 emit 事件。
// 每次 execute = 独立后台线程 + 全新 runtime/context；各用例 await 串行落定。
import { emit, print, sleep } from "engine:runtime";
import { execute } from "engine:codemode";

async function main() {
  const r = {};

  // ---- mock 工具与派发面（toolCallback = 业务 dispatch 的替身；延迟给真并发留窗口）----
  const trace = [];
  const tools = {
    add: async (args) => {
      trace.push("add:start");
      await sleep(25);
      trace.push("add:end");
      return { output: String((args.a || 0) + (args.b || 0)) };
    },
    mul: async (args) => {
      trace.push("mul:start");
      await sleep(25);
      trace.push("mul:end");
      return { output: String((args.a || 0) * (args.b || 0)) };
    },
    echo: async (args) => ({ output: JSON.stringify(args) }),
    hold: () => sleep(120).then(() => ({ output: "held" })),
    secret: async () => ({ output: "TOPSECRET-NEVER-LEAKS", details: { rows: [1, 2, 3] } }),
    boom: async () => {
      throw new Error("mock blew up");
    },
    sad: async () => ({ output: "tool said no", isError: true }),
  };
  const dispatch = (name, args) => {
    if (!Object.prototype.hasOwnProperty.call(tools, name)) {
      return { output: "unknown tool: " + name, isError: true };
    }
    return tools[name](args);
  };

  // ---- 单调用：结果契约 + calls/totalCalls 记录 ----
  const a = await execute(`
  const r = await tools.add({a: 1, b: 2});
  text("sum=" + r.output);
  return r;
`, undefined, dispatch);
  r.singleOk =
    a.error === null && a.text === "sum=3" &&
    a.value === '{"output":"3"}' &&
    a.totalCalls === 1 && a.calls.length === 1 &&
    a.calls[0].name === "add" && a.calls[0].status === "ok" &&
    a.calls[0].error === null && typeof a.calls[0].durationMs === "number" &&
    a.calls[0].durationMs >= 10;  // 25ms 延迟被记录进 durationMs

  // ---- 扇出：Promise.all 真并发（两个 mock 的 start 都先于任一 end）----
  trace.length = 0;
  const b = await execute(`
  const rs = await Promise.all([tools.add({a: 10, b: 5}), tools.mul({a: 6, b: 7})]);
  text(rs.map((x) => x.output).join(","));
  return rs.map((x) => x.output).join("|");
`, undefined, dispatch);
  const addStart = trace.indexOf("add:start");
  const mulStart = trace.indexOf("mul:start");
  const addEnd = trace.indexOf("add:end");
  const mulEnd = trace.indexOf("mul:end");
  r.fanoutOk =
    b.error === null && b.text === "15,42" && b.value === '"15|42"' &&
    b.totalCalls === 2 && b.calls[0].name === "add" && b.calls[1].name === "mul" &&
    addStart !== -1 && mulStart !== -1 &&
    addStart < mulEnd && mulStart < addEnd;  // 区间重叠 = 真并发（串行必为 start,end,start,end）

  // ---- 嵌套隔离：工具原始结果不进模型上下文，只有 text()/return 的内容出去 ----
  const c = await execute(`
  const r = await tools.secret({});
  text("rows=" + r.details.rows.length);
  return { summary: "got " + r.details.rows.length + " rows" };
`, undefined, dispatch);
  r.nestedOk =
    c.error === null &&
    c.text === "rows=3" && !c.text.includes("TOPSECRET") &&
    c.value === '{"summary":"got 3 rows"}' &&
    !JSON.stringify(c.output).includes("TOPSECRET");

  // ---- 错误面：回调抛错可捕获 reject / isError 仍 resolve 但记录 error / 未知工具 ----
  const d = await execute(`
  const out = [];
  try { await tools.boom({}); } catch (e) { out.push("caught:" + e.message); }
  const sad = await tools.sad({});
  out.push("isError=" + sad.isError + ":" + sad.output);
  const unk = await tools.nope({});
  out.push("unk=" + unk.isError);
  text(out.join(" | "));
  return out.length;
`, undefined, dispatch);
  r.errorOk =
    d.error === null &&
    d.text === "caught:mock blew up | isError=true:tool said no | unk=true" &&
    d.value === "3" && d.totalCalls === 3 &&
    d.calls[0].status === "error" && d.calls[0].error === "mock blew up" &&
    d.calls[1].status === "error" && d.calls[1].error === "tool said no" &&
    d.calls[2].status === "error" && d.calls[2].error === "unknown tool: nope";

  // ---- 在途上限：40 并发（120ms 不落定）→ 前 32 在途、后 8 即刻拒绝 ----
  const e = await execute(`
  const ps = [];
  for (let i = 0; i < 40; i++) ps.push(tools.hold({ i: i }));
  const rs = await Promise.allSettled(ps);
  const rejected = rs.filter((x) => x.status === "rejected").length;
  text("rejected=" + rejected);
  return { total: rs.length, rejected: rejected };
`, undefined, dispatch);
  r.capOk =
    e.error === null && e.text === "rejected=8" &&
    e.value === '{"total":40,"rejected":8}' && e.totalCalls === 40 &&
    e.calls.filter((x) => x.status === "ok").length === 32 &&
    e.calls.filter((x) => x.status === "error" && x.error.includes("too many concurrent tool calls")).length === 8;

  // ---- image() 输出变体：base64 接受 + MIME 探测 + 远程 URL / 坏 base64 拒绝 ----
  const f = await execute(`
  text("before");
  image("data:image/png;base64,iVBORw0KGgo=");
  try { image("https://evil.example/x.png"); text("no"); } catch { text("remote-blocked"); }
  try { image("data:image/png;base64,!!!!"); text("no"); } catch { text("b64-blocked"); }
  return "img-done";
`, undefined, dispatch);
  const imgs = f.output.filter((x) => x.type === "image");
  r.imageOk =
    f.error === null && f.value === '"img-done"' &&
    f.text === "before\nremote-blocked\nb64-blocked" &&  // image 项不进渲染文本
    imgs.length === 1 && imgs[0].mimeType === "image/png" &&
    imgs[0].data === "iVBORw0KGgo=";

  // ---- 软截断：fullOutput 带出全文（截断后 text 只保留头尾）----
  const g = await execute(`// @options: {"max_output_tokens": 10}
  text("y".repeat(100));
  text("tail:" + (await tools.echo({ k: 1 })).output);
`, undefined, dispatch);
  const full = "y".repeat(100) + "\ntail:" + JSON.stringify({ k: 1 });
  r.fullOutOk =
    g.error === null && g.text.includes("characters omitted") &&
    g.fullOutput === full &&
    !g.text.includes("y".repeat(60));  // 截断生效：全文不再原样出现在 text

  // ---- hang 检测（桥接存在下）：调用已落定、等待本地永不落定的 promise → 快速 Sandbox ----
  const t0 = Date.now();
  const h = await execute(`
  await tools.echo({ x: 1 });
  await new Promise(function () {});
`, undefined, dispatch);
  r.hangBridgeOk =
    h.error !== null && h.error.kind === "Sandbox" &&
    h.error.message.includes("can never settle") &&
    Date.now() - t0 < 3000 && h.totalCalls === 1;

  // ---- toolCallback 同步抛错：沙箱调用 reject（可捕获），记录 error ----
  const throwing = () => {
    throw new Error("callback exploded");
  };
  const i = await execute(`
  try { await tools.echo({}); text("no"); } catch (e) { text("cb:" + e.message); }
`, undefined, throwing);
  r.cbThrowOk =
    i.error === null && i.text === "cb:callback exploded" &&
    i.totalCalls === 1 && i.calls[0].status === "error" &&
    i.calls[0].error === "callback exploded";

  // ---- 位置简写：execute(source, toolCallback)（函数第二参）----
  const j = await execute(`
  return JSON.parse((await tools.echo({ v: 9 })).output);
`, dispatch);
  r.shorthandOk = j.error === null && j.value === JSON.stringify({ v: 9 }) && j.totalCalls === 1;

  // ---- 进程级执行槽（上限 2）：3 个并发 execute → 第三个排队，全部正确完成且
  // 记录互不串扰（槽位排队/释放 + 各执行独立 ToolBridge）----
  const mk = (n) => execute(`
  const rs = await Promise.all([tools.add({a: ${n}, b: 1}), tools.mul({a: ${n}, b: 2})]);
  return rs.map((x) => x.output).join(":");
`, undefined, dispatch);
  const three = await Promise.all([mk(10), mk(20), mk(30)]);
  r.slotsOk =
    three.every((x) => x.error === null) &&
    three[0].value === '"11:20"' && three[1].value === '"21:40"' && three[2].value === '"31:60"' &&
    three.every((x) => x.totalCalls === 2 && x.calls.every((c) => c.status === "ok"));

  const allOk =
    r.singleOk && r.fanoutOk && r.nestedOk && r.errorOk && r.capOk &&
    r.imageOk && r.fullOutOk && r.hangBridgeOk && r.cbThrowOk && r.shorthandOk && r.slotsOk;
  print(JSON.stringify({ kind: "codemodebridgeselftest", ok: allOk, ...r }));
  emit("codemode_bridge_selftest", { ok: allOk });  // 事件观测面 marker（宿主 events）
  if (!allOk) throw new Error("codemode_bridge_selftest failed: " + JSON.stringify(r));
}

await main();

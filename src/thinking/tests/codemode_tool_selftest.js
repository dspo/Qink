// Codemode 工具 focused 自测（M4-c）：TS 业务工具（business/tools/codemode.js）经 dispatch
// 直驱（无 LLM）——注册面（Anthropic 形状 + hints：executionMode sequential 屏障、非只读、
// 无 extractPaths）、单嵌套调用（output = 仅 text() 渲染文本，嵌套工具原始结果不泄漏、
// details.value/calls/totalCalls 记录）、Promise.all 扇出真并发（嵌套调用走宿主 dispatch
// 路径，start/end 区间重叠证明）、Sequential sibling 脚本内串行（共享互斥槽
// ——顶层 DAG 看不见嵌套调用）、递归守卫（tools.codemode 被结构性排除，
// isError resolve + 记录 error，无无限自嵌套）、脚本错误面（Script 分类 + 错误消息进
// output、partial text 保留）、max_output_tokens 参数下传（软截断 omission marker）。
// 取消透传（M13-b）：run abort → 在途脚本 Aborted 且快速；嵌套 dispatch 收到同一
// signal（嵌套可取消工具随之收敛）。
// 经 `harness run tests/codemode_tool_selftest.js` 执行（e2e_test.py 断言）；结果以
// {"kind":"codemodetoolselftest",...} raw JSON 写 stdout（print），并 emit 事件。
// 各阶段间 await sleep(0)：切续体重置引擎中断 SLA 时钟（长纯同步段会被熔断）。
import { createAbortController, emit, print, sleep } from "engine:runtime";
import { defineTool, getTool, allTools, dispatch } from "../business/tools.js";
import "../business/tools/codemode.js"; // codemode 工具（side-effect 注册）

async function main() {
  const r = {};

  // ---- 环境工具：demo get_weather（agent.js 同款）+ 延时探针（并发/串行证明用）----
  defineTool({
    name: "get_weather",
    description: "Get current weather for a city.",
    input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    execute: async (args) => ({
      output: JSON.stringify({ city: args.city, tempC: 21, condition: "sunny" }),
    }),
  });
  const trace = [];
  defineTool({
    name: "tjs_slow",
    description: "delayed echo probe",
    input_schema: {
      type: "object",
      properties: { tag: { type: "string" }, ms: { type: "integer" } },
      required: ["tag"],
    },
    execute: async (args) => {
      trace.push("start:" + args.tag);
      await sleep(args.ms === undefined ? 25 : args.ms);
      trace.push("end:" + args.tag);
      return { output: "done:" + args.tag };
    },
  });
  defineTool({
    name: "tjs_seq",
    description: "sequential probe (executionMode sequential)",
    input_schema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
    executionMode: "sequential",
    execute: async (args) => {
      trace.push("start:" + args.tag);
      await sleep(25);
      trace.push("end:" + args.tag);
      return { output: "done:" + args.tag };
    },
  });
  await sleep(0);

  // ---- 注册面：allTools Anthropic 形状 + hints（sequential / 非只读 / 无路径提取）----
  const cm = getTool("codemode");
  r.registeredOk =
    cm !== null && cm.name === "codemode" &&
    cm.executionMode === "sequential" && cm.isReadOnly === false &&
    cm.extractPaths === undefined &&
    allTools().some((t) => t.name === "codemode" && t.description.includes("tools.<name>(args)")) &&
    allTools().every((t) =>
      JSON.stringify(Object.keys(t)) === JSON.stringify(["name", "description", "input_schema"]));
  await sleep(0);

  // ---- 单嵌套调用：output = 仅 text() 的渲染（嵌套原始 JSON 不泄漏）+ value/记录 ----
  const a = await dispatch("codemode", {
    code: "const w = await tools.get_weather({city:'Paris'}); text('temp='+JSON.parse(w.output).tempC); return 42;",
  });
  r.singleOk =
    a.isError === false && a.output === "temp=21" &&  // 精确等值：多一字节即泄漏
    !a.output.includes("sunny") && !a.output.includes("tempC") &&
    a.details !== undefined && a.details.value === "42" &&
    a.details.totalCalls >= 1 && a.details.calls.length === 1 &&
    a.details.calls[0].name === "get_weather" && a.details.calls[0].status === "ok" &&
    typeof a.details.calls[0].durationMs === "number" && a.details.error === null;
  await sleep(0);

  // ---- 扇出：Promise.all 真并发（嵌套经宿主 dispatch，两个 start 都先于任一 end）----
  trace.length = 0;
  const b = await dispatch("codemode", {
    code: "const rs = await Promise.all([tools.tjs_slow({tag:'a'}), tools.tjs_slow({tag:'b'})]); " +
      "text(rs.map((x) => x.output).join(',')); return rs.length;",
  });
  const aStart = trace.indexOf("start:a");
  const bStart = trace.indexOf("start:b");
  const aEnd = trace.indexOf("end:a");
  const bEnd = trace.indexOf("end:b");
  r.fanoutOk =
    b.isError === false && b.output === "done:a,done:b" && b.details.value === "2" &&
    b.details.totalCalls === 2 && b.details.calls.every((c) => c.status === "ok") &&
    aStart !== -1 && bStart !== -1 && aStart < bEnd && bStart < aEnd;  // 区间重叠 = 真并发
  await sleep(0);

  // ---- Sequential sibling 脚本内串行（顶层 DAG 看不见嵌套；共享互斥槽在此生效）----
  trace.length = 0;
  const c = await dispatch("codemode", {
    code: "await Promise.all([tools.tjs_seq({tag:'s1'}), tools.tjs_seq({tag:'s2'})]); return 'seq-done';",
  });
  const s1s = trace.indexOf("start:s1");
  const s1e = trace.indexOf("end:s1");
  const s2s = trace.indexOf("start:s2");
  const s2e = trace.indexOf("end:s2");
  r.serialOk =
    c.isError === false && c.details.value === '"seq-done"' && c.details.totalCalls === 2 &&
    c.details.calls.every((x) => x.status === "ok") &&
    s1s !== -1 && s2s !== -1 && (s1e < s2s || s2e < s1s);  // 区间不重叠 = 串行
  await sleep(0);

  // ---- 递归守卫：tools.codemode 被结构性排除（isError resolve 可捕获 + 记录 error）----
  const guardCode = [
    "let m='';",
    "try {",
    "  const x = await tools.codemode({code: \"text('inner');\"});",
    "  m = 'resolved:isError=' + x.isError;",
    "} catch (e) { m = 'rejected:' + e.message; }",
    "text(m);",
    "return 'guard';",
  ].join("\n");
  const d = await dispatch("codemode", { code: guardCode });
  r.guardOk =
    d.isError === false && d.output === "resolved:isError=true" &&
    d.details.value === '"guard"' && d.details.totalCalls === 1 &&
    d.details.calls[0].name === "codemode" && d.details.calls[0].status === "error" &&
    d.details.calls[0].error.includes("codemode");
  await sleep(0);

  // ---- 脚本错误面：Script 分类 + 错误消息进 output（partial text 保留）----
  const e = await dispatch("codemode", { code: "text('partial'); throw new Error('boom-marker');" });
  r.scriptErrOk =
    e.isError === true && e.output.startsWith("partial") &&
    e.output.includes("boom-marker") && e.output.includes("Script error (Script)") &&
    e.details.error !== null && e.details.error.kind === "Script";
  await sleep(0);

  // ---- 取消透传：run abort → 在途脚本 Aborted；嵌套 dispatch 拿到同一 signal ----
  let hangSawSignal = "none";
  let hangAborted = false;
  defineTool({
    name: "tjs_hang",
    description: "hang probe (never settles unless cancelled)",
    input_schema: { type: "object", properties: {} },
    execute: (_args, signal) => new Promise((resolve) => {
      if (signal === undefined) return;  // 无 signal：永不落定（旧行为下整批挂死）
      hangSawSignal = "got";
      signal.addEventListener("abort", () => {
        hangAborted = true;
        resolve({ output: "aborted", isError: true });
      });
    }),
  });
  await sleep(0);
  const ac = createAbortController();
  const tAbort = Date.now();
  const pending = dispatch("codemode", { code: "await tools.tjs_hang({});" }, undefined, ac.signal);
  await sleep(50);
  ac.abort();
  const g2 = await pending;
  r.abortOk =
    hangSawSignal === "got" && hangAborted === true &&
    g2.isError === true && g2.details.error !== null && g2.details.error.kind === "Aborted" &&
    g2.output.includes("Aborted") && Date.now() - tAbort < 3000;
  await sleep(0);

  // ---- max_output_tokens 参数下传：软截断（text 头尾 + omission marker）----
  const f = await dispatch("codemode", { code: "text('y'.repeat(100));", max_output_tokens: 10 });
  r.budgetOk =
    f.isError === false && f.output.includes("characters omitted") &&
    !f.output.includes("y".repeat(60)) &&  // 截断生效：全文不再原样出现在 output
    f.details.error === null;
  await sleep(0);

  const allOk =
    r.registeredOk && r.singleOk && r.fanoutOk && r.serialOk && r.guardOk &&
    r.scriptErrOk && r.budgetOk && r.abortOk;
  print(JSON.stringify({ kind: "codemodetoolselftest", ok: allOk, ...r }));
  emit("codemode_tool_selftest", { ok: allOk });  // 事件观测面 marker（宿主 events）
  if (!allOk) throw new Error("codemode_tool_selftest failed: " + JSON.stringify(r));
}

await main();

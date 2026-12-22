// M22 子代理变体 focused 自测（history-seeded / background / messaging；无网络）。
// 经 runSubagentWith / launchBackgroundSubagentWith 注入内存假流与假 execute，验证：
//   - 注册面：task 新增 inherit_history/background 布尔参数；task_output/task_stop/
//     send_message 注册且 schema 校验生效；递归/控制面守卫把四个工具排除出子池；
//   - history-seeded：子 messages 以 seed 前缀开头（随后是 task prompt），seed 不被改写；
//     父活序列尾部未配对 tool_use 的 assistant 消息被裁掉（wire 合法 + 已缓存前缀保留）；
//   - background：launch 立即返回 id（status running），子 loop 异步跑完 → done；
//     inbox 在模型请求边界 drain（send_message 投递的 user 消息进入下一子请求）；
//     完成经 currentRunScope().pending.followUp 通知父（无 scope 时只存结果不通知）；
//   - task_output 读状态/结果；task_stop 取消（status cancelled，无完成通知，幂等）；
//   - send_message 对未知/非运行 id 报错。
// 结果以 {"kind":"selftest","suite":"subagent_variants",...} raw JSON 写 stdout。
// 各阶段间 await sleep(0)：切续体重置引擎中断 SLA 时钟。
import { emit, print, sleep } from "engine:runtime";
import {
  getBackgroundSubagent,
  launchBackgroundSubagentWith,
  parentSeedMessages,
  runSubagentWith,
  subagentToolPool,
  waitForBackgroundSubagent,
} from "../business/subagent.js";
import { createRunScope, setCurrentRunScope } from "../business/control.js";
import { allTools, defineTool, dispatch, getTool } from "../business/tools.js";
import "../business/tools/fs.js"; // Read/Ls/Grep/Glob 等只读工具（side-effect 注册）
import "../business/tools/bash.js"; // Bash（general 池应含、explore 应排除）
import "../business/tools/codemode.js"; // codemode（general 池应含、explore 应排除）

// ---- 探针工具：只读（子 loop 调用一次，触发 inbox 注入时机）----
defineTool({
  name: "tjs_sv_ro",
  description: "read-only subagent variants probe",
  input_schema: { type: "object", properties: { q: { type: "string" } } },
  isReadOnly: true,
  execute: async (args) => ({ output: "ro:" + JSON.stringify(args) }),
});
defineTool({
  name: "tjs_sv_rw",
  description: "mutating subagent variants probe",
  input_schema: { type: "object", properties: { q: { type: "string" } } },
  isReadOnly: false,
  execute: async (args) => ({ output: "rw:" + JSON.stringify(args) }),
});

// ---- 内存假流 ----
function scriptedStream(events) {
  let i = 0;
  return {
    next() {
      if (i >= events.length) return Promise.resolve({ value: undefined, done: true });
      return Promise.resolve({ value: events[i++], done: false });
    },
    return() {
      i = events.length;
      return Promise.resolve({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    cancel() {},
  };
}

// 永不自行完成、cancel() 时拒绝在途 next（abort 路径）。
function hangingStream() {
  let rejectNext = null;
  return {
    cancelled: false,
    next() {
      return new Promise((_resolve, reject) => {
        rejectNext = reject;
      });
    },
    return() {
      return Promise.resolve({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    cancel() {
      this.cancelled = true;
      if (rejectNext !== null) rejectNext(new Error("aborted"));
    },
  };
}

function toolCallEvents(id, name, argsJson) {
  return [
    { type: "toolcall_start", text: "", toolCallId: id, toolName: name },
    { type: "toolcall_delta", text: argsJson },
    { type: "toolcall_end", text: "" },
  ];
}

function usageEvent(stopReason, usage) {
  return { type: "usage", text: "", stopReason, ...usage };
}

function textTurn(text, usage) {
  return [{ type: "text_delta", text }, usageEvent("end_turn", usage)];
}

// 假 deps：requests 记录子请求体；calls 记录触达 execute 的调用；onExecute 为钩子。
function makeDeps(script, options) {
  const opts = options || {};
  const requests = [];
  const calls = [];
  const deps = {
    stream(req) {
      const body = JSON.parse(req.body);
      requests.push(body);
      return script(body, requests.length, scriptedStream);
    },
    async execute(name, args, signal) {
      calls.push({ name, args, signal });
      if (typeof opts.onExecute === "function") await opts.onExecute(name, args);
      return { output: "NESTED-SECRET:" + name };
    },
    toolPool: subagentToolPool,
    sleep: async () => {},
    maxRetries: 0,
  };
  return { requests, calls, deps };
}

function messageTexts(body) {
  const out = [];
  for (const message of body.messages || []) {
    for (const block of message.content || []) {
      if (typeof block.text === "string") out.push(block.text);
      if (typeof block.content === "string") out.push(block.content);
    }
  }
  return out.join("\n");
}

async function main() {
  const r = {};

  // ---- 注册面 + schema + 递归/控制面守卫 ----
  const task = getTool("task");
  const taskOut = getTool("task_output");
  const taskStop = getTool("task_stop");
  const sendMsg = getTool("send_message");
  const badBg = await dispatch("task", { prompt: "x", background: "yes" });
  const badInherit = await dispatch("task", { prompt: "x", inherit_history: 1 });
  const general = subagentToolPool("general-purpose").map((t) => t.name);
  const explore = subagentToolPool("explore").map((t) => t.name);
  const controlTools = ["task", "task_output", "task_stop", "send_message"];
  r.registeredOk =
    task !== null && taskOut !== null && taskStop !== null && sendMsg !== null &&
    task.input_schema.properties.background.type === "boolean" &&
    task.input_schema.properties.inherit_history.type === "boolean" &&
    taskOut.isReadOnly === true && taskStop.isReadOnly === false &&
    sendMsg.isReadOnly === false &&
    JSON.stringify(task.input_schema.required) === JSON.stringify(["prompt"]) &&
    allTools().some((t) => t.name === "task_output") &&
    controlTools.every((n) => !general.includes(n)) &&
    controlTools.every((n) => !explore.includes(n)) &&
    general.includes("tjs_sv_ro") && general.includes("tjs_sv_rw") &&
    explore.includes("tjs_sv_ro") && !explore.includes("tjs_sv_rw") &&
    badBg.isError === true && badBg.output.includes("background") &&
    badInherit.isError === true && badInherit.output.includes("inherit_history");
  await sleep(0);

  // ---- history-seeded：seed 前缀 + prompt 尾接；seed 不被改写 ----
  {
    const run = makeDeps((_body, _turn, stream) => stream(textTurn("seed-final", {
      inputTokens: 3, outputTokens: 2,
    })));
    const seed = [
      { role: "user", content: "PARENT-Q" },
      { role: "assistant", content: [{ type: "text", text: "PARENT-A" }] },
    ];
    const result = await runSubagentWith(
      { prompt: "child-task", seedMessages: seed },
      run.deps,
    );
    const req = run.requests[0] || {};
    const msgs = req.messages || [];
    r.seedOk =
      run.requests.length === 1 && msgs.length === 3 &&
      msgs[0].role === "user" && msgs[0].content[0].text === "PARENT-Q" &&
      msgs[1].role === "assistant" && msgs[1].content[0].text === "PARENT-A" &&
      msgs[2].role === "user" && msgs[2].content[0].text === "child-task" &&
      seed.length === 2 && // 子 loop 不回写 seed
      result.text === "seed-final" && result.isError === false &&
      !JSON.stringify(result).includes("NESTED-SECRET");
    await sleep(0);
  }

  // ---- parentSeedMessages：裁掉尾部未配对 tool_use 的 assistant（wire 合法）----
  {
    const parent = [
      { role: "user", content: "p-q" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "thinking" },
          { type: "tool_use", id: "toolu_task", name: "task", input: { prompt: "x" } },
        ],
      },
    ];
    const trimmed = parentSeedMessages(parent);
    r.seedTrimOk =
      trimmed.length === 1 && trimmed[0].role === "user" &&
      trimmed[0].content === "p-q" &&
      parent.length === 2 && parent[1].content.length === 2 &&
      parentSeedMessages([]).length === 0 &&
      parentSeedMessages([{ role: "assistant", content: [{ type: "text", text: "final" }] }])
        .length === 1; // 纯文本 assistant 可保留
    await sleep(0);
  }

  // ---- background + messaging：立即返回 id → inbox drain → done → 完成通知 ----
  {
    const scope = createRunScope();
    setCurrentRunScope(scope);
    let bgId = null;
    let sentResult = null;
    const run = makeDeps(
      (_body, turn, stream) => {
        if (turn === 1) {
          return stream([
            ...toolCallEvents("call_bg", "tjs_sv_ro", '{"q":"bg"}'),
            usageEvent("tool_use", { inputTokens: 5, outputTokens: 2 }),
          ]);
        }
        return stream(textTurn("BG-FINAL", { inputTokens: 2, outputTokens: 3 }));
      },
      {
        async onExecute() {
          // 子 turn 1 的工具执行期间投递：下一请求边界 drain。
          sentResult = await dispatch("send_message", {
            id: bgId,
            message: "INJECTED-INSTRUCTION",
          });
        },
      },
    );
    const entry = launchBackgroundSubagentWith({ prompt: "bg research" }, run.deps);
    bgId = entry.id;
    const launchOk =
      /^subagent-\d+$/.test(entry.id) && entry.status === "running" &&
      getBackgroundSubagent(entry.id) === entry && entry.notified === false;
    const result = await waitForBackgroundSubagent(entry.id);
    const req2 = run.requests[1] || {};
    const drained = messageTexts(req2).includes("INJECTED-INSTRUCTION");
    const followUps = scope.pending.drainFollowUp();
    const outputEntry = await dispatch("task_output", { id: entry.id });
    const lateSend = await dispatch("send_message", { id: entry.id, message: "too late" });
    const stopDone = await dispatch("task_stop", { id: entry.id });
    r.backgroundOk =
      launchOk && entry.status === "done" && result !== undefined &&
      result.text === "BG-FINAL" && result.isError === false &&
      run.requests.length === 2 && run.calls.length === 1 && drained &&
      entry.inbox.length === 0 && sentResult !== null && sentResult.isError === false &&
      messageTexts(run.requests[0]).includes("bg research") &&
      messageTexts(run.requests[0]).includes("INJECTED-INSTRUCTION") === false &&
      followUps.length === 1 && followUps[0].message.role === "user" &&
      String(followUps[0].message.content).includes(entry.id) &&
      String(followUps[0].message.content).includes("BG-FINAL") &&
      entry.notified === true && scope.pending.isEmpty === true &&
      outputEntry.isError === false && outputEntry.output.includes("status: done") &&
      outputEntry.output.includes("BG-FINAL") &&
      lateSend.isError === true && lateSend.output.includes("not running") &&
      stopDone.isError === false && stopDone.output.includes("already done");
    setCurrentRunScope(undefined);
    await sleep(0);
  }

  // ---- 无活跃 run scope：只存结果，不排完成通知 ----
  {
    setCurrentRunScope(undefined);
    const run = makeDeps((_body, _turn, stream) => stream(textTurn("ORPHAN-FINAL")));
    const entry = launchBackgroundSubagentWith({ prompt: "orphan" }, run.deps);
    const result = await waitForBackgroundSubagent(entry.id);
    r.noScopeOk =
      result !== undefined && result.text === "ORPHAN-FINAL" &&
      entry.status === "done" && entry.notified === false &&
      entry.result !== undefined && entry.result.text === "ORPHAN-FINAL";
    await sleep(0);
  }

  // ---- task_stop：取消在途子流 → cancelled；不发完成通知；对未知 id 报错 ----
  {
    const scope = createRunScope();
    setCurrentRunScope(scope);
    const pending = hangingStream();
    const run = makeDeps(() => pending);
    const entry = launchBackgroundSubagentWith({ prompt: "hang" }, run.deps);
    const launchedRunning = entry.status === "running";
    await sleep(0); // 进入在途流
    const stopUnknown = await dispatch("task_stop", { id: "subagent-nope" });
    const stopped = await dispatch("task_stop", { id: entry.id });
    const result = await waitForBackgroundSubagent(entry.id);
    r.stopOk =
      launchedRunning && stopped.isError === false &&
      stopUnknown.isError === true && stopUnknown.output.includes("unknown") &&
      pending.cancelled === true && entry.status === "cancelled" &&
      result !== undefined && result.isError === true && result.text === "aborted" &&
      scope.pending.followUpCount === 0 && entry.notified === false &&
      scope.pending.isEmpty === true;
    setCurrentRunScope(undefined);
    await sleep(0);
  }

  // ---- send_message：未知 id 报错；未知 task_output id 报错 ----
  {
    const unknownSend = await dispatch("send_message", { id: "subagent-nope", message: "hi" });
    const unknownOut = await dispatch("task_output", { id: "subagent-nope" });
    r.messagingErrorOk =
      unknownSend.isError === true && unknownSend.output.includes("unknown background subagent") &&
      unknownOut.isError === true && unknownOut.output.includes("unknown background subagent");
    await sleep(0);
  }

  const allOk =
    r.registeredOk && r.seedOk && r.seedTrimOk && r.backgroundOk &&
    r.noScopeOk && r.stopOk && r.messagingErrorOk;
  print(JSON.stringify({ kind: "selftest", suite: "subagent_variants", ok: allOk, ...r }));
  emit("subagent_variants_selftest", { ok: allOk });
  if (!allOk) throw new Error("subagent_variants_selftest failed: " + JSON.stringify(r));
}

await main();
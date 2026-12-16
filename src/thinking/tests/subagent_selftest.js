// Subagent 委派 focused 自测（M16-b）：task 工具 + 子 loop 语义（无网络/无 mock server）。
// 经 runSubagentWith 注入内存假流与假 execute，验证：
//   - 注册面：task 工具（parallel / 非只读 / schema enum），非法参数由 dispatch 校验面收敛；
//   - 工具池：general-purpose = 全部已注册工具（递归守卫排除 task）；explore = 仅
//     hints.isReadOnly 的只读工具；
//   - 子 loop：多轮 tool_use → tool_result → 最终文本；嵌套工具结果只留在子 messages
//     （返回面只有最终文本，绝不泄漏）；usage 独立累计；system prompt marker 稳定；
//   - 白名单：explore 子 agent 调用变异工具 → 固定 "tool not available" 错误面，execute
//     根本不被触达（无副作用）；
//   - 有界性：maxTurns 耗尽 → isError（该批工具不再执行）；retryable 错误经退避重试；
//     已流出非空 delta 后的 retryable 错误不自动重放（流级重试边界，错误带 streamedOutput 标记）；
//   - abort：signal 取消在途流（cancel 被调用）→ isError "aborted"。
// 结果以 {"kind":"subagent_selftest",...} raw JSON 写 stdout（print），并 emit 事件。
// 各阶段间 await sleep(0)：切续体重置引擎中断 SLA 时钟。
import { createAbortController, emit, print, sleep } from "engine:runtime";
import {
  DEFAULT_SUBAGENT_TYPE,
  SUBAGENT_SYSTEM_MARKER,
  SUBAGENT_TYPES,
  configureSubagentLlm,
  defaultSubagentSystemPrompt,
  normalizeSubagentType,
  runSubagentWith,
  subagentToolPool,
} from "../business/subagent.js";
import { allTools, defineTool, dispatch, getTool } from "../business/tools.js";
import "../business/tools/fs.js"; // Read/Ls/Grep/Glob 等只读工具（side-effect 注册）
import "../business/tools/bash.js"; // Bash（sequential 变异工具；general 池应含、explore 应排除）
import "../business/tools/codemode.js"; // codemode（编排工具；general 池应含、explore 应排除）

// ---- 探针工具：一只只读、一只变异（白名单过滤用）----
defineTool({
  name: "tjs_sa_ro",
  description: "read-only subagent probe",
  input_schema: { type: "object", properties: { q: { type: "string" } } },
  isReadOnly: true,
  execute: async (args) => ({ output: "ro:" + JSON.stringify(args) }),
});
defineTool({
  name: "tjs_sa_rw",
  description: "mutating subagent probe",
  input_schema: { type: "object", properties: { q: { type: "string" } } },
  isReadOnly: false,
  execute: async (args) => ({ output: "rw:" + JSON.stringify(args) }),
});

// ---- 内存假流：按脚本产出一轮流事件 ----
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
  return [
    { type: "text_delta", text },
    usageEvent("end_turn", usage),
  ];
}

// 假 deps：requests 记录子请求体；calls 记录真正触达 execute 的调用。
function makeDeps(script, opts) {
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
      return { output: "NESTED-SECRET:" + name };
    },
    toolPool: subagentToolPool,
    sleep: async () => {},
    maxRetries: opts !== undefined && opts.maxRetries !== undefined ? opts.maxRetries : 0,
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

  // ---- 注册面 + schema 校验 ----
  const task = getTool("task");
  const badArgs = await dispatch("task", {});
  const badType = await dispatch("task", { prompt: "x", subagent_type: "bogus" });
  r.registeredOk =
    task !== null && task.isReadOnly === false && task.executionMode === "parallel" &&
    allTools().some((t) => t.name === "task") &&
    JSON.stringify(task.input_schema.required) === JSON.stringify(["prompt"]) &&
    SUBAGENT_TYPES.length === 2 && SUBAGENT_TYPES.includes("general-purpose") &&
    SUBAGENT_TYPES.includes("explore") &&
    badArgs.isError === true && badArgs.output.includes("prompt") &&
    badType.isError === true && badType.output.includes("subagent_type");
  await sleep(0);

  // ---- 工具池：general-purpose 全量（除递归守卫）；explore 只读过滤 ----
  const general = subagentToolPool("general-purpose").map((t) => t.name);
  const explore = subagentToolPool("explore");
  const exploreNames = explore.map((t) => t.name);
  r.poolOk =
    general.includes("Read") && general.includes("Write") && general.includes("Bash") &&
    general.includes("codemode") && general.includes("tjs_sa_rw") && general.includes("tjs_sa_ro") &&
    !general.includes("task") &&
    exploreNames.includes("Read") && exploreNames.includes("Ls") &&
    exploreNames.includes("Grep") && exploreNames.includes("Glob") &&
    exploreNames.includes("tjs_sa_ro") &&
    !exploreNames.includes("Write") && !exploreNames.includes("Edit") &&
    !exploreNames.includes("Bash") && !exploreNames.includes("codemode") &&
    !exploreNames.includes("tjs_sa_rw") && !exploreNames.includes("task") &&
    explore.every((t) => getTool(t.name) !== null && getTool(t.name).isReadOnly === true) &&
    normalizeSubagentType(undefined) === DEFAULT_SUBAGENT_TYPE &&
    normalizeSubagentType("explore") === "explore" &&
    normalizeSubagentType("bogus") === DEFAULT_SUBAGENT_TYPE &&
    defaultSubagentSystemPrompt("explore").includes("read-only");
  await sleep(0);

  // ---- 子 loop：tool_use → tool_result → 最终文本；嵌套结果不泄漏 ----
  {
    const run = makeDeps((_body, turn, stream) => {
      if (turn === 1) {
        return stream([
          ...toolCallEvents("call_1", "tjs_sa_ro", '{"q":"alpha"}'),
          usageEvent("tool_use", { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 }),
        ]);
      }
      return stream(textTurn("child-final", { inputTokens: 4, outputTokens: 2 }));
    });
    const result = await runSubagentWith(
      { prompt: "investigate alpha" },
      run.deps,
    );
    const req1 = run.requests[0] || {};
    const req2 = run.requests[1] || {};
    r.loopOk =
      run.requests.length === 2 && run.calls.length === 1 &&
      run.calls[0].name === "tjs_sa_ro" &&
      JSON.stringify(run.calls[0].args) === JSON.stringify({ q: "alpha" }) &&
      String(req1.system?.[0]?.text || "").startsWith(SUBAGENT_SYSTEM_MARKER) &&
      req1.messages?.length === 1 && req1.messages[0].role === "user" &&
      req1.messages[0].content[0].text === "investigate alpha" &&
      (req1.tools || []).some((t) => t.name === "tjs_sa_ro") &&
      !(req1.tools || []).some((t) => t.name === "task") &&
      messageTexts(req2).includes("NESTED-SECRET:tjs_sa_ro") &&
      result.text === "child-final" && result.turns === 2 && result.isError === false &&
      result.usage.input === 14 && result.usage.output === 7 && result.usage.cacheRead === 3 &&
      !JSON.stringify(result).includes("NESTED-SECRET");
    await sleep(0);
  }

  // ---- explore 白名单：变异调用不触达 execute（固定错误面回流给子模型）----
  {
    const run = makeDeps((_body, turn, stream) => {
      if (turn === 1) {
        return stream([
          ...toolCallEvents("call_rw", "tjs_sa_rw", '{"q":"forbidden"}'),
          usageEvent("tool_use", { inputTokens: 3, outputTokens: 2 }),
        ]);
      }
      return stream(textTurn("explore-final", { inputTokens: 1, outputTokens: 1 }));
    });
    const result = await runSubagentWith(
      { prompt: "look around", subagentType: "explore" },
      run.deps,
    );
    const req1 = run.requests[0] || {};
    const req2 = run.requests[1] || {};
    r.restrictedOk =
      run.requests.length === 2 && run.calls.length === 0 && // 变异工具从未执行
      (req1.tools || []).every((t) => getTool(t.name).isReadOnly === true) &&
      !(req1.tools || []).some((t) => t.name === "tjs_sa_rw") &&
      messageTexts(req2).includes("tool not available to this subagent: tjs_sa_rw") &&
      messageTexts(req2).includes("NESTED-SECRET") === false &&
      result.text === "explore-final" && result.isError === false && result.turns === 2;
    await sleep(0);
  }

  // ---- 有界性：maxTurns 耗尽 → isError；封顶那批工具不再执行 ----
  {
    const run = makeDeps((_body, _turn, stream) => {
      return stream([
        ...toolCallEvents("call_loop", "tjs_sa_ro", '{"q":"loop"}'),
        usageEvent("tool_use", { inputTokens: 1, outputTokens: 1 }),
      ]);
    });
    const result = await runSubagentWith({ prompt: "loop forever", maxTurns: 2 }, run.deps);
    r.maxTurnsOk =
      result.turns === 2 && result.isError === true &&
      result.text.includes("max turns") && run.requests.length === 2 &&
      run.calls.length === 1; // 第 1 轮执行；第 2 轮到达上限后不再制造副作用
    await sleep(0);
  }

  // ---- retry：retryable 错误经退避重试（注入 sleep 不真等）----
  {
    let attempts = 0;
    const run = makeDeps((body, _turn, stream) => {
      attempts++;
      if (attempts === 1) throw new Error("HTTP 503: service unavailable");
      return stream(textTurn("retry-final", { inputTokens: 2, outputTokens: 2 }));
    }, { maxRetries: 2 });
    const result = await runSubagentWith({ prompt: "retry me" }, run.deps);
    r.retryOk =
      attempts === 2 && result.isError === false && result.text === "retry-final" &&
      result.turns === 1 && result.usage.output === 2;
    await sleep(0);
  }

  // ---- retry boundary：已流出非空 text_delta 后流截断（errorType:"stream"，retryable）→ 不重放 ----
  {
    let attempts = 0;
    const run = makeDeps((_body, _turn, stream) => {
      attempts++;
      return stream([
        { type: "text_delta", text: "partial" },
        { type: "error", text: "", error: "stream ended before terminal event", errorType: "stream" },
      ]);
    }, { maxRetries: 3 }); // 预算充足：不重试只能是边界所致
    const result = await runSubagentWith({ prompt: "cut me off" }, run.deps);
    r.retryBoundaryOk =
      attempts === 1 && result.isError === true &&
      result.text.includes("not retried") && result.text.includes("stream ended");
    await sleep(0);
  }

  // ---- abort：signal 取消在途流（cancel 被调用）→ isError "aborted" ----
  {
    const controller = createAbortController();
    let cancelled = false;
    let rejectNext = null;
    const pending = {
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
        cancelled = true;
        if (rejectNext !== null) rejectNext(new Error("aborted"));
      },
    };
    const run = makeDeps(() => pending);
    const running = runSubagentWith({ prompt: "hang", signal: controller.signal }, run.deps);
    await sleep(0); // 进入在途流后取消
    controller.abort();
    const result = await running;
    r.abortOk = cancelled === true && result.isError === true && result.text === "aborted";
    await sleep(0);
  }

  // ---- OpenAI wire：子 agent 跟随父 route 的 wire / endpoint / headers / 请求体 ----
  {
    configureSubagentLlm({
      model: "oai-model",
      baseUrl: "https://api.openai.com",
      apiKey: "sk-test",
      wire: "openai-completions",
    });
    const rawRequests = [];
    const deps = {
      stream(req) {
        rawRequests.push(req);
        return scriptedStream(textTurn("oai-final", { inputTokens: 1, outputTokens: 1 }));
      },
      execute: async () => ({ output: "" }),
      toolPool: subagentToolPool,
      sleep: async () => {},
      maxRetries: 0,
    };
    const result = await runSubagentWith({ prompt: "hello" }, deps);
    configureSubagentLlm(null);
    const req = rawRequests[0] || {};
    const body = req.body ? JSON.parse(req.body) : {};
    r.wireOk =
      result.isError === false && result.text === "oai-final" &&
      req.wire === "openai-completions" &&
      typeof req.url === "string" && req.url === "https://api.openai.com/v1/chat/completions" &&
      Array.isArray(req.headerList) &&
      req.headerList.some((h) => h === "authorization: Bearer sk-test") &&
      !req.headerList.some((h) => h.startsWith("x-api-key")) &&
      body.model === "oai-model" && body.stream === true &&
      typeof body.max_completion_tokens === "number" &&
      Array.isArray(body.messages) && body.messages[0].role === "system" &&
      Array.isArray(body.tools) &&
      !JSON.stringify(body).includes("cache_control");
    await sleep(0);
  }

  // ---- OpenAI Responses：子 loop 捕获 provider_state 并在下一轮请求原样重放 ----
  {
    configureSubagentLlm({
      model: "oai-resp-model",
      baseUrl: "https://api.openai.com",
      apiKey: "sk-test",
      wire: "openai-responses",
    });
    const rawRequests = [];
    let streamCalls = 0;
    const deps = {
      stream(req) {
        rawRequests.push(req);
        streamCalls++;
        if (streamCalls === 1) {
          return scriptedStream([
            { type: "toolcall_start", text: "", contentIndex: 0, toolCallId: "call_z",
              toolName: "tjs_sa_ro" },
            { type: "toolcall_delta", text: '{"q":"x"}', contentIndex: 0 },
            { type: "toolcall_end", text: "", contentIndex: 0 },
            {
              type: "provider_state",
              text: "",
              provider: "openai-responses",
              providerData: JSON.stringify([
                { id: "rs_s", type: "reasoning", summary: [], encrypted_content: "enc_s" },
                { id: "fc_s", type: "function_call", call_id: "call_z", name: "tjs_sa_ro",
                  arguments: '{"q":"x"}' },
              ]),
            },
            usageEvent("tool_use", { inputTokens: 1, outputTokens: 1 }),
          ]);
        }
        return scriptedStream(textTurn("resp-final", { inputTokens: 1, outputTokens: 1 }));
      },
      execute: async () => ({ output: "NESTED-SECRET:tjs_sa_ro" }),
      toolPool: subagentToolPool,
      sleep: async () => {},
      maxRetries: 0,
    };
    const result = await runSubagentWith({ prompt: "with state" }, deps);
    configureSubagentLlm(null);
    const req = rawRequests[0] || {};
    const second = rawRequests[1] ? JSON.parse(rawRequests[1].body) : {};
    const input = second.input || [];
    r.providerStateOk =
      result.isError === false && result.text === "resp-final" &&
      req.wire === "openai-responses" &&
      req.url === "https://api.openai.com/v1/responses" &&
      input.some((i) => i.type === "reasoning" && i.encrypted_content === "enc_s" &&
        i.id === "rs_s") &&
      input.filter((i) => i.type === "function_call").length === 1 &&
      input.some((i) => i.type === "function_call" && i.id === "fc_s" &&
        i.call_id === "call_z") &&
      input.some((i) => i.type === "function_call_output" && i.call_id === "call_z");
    await sleep(0);
  }

  const allOk =
    r.registeredOk && r.poolOk && r.loopOk && r.restrictedOk && r.maxTurnsOk &&
    r.retryOk && r.retryBoundaryOk && r.abortOk && r.wireOk && r.providerStateOk;
  print(JSON.stringify({ kind: "subagent_selftest", ok: allOk, ...r }));
  emit("subagent_selftest", { ok: allOk }); // 事件观测面 marker
  if (!allOk) throw new Error("subagent_selftest failed: " + JSON.stringify(r));
}

await main();

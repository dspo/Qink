// engine:llm 传输/生命周期自测（mock 端点经 --config baseUrl=...）：
//   - 连接复用：连续两次 chat() 到 keep-alive 端点走同一 TCP 连接（Python 侧按客户端端口断言）；
//   - cancel：流式中途 cancel() 毫秒级返回（Abort 命令）、之后 next() → done、不再吐出缓冲事件；
//   - timeoutMs：请求级硬超时生效；取消/超时后进程能干净退出；
//   - 双 next()：并发 next() 抛 TypeError（不泄漏 pending / 不挂住会话）；
//   - header CR/LF 注入与非法 URL scheme 在发起前被拒绝；
//   - 背压：快生产（> 1MiB）+ 慢消费（sleep）不丢事件、不挂死，且确实走了 PAUSE → RESume
//     （llm.stream_backpressure_events ≥ 1）；
//   - 禁重定向：302 归 HTTP 错误并附 Location 提示，鉴权头不跟随（Python 侧断言目标 0 请求）；
//   - 多流并发：burst(PAUSE)/cancel/两条完整流同时在飞互不干扰，StreamBegin/End 配平（进程及时退出）。
import { chat } from "engine:llm";
import { exit, now, print, sleep } from "engine:runtime";
import { metricsSnapshot } from "engine:obs";

const cfg = globalThis.__config || {};
const base = cfg.baseUrl || "";
const headers = ["content-type: application/json", "x-api-key: x", "anthropic-version: 2023-06-01"];

const r = { configOk: base !== "" };

// 连续两次请求各收齐完整事件（message_stop）；是否复用连接由 Python 侧看 TCP 端口。
async function reuseTest() {
  async function one() {
    let stop = false;
    let err = "";
    for await (const ev of chat({ url: base + "/simple", headerList: headers, body: "{}" })) {
      if (ev.type === "error") err += ev.error || "error";
      if (ev.type === "done") stop = true;
    }
    return stop && err === "";
  }
  const a = await one();
  const b = await one();
  r.reuseOk = a && b;
}

async function cancelTest() {
  const t0 = now();
  let got = 0;
  const stream = chat({ url: base + "/slow", headerList: headers, body: "{}" });
  for await (const ev of stream) {
    if (ev.type === "text_delta") {
      got++;
      stream.cancel();
    }
  }
  const elapsed = now() - t0;
  const extra = await stream.next();
  r.cancelGot = got;
  r.cancelElapsedMs = Math.round(elapsed);
  r.cancelOk = got === 1 && extra.done === true && elapsed < 1500;
}

async function timeoutTest() {
  const t0 = now();
  let err = "";
  try {
    for await (const ev of chat({ url: base + "/hang", headerList: headers, body: "{}", timeoutMs: 300 })) {
      if (ev.type === "error") throw new Error(ev.error || "error");
    }
  } catch (e) {
    err = String((e && e.message) || e);
  }
  const elapsed = now() - t0;
  r.timeoutErr = err;
  r.timeoutElapsedMs = Math.round(elapsed);
  r.timeoutOk = /timeout|timed out/i.test(err) && elapsed >= 150 && elapsed < 3000;
}

function validationTest() {
  let headerRejected = false;
  try {
    chat({ url: base + "/slow", headerList: ["x: a\r\ninjected: 1"], body: "{}" });
  } catch (e) {
    headerRejected = String((e && e.message) || e).indexOf("CR/LF") !== -1;
  }
  r.headerRejectOk = headerRejected;
  let urlRejected = false;
  try {
    chat({ url: "file:///etc/passwd", headerList: headers, body: "{}" });
  } catch (e) {
    urlRejected = String((e && e.message) || e).indexOf("http(s)") !== -1;
  }
  r.urlRejectOk = urlRejected;
}

async function doubleNextTest() {
  const t0 = now();
  const stream = chat({ url: base + "/hang", headerList: headers, body: "{}" });
  const p1 = stream.next(); // pending（/hang 不回包）
  let threw = false;
  try {
    await stream.next();
  } catch (e) {
    threw = String((e && e.message) || e).indexOf("pending") !== -1;
  }
  stream.cancel();
  try {
    await p1;
  } catch (e) {
    // cancel 后挂起 next reject "aborted"（预期）
  }
  const after = await stream.next();
  const elapsed = now() - t0;
  r.doubleNextElapsedMs = Math.round(elapsed);
  r.doubleNextOk = threw === true && after.done === true && elapsed < 1500;
}

async function burstTest() {
  const bpBefore = metricsSnapshot().counters["llm.stream_backpressure_events"] || 0;
  // 先起流、延迟 300ms 再消费：生产者把 events 灌满 256 帧后 loop 停拉 raw，剩余 ≥1MiB 必然把 raw
  // 推到上限 → WriteCb PAUSE（确定性钉住暂停/恢复路径，不依赖 curl 投递与 loop 排空的相对速度）。
  const stream = chat({ url: base + "/burst", headerList: headers, body: "{}" });
  await sleep(300);
  let count = 0;
  let err = "";
  try {
    for await (const ev of stream) {
      if (ev.type === "error") err += ev.error || "error";
      if (ev.type === "text_delta") {
        count++;
        if (count % 40 === 0) await sleep(2); // 慢消费者驱动背压
      }
    }
  } catch (e) {
    err = String((e && e.message) || e);
  }
  r.burstCount = count;
  r.burstErr = err;
  // 暂停/恢复式背压：raw 满 → WriteCb PAUSE 记一次 backpressure 事件；拉到低水位 Resume，不丢事件。
  r.burstBackpressureEvents =
    (metricsSnapshot().counters["llm.stream_backpressure_events"] || 0) - bpBefore;
  r.burstOk = count === 600 && err === "" && r.burstBackpressureEvents >= 1;
}

async function collectErrors(path) {
  const out = [];
  try {
    for await (const ev of chat({ url: base + path, headerList: headers, body: "{}" })) {
      if (ev.type === "error") out.push(ev);
    }
  } catch (e) {
    out.push({ type: "throw", error: String((e && e.message) || e) });
  }
  return out;
}

async function redirectTest() {
  const evs = await collectErrors("/redirect_other");
  const e = evs[0];
  r.redirectGot = e ? { errorType: e.errorType, httpStatus: e.httpStatus, error: e.error } : null;
  r.redirectOk =
    evs.length === 1 &&
    e.errorType === "http" &&
    e.httpStatus === 302 &&
    /redirect not followed/.test(e.error || "") &&
    /Location: http:\/\/127\.0\.0\.1:\d+\/stolen/.test(e.error || "");
}

async function terminalTest() {
  const truncated = await collectErrors("/truncated");
  r.truncatedOk =
    truncated.length === 1 &&
    truncated[0].errorType === "stream" &&
    /terminal/i.test(truncated[0].error || "");
  const json200 = await collectErrors("/json200");
  r.json200Ok = json200.length === 1 && json200[0].errorType === "stream";
}

async function structuredErrorTest() {
  const httpEvs = await collectErrors("/http429");
  const e = httpEvs[0];
  r.http429Ok =
    !!e &&
    e.errorType === "http" &&
    e.httpStatus === 429 &&
    e.retryAfterMs === 7000 &&
    e.requestId === "req_abc";
  r.http429Got = e
    ? {
        errorType: e.errorType,
        httpStatus: e.httpStatus,
        retryAfterMs: e.retryAfterMs,
        requestId: e.requestId,
      }
    : null;
  const provider = await collectErrors("/provider_error");
  r.providerErrorOk =
    provider.length === 1 &&
    provider[0].errorType === "provider" &&
    provider[0].error === "Overloaded";
  const protocol = await collectErrors("/bad_sse");
  r.protocolErrorOk = protocol.length === 1 && protocol[0].errorType === "protocol";

  // 错误响应体（errorBody）透传：JS 韧性层据此按 provider 业务码分类（不依赖文案）。
  const quota429 = await collectErrors("/http429_quota");
  const quota400 = await collectErrors("/http400_quota");
  const ctx400 = await collectErrors("/http400_ctx");
  const has = (evs, code) =>
    evs.length === 1 && typeof evs[0].errorBody === "string" && evs[0].errorBody.includes(code);
  r.errorBodyGot = {
    http429: e && typeof e.errorBody === "string" ? e.errorBody.slice(0, 120) : null,
    http429Quota: quota429[0] && typeof quota429[0].errorBody === "string" ? quota429[0].errorBody.slice(0, 120) : null,
    provider: provider[0] && typeof provider[0].errorBody === "string" ? provider[0].errorBody.slice(0, 120) : null,
  };
  r.errorBodyOk =
    e && typeof e.errorBody === "string" && e.errorBody.includes("rate_limit_exceeded") &&
    has(quota429, "insufficient_quota") && quota429[0].httpStatus === 429 &&
    has(quota400, "insufficient_quota") && quota400[0].httpStatus === 400 &&
    has(ctx400, "context_length_exceeded") && ctx400[0].httpStatus === 400 &&
    provider.length === 1 && typeof provider[0].errorBody === "string" &&
    provider[0].errorBody.includes("overloaded_error") &&
    // includeRaw 缺省关时 raw 仍不存在，但 errorBody 必须已在（不受门控）
    provider[0].raw === undefined;
}

async function rawGatingTest() {
  let rawOff = true;
  for await (const ev of chat({ url: base + "/simple", headerList: headers, body: "{}" })) {
    if (ev.raw !== undefined) rawOff = false;
  }
  let rawOn = false;
  for await (const ev of chat({ url: base + "/simple", headerList: headers, body: "{}", includeRaw: true })) {
    if (typeof ev.raw === "string" && ev.raw.length > 0) rawOn = true;
  }
  r.rawGatingOk = rawOff && rawOn;
}

// 多流同时在飞（单 curl 线程的核心命题，ADR I1/I2）：A 慢消费 burst（必 PAUSE→Resume）、B 中途
// cancel、C/D 两个 keep-alive 完整流，Promise.all 并发交错。断言各自结果与单流时一致、互不干扰；
// StreamBegin/End 配平由进程能及时退出证明（未配平则 keepalive ref 撑住 loop，Python 侧 wall 断言）。
async function concurrentTest() {
  const bpBefore = metricsSnapshot().counters["llm.stream_backpressure_events"] || 0;
  const t0 = now();
  const runBurst = async () => {
    const stream = chat({ url: base + "/burst", headerList: headers, body: "{}" });
    await sleep(300); // 让生产者先把 raw 推到上限（PAUSE），与其他流交错
    let n = 0;
    let err = "";
    try {
      for await (const ev of stream) {
        if (ev.type === "error") err += ev.error || "error";
        if (ev.type === "text_delta") {
          n++;
          if (n % 50 === 0) await sleep(2);
        }
      }
    } catch (e) {
      err = String((e && e.message) || e);
    }
    return { n, err };
  };
  const runCancel = async () => {
    const stream = chat({ url: base + "/slow", headerList: headers, body: "{}" });
    let got = 0;
    let tCancel = 0;
    for await (const ev of stream) {
      if (ev.type === "text_delta") {
        got++;
        // 此刻 burst 已被 PAUSE（socket 移出 poll）：若 WriteCb 退回阻塞式，curl 线程会卡在 burst
        // 的满队列上，cancel 被拖慢——在并发流暂停期间量 cancel→done 延迟，钉住 I2 的核心命题。
        await sleep(150);
        tCancel = now();
        stream.cancel();
      }
    }
    const cancelMs = Math.round(now() - tCancel);
    const extra = await stream.next();
    return { got, done: extra.done === true, cancelMs };
  };
  const runSimple = async () => {
    let done = false;
    let err = "";
    for await (const ev of chat({ url: base + "/simple", headerList: headers, body: "{}" })) {
      if (ev.type === "error") err += ev.error || "error";
      if (ev.type === "done") done = true;
    }
    return { done, err };
  };
  const [burst, cancel, s1, s2] = await Promise.all([runBurst(), runCancel(), runSimple(), runSimple()]);
  const elapsed = now() - t0;
  r.concurrent = {
    burstCount: burst.n,
    burstErr: burst.err,
    cancelGot: cancel.got,
    cancelDone: cancel.done,
    cancelMsWhileBurstPaused: cancel.cancelMs,
    simple1Ok: s1.done && s1.err === "",
    simple2Ok: s2.done && s2.err === "",
    elapsedMs: Math.round(elapsed),
  };
  r.concurrentBackpressureEvents =
    (metricsSnapshot().counters["llm.stream_backpressure_events"] || 0) - bpBefore;
  r.concurrentOk =
    burst.n === 600 && burst.err === "" && cancel.got === 1 && cancel.done && cancel.cancelMs < 500 &&
    s1.done && s1.err === "" && s2.done && s2.err === "" &&
    r.concurrentBackpressureEvents >= 1 && elapsed < 10000;
}

async function main() {
  await reuseTest(); // 最先：连接复用断言要求 /simple 的前两次请求连续
  await cancelTest();
  await timeoutTest();
  validationTest();
  await doubleNextTest();
  await burstTest();
  await terminalTest();
  await structuredErrorTest();
  await rawGatingTest();
  await redirectTest();
  await concurrentTest();
  const ok =
    r.configOk && r.reuseOk && r.cancelOk && r.timeoutOk && r.headerRejectOk && r.urlRejectOk &&
    r.doubleNextOk && r.burstOk && r.truncatedOk && r.json200Ok && r.http429Ok &&
    r.providerErrorOk && r.protocolErrorOk && r.rawGatingOk && r.redirectOk && r.concurrentOk &&
    r.errorBodyOk;
  print(JSON.stringify({ kind: "llmtransporttest", ...r, ok }));
  exit(ok ? 0 : 1);
}

try {
  await main();
} catch (e) {
  print(JSON.stringify({ kind: "llmtransporttest", ok: false, fatal: String(e) }));
  exit(1);
}
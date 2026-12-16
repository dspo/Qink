// engine:llm 传输/生命周期自测（mock 端点经 --config baseUrl=...）：
//   - cancel：流式中途 cancel() 快速返回、之后 next() → done、不再吐出缓冲事件；
//   - timeoutMs：请求级硬超时生效；取消/超时后进程能干净退出；
//   - 双 next()：并发 next() 抛 TypeError（不泄漏 pending / 不挂住会话）；
//   - header CR/LF 注入与非法 URL scheme 在发起前被拒绝；
//   - 背压：快生产 + 慢消费（sleep）不丢事件、不挂死（raw/events 有界队列 + 消费驱动）。
import { chat } from "engine:llm";
import { exit, now, print, sleep } from "engine:runtime";

const cfg = globalThis.__config || {};
const base = cfg.baseUrl || "";
const headers = ["content-type: application/json", "x-api-key: x", "anthropic-version: 2023-06-01"];

const r = { configOk: base !== "" };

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
  let count = 0;
  let err = "";
  try {
    for await (const ev of chat({ url: base + "/burst", headerList: headers, body: "{}" })) {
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
  r.burstOk = count === 300 && err === "";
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

async function main() {
  await cancelTest();
  await timeoutTest();
  validationTest();
  await doubleNextTest();
  await burstTest();
  await terminalTest();
  await structuredErrorTest();
  await rawGatingTest();
  const ok =
    r.configOk && r.cancelOk && r.timeoutOk && r.headerRejectOk && r.urlRejectOk &&
    r.doubleNextOk && r.burstOk && r.truncatedOk && r.json200Ok && r.http429Ok &&
    r.providerErrorOk && r.protocolErrorOk && r.rawGatingOk;
  print(JSON.stringify({ kind: "llmtransporttest", ...r, ok }));
  exit(ok ? 0 : 1);
}

try {
  await main();
} catch (e) {
  print(JSON.stringify({ kind: "llmtransporttest", ok: false, fatal: String(e) }));
  exit(1);
}
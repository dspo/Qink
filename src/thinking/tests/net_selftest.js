// engine:net focused 自测（M5-a）：fetch GET/POST（method/header/body 到达 mock）/
// 404 resolve（HTTP 状态码不抛错）/transport 错误可捕获；sse 原始帧（通用协议形状：
// 自定义 event 名 / 多行 data / 注释行忽略 / 缺省 event=message）+ 中途 break 秒级
// 关闭 + HTTP 404 reject。mock server 由 e2e_test.py 提供（GET /echo /sse + POST /echo），
// 地址经 `harness run --config mockBase=...` 注入 globalThis.__config。结果以
// {"kind":"netselftest",...} raw JSON 写 stdout（print）。
import { print } from "engine:runtime";
import { fetch, sse } from "engine:net";

async function main() {
  const r = { kind: "netselftest" };
  const base = globalThis.__config && globalThis.__config.mockBase;
  r.configOk = typeof base === "string" && base.startsWith("http://");
  if (!r.configOk) {
    print(JSON.stringify({ ...r, ok: false }));
    return;
  }

  // ---- fetch GET：status / 响应头 / echo 落地（query 归一到达）----
  const g = await fetch({ url: base + "/echo?x=1&y=%2F" });
  const gbody = JSON.parse(g.body);
  r.getStatus = g.status === 200;
  r.getContentType = g.headers["content-type"] === "application/json";
  r.getMethod = gbody.method === "GET";
  r.getQuery = gbody.x === "1" && gbody.y === "/";

  // ---- fetch POST：method + 自定义 header + body 到达 ----
  const p = await fetch({
    url: base + "/echo",
    method: "POST",
    headers: ["Content-Type: application/json", "X-M5-Cap: cap-test"],
    body: '{"k":"v"}',
  });
  const pbody = JSON.parse(p.body);
  r.postStatus = p.status === 200;
  r.postBody = pbody.body === '{"k":"v"}';
  r.postHeader = pbody.headers["x-m5-cap"] === "cap-test";

  // ---- HTTP 404：resolve（错误面判定交业务），不 reject ----
  const nf = await fetch({ url: base + "/definitely-missing" });
  r.notFoundResolved = nf.status === 404 && typeof nf.body === "string";

  // ---- transport 错误：可捕获（连接拒绝端口）----
  let transportCaught = false;
  try {
    await fetch({ url: "http://127.0.0.1:1/unreachable" });
  } catch {
    transportCaught = true;
  }
  r.transportErrCatchable = transportCaught;

  // ---- sse 原始帧：无 provider 协议语义，帧形状保真 ----
  // mock 剧本：注释行(":ping") + [alpha,"1"] + 缺省 event 多行 data("line1\nline2")
  //   + [tick,"t0"]（n=3 → 恰 3 帧）
  const frames = [];
  for await (const f of sse({ url: base + "/sse?n=3" })) frames.push(f);
  r.sseCount = frames.length === 3;
  r.sseCustomEvent = frames[0] !== undefined && frames[0].event === "alpha" && frames[0].data === "1";
  r.sseDefaultEventMultiline =
    frames[1] !== undefined && frames[1].event === "message" && frames[1].data === "line1\nline2";
  r.sseTail = frames[2] !== undefined && frames[2].event === "tick" && frames[2].data === "t0";

  // ---- sse HTTP 404：in-flight next() reject 可捕获 ----
  let sseHttpCaught = false;
  try {
    for await (const f of sse({ url: base + "/definitely-missing" })) void f;
  } catch {
    sseHttpCaught = true;
  }
  r.sseHttpErrCatchable = sseHttpCaught;

  // ---- sse cancel：中途 break → return() 断 TCP，进程不悬挂（秒级收尾）----
  const t0 = Date.now();
  let broke = false;
  for await (const f of sse({ url: base + "/sse?n=200&slow=1" })) {
    broke = f.event === "alpha";
    if (broke) break;
  }
  r.sseCancelFast = broke && Date.now() - t0 < 5000;

  const ok =
    r.configOk && r.getStatus && r.getContentType && r.getMethod && r.getQuery &&
    r.postStatus && r.postBody && r.postHeader && r.notFoundResolved &&
    r.transportErrCatchable && r.sseCount && r.sseCustomEvent &&
    r.sseDefaultEventMultiline && r.sseTail && r.sseHttpErrCatchable && r.sseCancelFast;
  print(JSON.stringify({ ...r, ok }));
}

main();

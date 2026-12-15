#!/usr/bin/env bun
// 浏览器边的开发夹具：在普通浏览器的 Vite dev server 下扮演 Qt 宿主——
// 频道面的懒启动、hello 握手与版本校验、channel.open、路由信封，加上
// 「open 之前到达的页面命令先排队」。后端用仓库已有的脚本化测试后端
// script/scripted-pi-harness.mjs（相对仓库根解析），进程跨 WebSocket
// 连接保活；页面重载＝新连接再 bind 一遍，open 幂等，脚本化后端会重放
// 在途一轮的事件行并重发未决界面请求——与「隐藏 sheet 再切回」同流程。
//
// 线协议 v3：帧 = 地址 + 空格 + 负载，地址就是频道地址（Pi 的会话 id），没有
// /sessions/ 前缀；公共频道（Pi 的 default 会话）写法是前导空格 ` {…}`；hello 走
// /process，channel.open 与 channel.state 通知走 /host。
//
// 启动：bun run dev:harness（pi-app 目录），监听 127.0.0.1:5179，
// 端口可用环境变量 STEER_DEV_HARNESS_PORT 覆盖。
//
// WS 线协议（JSON 文本帧）：
//   页面 → 服务端  {"op":"bind","sessionId":"…","cwd":"…"}
//                  {"op":"send","line":"<一条纯 Pi JSON 行>"}
//                  {"op":"reset"}
//   服务端 → 页面  {"op":"ready"}
//                  {"op":"line","line":"<一条纯 Pi JSON 行>"}   （页面看不见路由信封）
//                  {"op":"openFailed","reason":"…"}
//                  {"op":"backendExited","exitCode":<数字>}     （-1 启动失败）
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.STEER_DEV_HARNESS_PORT) || 5179;
const HOSTNAME = "127.0.0.1";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HARNESS_SCRIPT = path.join(REPO_ROOT, "script", "scripted-pi-harness.mjs");
/** 与 contracts/src/frame.ts 的 PROTOCOL_VERSION、后端脚本的值一致（3 = 频道化：地址即频道地址，频道 op 走 /host） */
const EXPECTED_PROTOCOL_VERSION = 3;
const PROCESS_ROUTE = "/process";
const HOST_ROUTE = "/host";

// ── 后端状态（跨连接保活）───────────────────────────────────────────

let proc = null;
let stdoutBuf = "";
/** hello 应答之后要 open 的会话（宿主：绑定即写 hello → 应答 → 写 open） */
let wantBind = null;
let openRequested = false;
/** open 应答 ok 之前到达的页面命令（宿主的 m_outQueue） */
let outQueue = [];
/** open ok 之后就绪；hello→open 握手期间为假，页面命令排队 */
let ready = false;
/** 当前绑定的页面 socket（一次一个；新 bind 顶掉旧的） */
let bound = null;

function log(...args) {
  console.error("[dev-harness]", ...args);
}

function sendTo(ws, payload) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(payload));
}

function sendPage(payload) {
  sendTo(bound, payload);
}

/** 宿主的写出口：一帧「地址 + 空格 + JSON」写进后端 stdin */
function writeProc(frame) {
  if (!proc || !proc.stdin.writable) return;
  proc.stdin.write(frame.endsWith("\n") ? frame : `${frame}\n`);
}

/** 向一个频道地址写一条页面信纸；地址为空即公共频道（前导空格，Pi 的 default 会话） */
function writeChannel(address, line) {
  writeProc(`${address} ${line}`);
}

/** 懒启动：只在需要时拉起，透传 STEER_SCRIPT_* 环境变量，日志走本进程 stderr */
function spawnBackend() {
  // 旧进程被 kill 后 exit 事件可能晚到：proc 还挂着死对象时也要拉新的
  if (proc && !proc.killed && proc.exitCode === null) return;
  log("拉起后端：node", HARNESS_SCRIPT);
  const p = spawn(process.execPath, [HARNESS_SCRIPT], { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  // 主动关停标记挂在进程对象上：旧进程的 exit 晚到时不能清掉新进程的状态
  p.steerKilling = false;
  proc = p;
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let index;
    while ((index = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, index);
      stdoutBuf = stdoutBuf.slice(index + 1);
      if (line.length > 0) handleBackendLine(line);
    }
  });
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => process.stderr.write(chunk));
  p.on("error", (error) => {
    log("后端启动失败：", error.message);
    if (proc === p) cleanupProc();
    sendPage({ op: "backendExited", exitCode: -1 });
  });
  p.on("exit", (code, signal) => {
    // 晚到的旧进程 exit：当前 proc 已换人，不动它的状态
    if (proc !== p) return;
    // 宿主的约定：0 是空闲回收，大于 0 是退出码或信号号，-1 是启动失败
    const exitCode = code ?? (signal ? 1 : -1);
    const intentional = p.steerKilling;
    cleanupProc();
    if (intentional) return;
    log(`后端退出（exitCode ${exitCode}）`);
    sendPage({ op: "backendExited", exitCode });
  });
}

/** 清掉后端状态（proc 引用、行缓冲、握手状态）；由 exit 事件共用，wantBind 归 bind/reset 管 */
function cleanupProc() {
  proc = null;
  stdoutBuf = "";
  openRequested = false;
  outQueue = [];
  ready = false;
}

function killBackend() {
  if (!proc) return;
  proc.steerKilling = true;
  proc.kill("SIGKILL");
}

/** {"op":"bind"}：绑定会话——写 hello，等应答后写 channel.open（都幂等，重载即重走一遍） */
function bind(ws, sessionId, cwd) {
  bound = ws;
  wantBind = { sessionId, cwd };
  openRequested = false;
  ready = false;
  spawnBackend();
  if (proc) writeProc(`${PROCESS_ROUTE} ${JSON.stringify({ op: "hello" })}`);
}

/** {"op":"reset"}：关停后端、清空状态（换一个干净的后端；下次 bind/命令再拉起） */
function resetBackend() {
  log("reset：关停后端、清空状态");
  wantBind = null;
  openRequested = false;
  ready = false;
  outQueue = [];
  killBackend();
}

/** {"op":"send"}：就绪则按绑定的频道地址写成数据帧（地址就是会话 id）；未就绪先排队
 * （宿主如此）；进程不在则懒启动（宿主的 ensureProcess：下一条命令把进程拉起来） */
function pageSend(ws, line) {
  if (!ws.data.sessionId && ws.data.sessionId !== "") {
    log("未 bind 就 send，丢弃");
    return;
  }
  if (!proc) {
    // reset 之后命令也能把后端拉起来（对齐宿主的懒启动）
    wantBind = { sessionId: ws.data.sessionId, cwd: ws.data.cwd ?? "/tmp" };
    openRequested = false;
    spawnBackend();
    if (proc) writeProc(`${PROCESS_ROUTE} ${JSON.stringify({ op: "hello" })}`);
  }
  if (ready) writeChannel(ws.data.sessionId, line);
  else {
    log("open 未就绪，排队一条页面命令");
    outQueue.push(line);
  }
}

/** 后端 stdout 的一行：按第一个空格切「地址 + 信纸」（与 contracts 的 parseFrame 一致；无空格整帧地址为 ""） */
function handleBackendLine(line) {
  const spaceIndex = line.indexOf(" ");
  const address = spaceIndex === -1 ? "" : line.slice(0, spaceIndex);
  const letter = spaceIndex === -1 ? line : line.slice(spaceIndex + 1);

  if (address === PROCESS_ROUTE) {
    let message;
    try {
      message = JSON.parse(letter);
    } catch {
      log("控制行不是 JSON：", letter.slice(0, 120));
      return;
    }
    if (message.op === "hello") {
      if (message.protocolVersion !== EXPECTED_PROTOCOL_VERSION) {
        // 宿主：握手失败关停后端，经桥的 openFailed 通知页面
        const reason = `协议版本不符：后端 ${message.protocolVersion}，期望 ${EXPECTED_PROTOCOL_VERSION}`;
        log(reason, "：关停后端");
        killBackend();
        sendPage({ op: "openFailed", reason });
        return;
      }
      if (wantBind && !openRequested) {
        openRequested = true;
        // 频道 op 走 /host：地址就是会话 id，cwd 归应用参数
        writeProc(`${HOST_ROUTE} ${JSON.stringify({ op: "channel.open", address: wantBind.sessionId, params: { cwd: wantBind.cwd } })}`);
      }
      return;
    }
    return; // 其余控制行由服务端消费
  }

  if (address === HOST_ROUTE) {
    let message;
    try {
      message = JSON.parse(letter);
    } catch {
      log("宿主行不是 JSON：", letter.slice(0, 120));
      return;
    }
    // 装载各阶段（协议 §4.2）：channel.state state "loading" 的 data.boot 转发给页面
    // （op:"bootProgress"），页面画加载播报；唤醒重附着的进度照发——转录已就绪的
    // 页面无处渲染它，自然静默。运行态（data.live）的页面消费面随 pi-app 的 v3 改造
    // 接上，dev 夹具先不转发
    if (message.op === "channel.state") {
      // 只认 loading 活态（与真桥 host.ts 同口径：运行态随行的保留 boot 不是新阶段）
      if (message.state === "loading" && message.data?.boot) sendPage({ op: "bootProgress", state: message.data.boot });
      return;
    }
    if (message.op === "channel.open") {
      if (message.ok === true) {
        ready = true;
        const queued = outQueue;
        outQueue = [];
        // ready 同时是「会话就绪」：页面据此放行排队信纸。**不等于清播报**：
        // 宿主的 bootState 保留现值（open 成功不清），dev 照此保留，「事实跨重连
        // 保留」的横幅行为才在 dev 里看得到
        sendPage({ op: "ready" });
        for (const pending of queued) writeChannel(wantBind.sessionId, pending);
      } else {
        // open 失败（宿主路由的应答归宿主，不投信纸）：经 openFailed 转告页面；
        // 重试就是重发命令——重新 bind 会再走一遍 hello/open
        sendPage({ op: "openFailed", reason: String(message.error ?? "open 失败") });
      }
      return;
    }
    return; // channel.close / channel.state 运行态由服务端消费
  }

  // 数据面：地址就是会话 id（空地址 = 公共频道 → default 会话）；信纸原样交给页面
  // （页面不该看见路由信封）；只投当前绑定中的会话
  const id = address.length > 0 ? address : "default";
  if (wantBind && id === wantBind.sessionId) sendPage({ op: "line", line: letter });
  else log(`忽略未绑定会话 ${id} 的信纸`);
}

// ── WebSocket 服务 ─────────────────────────────────────────────────

const server = Bun.serve({
  port: PORT,
  hostname: HOSTNAME,
  fetch(request, server) {
    if (server.upgrade(request, { data: { sessionId: null, cwd: null } })) return;
    return new Response(`pi-app dev harness：这是 WebSocket 服务（ws://${HOSTNAME}:${PORT}），先运行 bun run dev:harness，再开 Vite dev server。\n`);
  },
  websocket: {
    message(ws, raw) {
      let message;
      try {
        message = JSON.parse(typeof raw === "string" ? raw : String(raw));
      } catch {
        log("页面帧不是 JSON，丢弃");
        return;
      }
      switch (message?.op) {
        case "bind": {
          // sessionId 允许空串（公共频道 → default 会话）：?? 只补 undefined/null
          const sessionId = String(message.sessionId ?? "dev-session");
          const cwd = String(message.cwd ?? "/tmp");
          ws.data.sessionId = sessionId;
          ws.data.cwd = cwd;
          log(`bind：address ${sessionId || "(公共频道)"}，cwd ${cwd}`);
          bind(ws, sessionId, cwd);
          return;
        }
        case "send":
          pageSend(ws, String(message.line ?? ""));
          return;
        case "reset":
          resetBackend();
          return;
        default:
          log("未知 op：", String(message?.op));
      }
    },
    close(ws) {
      if (bound === ws) {
        bound = null;
        log("页面断开（后端进程保活，重载页面即重新 bind）");
      }
    },
  },
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    log(`收到 ${signal}，关停后端并退出`);
    killBackend();
    server.stop(true);
    process.exit(0);
  });
}
process.on("exit", () => killBackend());

log(`开发夹具就绪：ws://${HOSTNAME}:${server.port}`);
log(`后端脚本：${HARNESS_SCRIPT}`);
log("页面侧：Vite dev server 里打开 pi-app（?session= 与 ?cwd= 可定制），先跑本夹具再开页面。");

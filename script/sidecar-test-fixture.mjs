#!/usr/bin/env node
// SidecarRuntime 的最小假 sidecar（sidecar_runtime_test 与 shell_plugin_test 共用
// 夹具，仅依赖 Node 内置模块；与 stub-pi-harness.mjs 无关，不改现有桩）。帧体同款
// 「路由 + 空格 + 负载」，分帧按 FIXTURE_FRAMING 选（缺省换行；length-prefix = 4
// 字节大端无符号长度 + 帧体，两种模式的宿主行为对齐 SidecarFraming）。路由词汇是夹具
// 自己的：
//   - 控制路由 /ctl：hello 应答（版本可经 FIXTURE_PROTOCOL_VERSION 改写）、
//     ping→pong、crash（自杀 SIGSEGV）、huge/halfhuge（超限分帧探针）、
//     splitframe/bigsplit（一帧拆两次写：跨读重组 / 超长帧丢弃不失步探针）、
//     stderrflood、hang（忽略 stdin 关闭 + 派生孙进程）、envreport、nospace、
//     badcontrol、badhost、unknownroute、reporthost（把 payload 原样作为 /host
//     行发回，测试侧探针：任意 /host 行）；
//   - 宿主路由 /host：echo op 应答 {"op":"echo","ok":true}（原负载字段一并带回）；
//     channel.open（qink-plugin-shell 的频道建立 op）应答
//     {"op":"channel.open","ok":true,"address":…}，FIXTURE_CHANNEL_OPEN_FAIL=1 时
//     回 ok:false,error:"fixture"；channel.close 应答 {"op":"channel.close","ok":true,
//     "address":…} 之前**先向该地址补发一帧**（模拟关闭前已在途的帧：等待 ack 期间宿主
//     应照常投递给该频道）；FIXTURE_CLOSE_EXIT=1 时 channel.close 不回 ack 直接
//     process.exit(3)（close 等待期间进程退出的探针：宿主应先 exited 再 closed 收口）；
//     channel.close 记 stderr 时 params 非空则逐键附在后面（如 graceMs=5）；
//   - 频道数据帧的负载是 {"reportState":{…}} 时：把 reportState 的内容作为 /host
//     channel.state 发回（address = 该频道；data/summary/lastActiveAt 按需带，模拟
//     sidecar 的可缺省字段）——宿主数据面没有通往 /ctl 的入口（公共频道帧体带空
//     地址前缀），状态报告探针只能从频道侧发起；{"reportHost":{…}} 把整条对象原样
//     作为 /host 行发回（补一条迟到/多余的应答的探针）；
//   - 启动时把 STEER_STATE_DIR 打到 stderr（[fixture-state-dir] <值>，宿主侧经
//     stderrTail 判注入）；
//   - 每次 channel.open/close 都记 stderr（宿主侧经 stderrTail 计数，判
//     getChannel 不重发 open）；
//   - 数据路由 /data：原样回显负载 JSON；地址为空（公共频道）、以 /bin/ 开头、或不以
//     / 开头（频道地址，如 uuid）的帧：帧体逐字节原样回显到同一地址（二进制 / 含
//     \n 负载的判据，任何分帧都适用）；
//   - 首条收到的帧体打到 stderr（hello 必须是第一帧的判据）；
//   - stdin 结束即退出码 0（hang 模式除外）。
import { spawn } from "node:child_process";

const framing = process.env.FIXTURE_FRAMING === "length-prefix" ? "length-prefix" : "newline";
const HEADER_BYTES = 4;

let buf = Buffer.alloc(0);
let firstFrame = null;
let hangMode = false;
// stdin 按 raw Buffer 收：二进制负载（NUL / 非法 UTF-8）经 utf8 字符串会被改写

// 一帧的字节形态（含分帧标记）。body 可为 string 或 Buffer（二进制必须走 Buffer）
function framed(body) {
  const b = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  if (framing === "length-prefix") {
    const head = Buffer.alloc(HEADER_BYTES);
    head.writeUInt32BE(b.length, 0);
    return Buffer.concat([head, b]);
  }
  return Buffer.concat([b, Buffer.from("\n")]);
}
function writeFrame(body) {
  process.stdout.write(framed(body));
}
// 一帧拆两次写：先写整帧字节的前 cut 字节，30ms 后补余部（宿主须跨读重组）
function writeFrameSplit(body, cut, after) {
  const bytes = framed(body);
  process.stdout.write(bytes.subarray(0, cut));
  setTimeout(() => {
    process.stdout.write(bytes.subarray(cut));
    after?.();
  }, 30);
}
// 拆写点从帧头之后起算（换行分帧无帧头）
const headLen = framing === "length-prefix" ? HEADER_BYTES : 0;
function emit(route, payload) {
  writeFrame(`${route} ${JSON.stringify(payload)}`);
}
function log(...parts) {
  process.stderr.write("[fixture] " + parts.join(" ") + "\n");
}

function handle(route, paper) {
  let msg;
  try {
    msg = JSON.parse(paper);
  } catch {
    log("bad json:", paper);
    return;
  }
  if (route === "/ctl") {
    switch (msg.op) {
      case "hello":
        emit(route, {
          op: "hello",
          ok: true,
          piVersion: "fixture-1.0",
          protocolVersion: Number(process.env.FIXTURE_PROTOCOL_VERSION) || 7,
        });
        return;
      case "ping":
        emit(route, { op: "pong", ok: true });
        return;
      case "crash":
        // 崩溃退出：exitCode 应为信号号（SIGSEGV=11，Qt 实测语义）
        process.kill(process.pid, "SIGSEGV");
        return;
      case "huge":
        // 完整超限行 + 紧随的正常行：宿主只应丢大行，正常行照常分发
        emit("/data", { marker: "huge", pad: "x".repeat(4096) });
        emit("/data", { marker: "after-huge" });
        return;
      case "halfhuge": {
        // 半帧超限：先写远超上限的半帧（无分帧尾），30ms 后补余部，再发正常
        // 帧——宿主应丢到帧边界为止且不失步
        const bytes = framed("/data " + "y".repeat(600) + "z".repeat(10));
        const cut = headLen + "/data ".length + 600;
        process.stdout.write(bytes.subarray(0, cut));
        setTimeout(() => {
          process.stdout.write(bytes.subarray(cut));
          emit("/data", { marker: "after-half" });
        }, 30);
        return;
      }
      case "splitframe":
        // 一帧拆两次写（帧头 / 帧体前段先到，余部后到）：宿主须跨读重组
        writeFrameSplit("/bin/split written in two parts\nwith a newline", headLen + 12);
        return;
      case "bigsplit":
        // 超长帧（2 KiB 负载）拆两次写、随后紧跟正常帧：宿主应丢整帧且不失步
        writeFrameSplit("/bin/big " + "x".repeat(2048), headLen + 1000, () =>
          emit("/bin/after", { ok: true }),
        );
        return;
      case "stderrflood":
        for (let i = 0; i < 250; i++) log(`flood-${i}`);
        emit(route, { op: "flooded", ok: true });
        return;
      case "hang":
        // 忽略 stdin 关闭（stop 宽限到点杀进程组的探针）；派生**同进程组**的
        // 孙进程（不 detached）——只杀父进程会留残留，杀进程组才连它一起收掉
        hangMode = true;
        // 持一个 ref 定时器：stdin 结束后事件循环不空转退出，stop 的宽限
        // 必然到点（否则进程自己退了，杀进程组路径测不到）
        setTimeout(() => {}, 60000);
        {
          const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
            stdio: "ignore",
          });
          child.unref();
          log(`grandchild=${child.pid}`);
        }
        emit(route, { op: "hanging", ok: true });
        return;
      case "envreport":
        for (const k of ["STEER_SIDECAR_HOSTKEY", "STEER_SIDECAR_APPKEY"])
          process.stderr.write(`[fixture-env] ${k}=${process.env[k]}\n`);
        log(`cwd=${process.cwd()}`);
        log(`argv=${JSON.stringify(process.argv.slice(1))}`);
        emit(route, { op: "reported", ok: true });
        return;
      case "nospace":
        // 无空格帧：宿主应发 address="" payload=整帧
        writeFrame("bareline");
        return;
      case "badcontrol":
        // 控制路由非 JSON：宿主告警丢弃，管道不失步
        writeFrame("/ctl not-json-at-all");
        return;
      case "badhost":
        // 宿主路由非 JSON：宿主告警丢弃，管道不失步
        writeFrame("/host not-json-at-all");
        return;
      case "unknownroute":
        // 未知路由：数据面盲转发（address/payload 切分归通用层，兜底归应用）
        emit("/other", { marker: "unknown-route" });
        return;
      case "reporthost":
        // 把 payload 原样作为 /host 行发回（测试侧探针：sidecar → 宿主任意 /host 行）
        emit("/host", msg.payload ?? {});
        return;
      default:
        emit(route, { op: msg.op ?? "", ok: false, error: "fixture: unknown op" });
        return;
    }
  }
  if (route === "/host") {
    // 宿主路由（docs/subapp-framework.md §5.2 框架路由）：echo 应答 ok:true，
    // 原负载字段一并带回（宿主 hostLine 的 JSON 解析判据）
    if (msg.op === "echo") {
      emit(route, { ...msg, ok: true });
      return;
    }
    // qink-plugin-shell 的频道 op（简报 §2）：建立应答回到同一 /host，address 原样带回
    if (msg.op === "channel.open") {
      log(`channel.open address=${msg.address} params=${JSON.stringify(msg.params ?? {})}`);
      if (process.env.FIXTURE_CHANNEL_OPEN_FAIL === "1") {
        emit(route, { op: "channel.open", ok: false, address: msg.address, error: "fixture" });
        return;
      }
      emit(route, { op: "channel.open", ok: true, address: msg.address });
      return;
    }
    if (msg.op === "channel.close") {
      const params = msg.params ?? {};
      log(`channel.close address=${msg.address}${Object.keys(params).map((k) => ` ${k}=${JSON.stringify(params[k])}`).join("")}`);
      if (process.env.FIXTURE_CLOSE_EXIT === "1") {
        // close 等待期间进程退出：不回 ack，直接退
        log("exiting on channel.close (FIXTURE_CLOSE_EXIT)");
        process.exit(3);
      }
      // 关闭前已在途的一帧：先于 ack 写出（同一 stdout 缓冲，宿主按序读到），宿主侧
      // 频道等 ack 期间尚未注销，应照常投递给该频道
      writeFrame(`${msg.address} {"late":"frame-after-close"}`);
      emit(route, { op: "channel.close", ok: true, address: msg.address });
      return;
    }
    emit(route, { op: msg.op ?? "", ok: false, error: "fixture: unknown op" });
    return;
  }
  if (route === "/data") {
    emit("/data", { echo: msg });
    return;
  }
  log("unknown route:", route);
}

function dispatchFrame(body) {
  if (firstFrame === null) {
    firstFrame = body;
    log(`first=${body.toString("utf8")}`);
  }
  const sp = body.indexOf(0x20);
  const route = (sp < 0 ? body : body.subarray(0, sp)).toString("utf8");
  const paper = sp < 0 ? "" : body.subarray(sp + 1).toString("utf8");
  if (route === "" || route.startsWith("/bin/") || !route.startsWith("/")) {
    // 回显：公共频道（地址为空，帧体以空格开头）、/bin/* 地址、频道地址（不以 /
    // 开头，如 uuid）——整个帧体逐字节回到同一地址（不经字符串，保住 NUL /
    // 非法 UTF-8 / \n）。例外：频道地址 + {"reportState":{…}} 是测试侧请求的状态
    // 报告（宿主的数据面没有通往 /ctl 的入口：公共频道帧体带空地址前缀），夹具把
    // reportState 的内容作为 /host channel.state 发回（地址 = 该频道）
    if (sp > 0 && !route.startsWith("/") && sp < body.length && body[sp + 1] === 0x7b /* '{' */) {
      try {
        const paper = JSON.parse(body.subarray(sp + 1).toString("utf8"));
        if (paper && typeof paper === "object" && paper.reportState) {
          writeFrame(`/host ${JSON.stringify({ op: "channel.state", address: route, ...paper.reportState })}`);
          return;
        }
        // reportHost：把整条对象原样作为 /host 行发回（测试侧探针：例如对非关闭中的
        // 频道补一条迟到的 channel.close ack，验证宿主忽略它）
        if (paper && typeof paper === "object" && paper.reportHost) {
          writeFrame(`/host ${JSON.stringify(paper.reportHost)}`);
          return;
        }
      } catch {
        // 不是 JSON：落回回显
      }
    }
    writeFrame(body);
    return;
  }
  handle(route, paper);
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    let body;
    if (framing === "length-prefix") {
      if (buf.length < HEADER_BYTES) return;
      const len = buf.readUInt32BE(0);
      if (buf.length < HEADER_BYTES + len) return; // 帧体未到齐
      body = buf.subarray(HEADER_BYTES, HEADER_BYTES + len);
      buf = buf.subarray(HEADER_BYTES + len);
    } else {
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return;
      let end = nl;
      if (end > 0 && buf[end - 1] === 0x0d) end -= 1; // 容忍 CRLF
      body = buf.subarray(0, end);
      buf = buf.subarray(nl + 1);
    }
    if (body.length === 0) continue;
    dispatchFrame(body);
  }
});

process.stdin.on("end", () => {
  if (hangMode) {
    log("stdin ended but hanging (stop must kill the group)");
    return;
  }
  log("stdin ended, exiting");
  process.exit(0);
});

log("fixture ready, pid:", process.pid, "framing:", framing);
// 宿主注入的 STEER_STATE_DIR（宿主状态根，随每次冷启重算）：宿主侧经 stderrTail 判
if (process.env.STEER_STATE_DIR !== undefined)
  process.stderr.write(`[fixture-state-dir] ${process.env.STEER_STATE_DIR}\n`);

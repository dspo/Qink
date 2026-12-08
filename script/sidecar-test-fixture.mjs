#!/usr/bin/env node
// SidecarRuntime 的最小假 sidecar（sidecar_runtime_test 专用夹具，仅依赖 Node
// 内置模块；与 stub-pi-harness.mjs 无关，不改现有桩）。线协议同款「路由 + 空格
// + JSON」一行一帧，但路由词汇是夹具自己的：
//   - 控制路由 /ctl：hello 应答（版本可经 FIXTURE_PROTOCOL_VERSION 改写）、
//     ping→pong、crash（自杀 SIGSEGV）、huge/halfhuge（超限分帧探针）、
//     stderrflood、hang（忽略 stdin 关闭 + 派生孙进程）、envreport、nospace、
//     badcontrol、unknownroute；
//   - 数据路由 /data：原样回显负载（就绪前排队按序写出的判据）；
//   - 首条收到的 stdin 行打到 stderr（hello 必须是第一行的判据）；
//   - stdin 结束即退出码 0（hang 模式除外）。
import { spawn } from "node:child_process";

let buf = "";
let firstLine = null;
let hangMode = false;
process.stdin.setEncoding("utf8");

function emit(route, payload) {
  process.stdout.write(`${route} ${JSON.stringify(payload)}\n`);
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
      case "halfhuge":
        // 半行超限：先写远超上限的半行（无换行），30ms 后补余部与换行，
        // 再发正常行——宿主应丢到换行为止且不失步
        process.stdout.write("/data " + "y".repeat(600));
        setTimeout(() => {
          process.stdout.write("z".repeat(10) + "\n");
          emit("/data", { marker: "after-half" });
        }, 30);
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
        // 无空格行：宿主应发 route="" letter=整行
        process.stdout.write("bareline\n");
        return;
      case "badcontrol":
        // 控制路由非 JSON：宿主告警丢弃，管道不失步
        process.stdout.write("/ctl not-json-at-all\n");
        return;
      case "unknownroute":
        // 未知路由：数据面盲转发（route/letter 切分归通用层，兜底归应用）
        emit("/other", { marker: "unknown-route" });
        return;
      default:
        emit(route, { op: msg.op ?? "", ok: false, error: "fixture: unknown op" });
        return;
    }
  }
  if (route === "/data") {
    emit("/data", { echo: msg });
    return;
  }
  log("unknown route:", route);
}

process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).replace(/\r$/, "");
    buf = buf.slice(nl + 1);
    if (!line) continue;
    if (firstLine === null) {
      firstLine = line;
      log(`first=${line}`);
    }
    const sp = line.indexOf(" ");
    const route = sp < 0 ? line : line.slice(0, sp);
    const paper = sp < 0 ? "" : line.slice(sp + 1);
    handle(route, paper);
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

log("fixture ready, pid:", process.pid);
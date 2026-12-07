#!/usr/bin/env node
// pi-harness 的测试桩（仅依赖 Node 内置模块，Pi sidecar 未就绪时自检/联调用）。
// 按线协议（docs/pi-harness-protocol.md）工作：
//   - 一行一帧，UTF-8，「路由 + 空格 + JSON」；日志走 stderr；stdout 只有协议；
//   - 控制路由 /process：应答 hello / open / close；
//   - 会话路由 /sessions/<id>：回一条 Pi 形状的成功应答（原样带回信纸里的
//     id 与 type；页面自己发的读取命令回一个空的就绪会话，见 stubData），
//     并额外发一条带前缀的事件行；
//   - 收到信纸 {"type":"_stub_unknown_route"} 时故意发一条 /sessions/nope 的行，
//     用于验证宿主对未知 id 的行只告警丢弃、不失步；
//   - stdin 结束即退出码 0。
let buf = "";
// 已 open 过的会话 id：命中活会话的幂等 open 不重发 progress（协议 §4.2，
// 与真实 mux 同语义）；close 后移除——再 open 是真重附着，progress 照发
const openedIds = new Set();
process.stdin.setEncoding("utf8");

function emit(route, payload) {
  process.stdout.write(`${route} ${JSON.stringify(payload)}\n`);
}

// 宿主注入的环境观察点（自检用），一行一个：PATH、代理变量名、后端读的两个目录键、
// XDG_RUNTIME_DIR，再加上夹具变量 STEER_FIXTURE_*。只打这些名字——继承来的真实
// 环境里可能有凭据，不进日志
function reportEnv() {
  const names = [
    "PATH",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "PI_CODING_AGENT_DIR",
    "STEER_STATE_DIR",
    "XDG_RUNTIME_DIR",
  ];
  const line = (k) => process.stderr.write(`[stub-env] ${k}=${process.env[k]}\n`);
  for (const k of names) {
    if (process.env[k] !== undefined) line(k);
  }
  for (const k of Object.keys(process.env)) {
    if (!names.includes(k) && k.startsWith("STEER_FIXTURE_")) line(k);
  }
}

function log(...parts) {
  process.stderr.write("[stub-pi-harness] " + parts.join(" ") + "\n");
}

function handle(route, paper) {
  let msg;
  try {
    msg = JSON.parse(paper);
  } catch (err) {
    log("bad json:", paper);
    return;
  }

  if (route === "/process") {
    switch (msg.op) {
      case "hello":
        log("hello");
        // STUB_PROTOCOL_VERSION 供宿主握手版本校验的自检改写应答版本
        emit(route, {
          op: "hello",
          ok: true,
          piVersion: "stub-0.0.1",
          protocolVersion: Number(process.env.STUB_PROTOCOL_VERSION) || 2,
        });
        return;
      case "open":
        // id 以 fail- 开头时故意失败（宿主 openFailed 通知路径的测试探针）
        if (String(msg.id).startsWith("fail-")) {
          log("open fail (induced)", msg.id);
          emit(route, { op: "open", id: msg.id, ok: false, error: "stub: induced open failure" });
          return;
        }
        log("open", msg.id, "cwd:", msg.cwd);
        // 附着进度（协议 §4.2）：先发两阶段，再应答 open——自检的 C++ 转发路径
        // （progress → 桥 bootState）靠这两行驱动；载荷确定性。与真实 harness
        // 同语义：每个会话独立装载；但命中活会话的幂等 open 不发（真实 mux 只
        // 重放与重发，没有装载发生）——热重开（页签切回）不再伪装成重新装载
        if (!openedIds.has(String(msg.id))) {
          openedIds.add(String(msg.id));
          emit(route, {
            op: "progress",
            id: msg.id,
            phase: "models",
            elapsedMs: 1,
            providers: ["stub"],
            models: 1,
          });
          emit(route, {
            op: "progress",
            id: msg.id,
            phase: "resources",
            elapsedMs: 2,
            contextFiles: [`${msg.cwd}/AGENTS.md`],
            skills: ["stub-skill"],
            skillWarnings: [],
            extensions: [],
            extensionErrors: [],
            trusted: true,
          });
        } else {
          log("open warm (skip progress)", msg.id);
        }
        emit(route, { op: "open", id: msg.id, ok: true });
        // 容器行活态（协议 §4.2）：open 后发一条 activity 通知。boot-/busy-
        // 前缀驱动 running=true（宿主 activity 属性转发与 QML 聚合的自检探针），
        // 其余空闲；lastActiveAt 取当前毫秒，判据只要求 > 0
        const activityRunning = String(msg.id).startsWith("boot-")
          || String(msg.id).startsWith("busy-");
        emit(route, {
          op: "activity",
          id: msg.id,
          running: activityRunning,
          turnRunning: activityRunning,
          bashRunning: false,
          compacting: false,
          pendingUICount: 0,
          pendingAskCount: 0,
          subagentRunning: false,
          lastTurnFailed: false,
          lastActiveAt: Date.now(),
          // 展示态折叠（issue_14，照 contracts foldSessionState）：桩没有 pending，
          // 只会是 running / ready
          state: activityRunning ? "running" : "ready",
        });
        return;
      case "close":
        log("close", msg.id, "graceMs:", msg.graceMs ?? 0);
        // runtime 释放：再 open 是真重附着，progress 照发
        openedIds.delete(String(msg.id));
        // neverclose- 开头：故意不应答（宿主宽限到点强制拆除兜底的测试探针）
        if (String(msg.id).startsWith("neverclose-")) {
          log("close silent (induced)", msg.id);
          return;
        }
        // busy- 开头且带宽限：模拟 abort→落定耗时，宽限内 delayed 应答
        if (String(msg.id).startsWith("busy-") && Number(msg.graceMs) > 0) {
          setTimeout(() => emit(route, { op: "close", id: msg.id, ok: true }), 30);
          return;
        }
        emit(route, { op: "close", id: msg.id, ok: true });
        return;
      case "status":
        // busy- 开头：在跑（询问路径探针）；nostatus- 开头：故意不应答
        // （宿主 status 超时 failure-safe 探针）；fail- 开头：失败应答
        if (String(msg.id).startsWith("nostatus-")) {
          log("status silent (induced)", msg.id);
          return;
        }
        if (String(msg.id).startsWith("fail-")) {
          emit(route, { op: "status", id: msg.id, ok: false, error: "stub: induced status failure" });
          return;
        }
        if (String(msg.id).startsWith("busy-")) {
          emit(route, {
            op: "status", id: msg.id, ok: true,
            running: true, turnRunning: true, bashRunning: false, compacting: false,
            pendingUICount: 0, pendingAskCount: 0, subagentRunning: false,
            summary: "正在运行 turn（stub）",
          });
          return;
        }
        emit(route, {
          op: "status", id: msg.id, ok: true,
          running: false, turnRunning: false, bashRunning: false, compacting: false,
          pendingUICount: 0, pendingAskCount: 0, subagentRunning: false,
        });
        return;
      default:
        log("unknown control op:", msg.op);
        emit(route, { op: msg.op ?? "", ok: false, error: "stub: unknown op" });
        return;
    }
  }

  // 会话路由：/sessions/<id>；信纸里的 id 与 type 原样带回（应答配对靠它）
  const id = route.startsWith("/sessions/") ? route.slice("/sessions/".length) : "default";
  const routeOut = `/sessions/${id}`;

  if (msg.type === "_stub_unknown_route") {
    log("deliberate unknown-route line");
    emit("/sessions/nope", { type: "_stub_probe", detail: "no bridge for this id" });
    return;
  }

  // 宿主超长行处理的测试探针：一条远超宿主单行上限的大行，紧跟一条正常行——
  // 宿主应只丢大行，正常行必须照常到达桥
  if (msg.type === "_stub_huge_line") {
    log("huge line probe");
    emit(routeOut, { type: "_stub_huge_payload", id: msg.id, pad: "x".repeat(4096) });
    emit(routeOut, { type: "_stub_after_huge", id: msg.id });
    return;
  }

  log("session", id, "command:", msg.type);
  emit(routeOut, {
    id: msg.id,
    type: "response",
    command: msg.type,
    success: true,
    data: stubData(id, msg.type),
  });
  // 额外一条事件行，验证宿主对无 id 字段的事件行也能按信封投递
  emit(routeOut, { type: "agent_start", stub: true });
}

// 命令的 data。页面连上通道后自己发的读取命令（快照两连发、档位、命令清单）
// 回 Pi 形状的最小应答——一个空的就绪会话——页面才走得到就绪态：前端把形状
// 不对的应答按失败处理（落中断面），不会将就。其余命令回通用的桩应答。
function stubData(sessionId, type) {
  switch (type) {
    case "get_state":
      return {
        model: {
          id: "stub-model",
          name: "Stub Model",
          api: "stub",
          provider: "stub",
          baseUrl: "https://stub.invalid",
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 0,
          maxTokens: 0,
          reasoning: false,
        },
        thinkingLevel: "off",
        isStreaming: false,
        isCompacting: false,
        steeringMode: "all",
        followUpMode: "all",
        sessionId,
        // 会话名：页面经桥的 title 属性上报给页签句柄（自检 P 组断言这条链）
        sessionName: "桩会话名称",
        autoCompactionEnabled: true,
        messageCount: 0,
        pendingMessageCount: 0,
      };
    case "get_entries":
      return { entries: [], leafId: null };
    case "get_available_models":
      return { models: [] };
    case "get_available_thinking_levels":
      return { levels: ["off"] };
    case "get_commands":
      return { commands: [] };
    default:
      return { stub: true, disposition: "consumed" };
  }
}

process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).replace(/\r$/, "");
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const sp = line.indexOf(" ");
    const route = sp < 0 ? line : line.slice(0, sp);
    const paper = sp < 0 ? "" : line.slice(sp + 1);
    handle(route, paper);
  }
});

process.stdin.on("end", () => {
  log("stdin ended, exiting");
  process.exit(0);
});

log("stub ready, pid:", process.pid);
reportEnv();

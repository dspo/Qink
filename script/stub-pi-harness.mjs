#!/usr/bin/env node
// pi-harness 的测试桩（仅依赖 Node 内置模块，Pi sidecar 未就绪时自检/联调用）。
// 按线协议 v3（docs/pi-harness-protocol.md）工作：
//   - 一行一帧，UTF-8，「地址 + 空格 + JSON」；地址就是频道地址（Pi 的会话 id：
//     <uuid>、default，或子代理镜像的 <captainId>/<runId>），不再有 /sessions/ 前缀；
//     无空格的整帧地址为空（公共频道，Pi 当 default 会话）；日志走 stderr；stdout
//     只有协议；
//   - 控制路由 /process：只剩 hello；
//   - 宿主路由 /host：channel.open / channel.close 的应答，与 channel.state 状态
//     通知——装载各阶段 state:"loading" + data.boot（先于 open 应答），open 后一条
//     运行态 + data.live（取代旧 progress / activity），随行的 data.boot 是最近一次
//     附着的装载载荷（协议 §4.2「boot 跨休眠保留」）；
//   - 频道 <id>：回一条 Pi 形状的成功应答（原样带回信纸里的 id 与 type；页面自己
//     发的读取命令回一个空的就绪会话，见 stubData），并额外发一条事件行；
//   - 地址前缀驱动的探针：fail- open 回 ok:false；boot- / busy- open 后报 running；
//     crash- 报 running 后以非 0 码退出（后端崩溃、快照停在 running 的 failure-safe
//     探针）；neverclose- close 不应答；
//   - 收到信纸 {"type":"_stub_unknown_route"} 时故意发一条地址为 nope 的行，用于
//     验证宿主对未知 id 的行只告警丢弃、不失步；
//   - stdin 结束即退出码 0。
let buf = "";
// 已 open 过的地址：命中活频道的幂等 open 不重发 loading（与真实 mux 同语义）；
// close 后移除——再 open 是真重附着，loading 照发
const openedIds = new Set();
// 各地址最近一次附着的 boot 载荷：运行态通知随行 data.boot（宿主频道 stateData 的
// 现值，页面晚连/重载读得到装载清单）；close 后移除
const lastBoot = new Map();
// 每个地址最近一次 channel.open 的 cwd：get_state 的应答带它（真实 mux 的 get_state
// 补了 cwd，页面从快照读 cwd；桩不记则页面 cwd 恒空，自检与开发态看不出这条链）
const sessionCwd = new Map();
process.stdin.setEncoding("utf8");

const PROCESS_ROUTE = "/process";
const HOST_ROUTE = "/host";
// crash- 地址的退出码：非 0 即「异常退出」（宿主 WebAppSheet 的 onExited 以
// exitCode !== 0 判崩溃、点红点），取 3 避开 1（通用）与 -1 约定值（宿主的启动失败）
const CRASH_EXIT_CODE = 3;

function emit(address, payload) {
  process.stdout.write(`${address} ${JSON.stringify(payload)}\n`);
}

// 宿主注入的环境观察点（自检用），一行一个：PATH、代理变量名、后端读的两个目录键、
// XDG_RUNTIME_DIR，再加上夹具变量 STEER_FIXTURE_*。只打这些名字——继承来的真实
// 环境里可能有凭据，不进日志。STEER_STATE_DIR 那一行是插件测试与自检的锚点
// （宿主注入了才有；没有就不打）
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

/** 频道状态通知（sidecar → 宿主）：键序即线协议键序 op / address / state / summary / lastActiveAt / data */
function stateNotice(address, state, fields) {
  emit(HOST_ROUTE, { op: "channel.state", address, state, ...fields });
}

/** 控制路由：只剩 hello（status 已删，open / close 搬到 /host） */
function handleControl(msg) {
  if (msg.op === "hello") {
    log("hello");
    // STUB_PROTOCOL_VERSION 供宿主握手版本校验的自检改写应答版本
    emit(PROCESS_ROUTE, {
      op: "hello",
      ok: true,
      piVersion: "stub-0.0.1",
      protocolVersion: Number(process.env.STUB_PROTOCOL_VERSION) || 3,
    });
    return;
  }
  log("unknown control op:", msg.op);
  emit(PROCESS_ROUTE, { op: msg.op ?? "", ok: false, error: "stub: unknown op" });
}

/** 宿主路由：channel.open / channel.close（应答词汇与 sidecar-sdk 的编排同形） */
function handleHost(msg) {
  const address = typeof msg.address === "string" ? msg.address : "";
  const params = msg.params && typeof msg.params === "object" ? msg.params : {};
  switch (msg.op) {
    case "channel.open": {
      // id 以 fail- 开头时故意失败（宿主 openFailed 通知路径的测试探针）
      if (address.startsWith("fail-")) {
        log("open fail (induced)", address);
        emit(HOST_ROUTE, { op: "channel.open", address, ok: false, error: "stub: induced open failure" });
        return;
      }
      const cwd = typeof params.cwd === "string" ? params.cwd : "";
      log("open", address, "cwd:", cwd);
      if (cwd !== "") sessionCwd.set(address, cwd);
      // 附着进度（协议 §4.2）：装载各阶段先于 open 应答——自检的 C++ 转发路径
      // （channel.state loading → 桥 bootState）靠这两行驱动；载荷确定性。与真实
      // harness 同语义：每个频道独立装载；但命中活频道的幂等 open 不发（真实 mux
      // 只重放与重发，没有装载发生）——热重开（页签切回）不再伪装成重新装载
      if (!openedIds.has(address)) {
        openedIds.add(address);
        stateNotice(address, "loading", {
          data: { boot: { phase: "models", elapsedMs: 1, providers: ["stub"], models: 1 } },
        });
        const boot = {
          phase: "resources",
          elapsedMs: 2,
          // 宿主不替 sidecar 回退 cwd（聊天容器的 cwd 是空串）：没有就没有
          contextFiles: cwd ? [`${cwd}/AGENTS.md`] : [],
          skills: ["stub-skill"],
          skillWarnings: [],
          extensions: [],
          extensionErrors: [],
          trusted: true,
        };
        stateNotice(address, "loading", { data: { boot } });
        lastBoot.set(address, boot);
      } else {
        log("open warm (skip loading)", address);
      }
      emit(HOST_ROUTE, { op: "channel.open", address, ok: true });
      // 容器行活态（协议 §4.2）：open 后发一条运行态通知。boot-/busy-/crash- 前缀
      // 驱动 running（宿主 channel.state 属性转发与 QML 聚合的自检探针），其余
      // ready；lastActiveAt 取当前毫秒，判据只要求 > 0。data.live 的字段同旧
      // activity 的负载，summary 给宿主的终止询问对话框直接用；data.boot 随行
      // （跨休眠保留）
      const running = address.startsWith("boot-") || address.startsWith("busy-")
        || address.startsWith("crash-");
      const lastActiveAt = Date.now();
      const notice = {
        ...(running ? { summary: "正在运行 turn（stub）" } : {}),
        lastActiveAt,
        data: {
          ...(lastBoot.has(address) ? { boot: lastBoot.get(address) } : {}),
          live: {
            running,
            turnRunning: running,
            bashRunning: false,
            compacting: false,
            pendingUICount: 0,
            pendingAskCount: 0,
            subagentRunning: false,
            lastTurnFailed: false,
            lastActiveAt,
          },
        },
      };
      // crash- 开头：running 那一行落地后进程以非 0 码退出——模拟「后端在跑时
      // 崩溃」，宿主频道里的快照停在 running（宿主不清），终止裁决据此仍进询问相
      // （failure-safe，自检 T5）。退出要等这一行真正写进管道：stdout 对管道可能
      // 是异步的，紧接着 exit 会把最后一行吞掉，宿主看到的就只是「无声退出」
      if (address.startsWith("crash-")) {
        log("crash after running (induced)", address);
        process.stdout.write(
          `${HOST_ROUTE} ${JSON.stringify({ op: "channel.state", address, state: "running", ...notice })}\n`,
          () => process.exit(CRASH_EXIT_CODE),
        );
        return;
      }
      stateNotice(address, running ? "running" : "ready", notice);
      return;
    }
    case "channel.close": {
      log("close", address, "graceMs:", params.graceMs ?? 0);
      // runtime 释放：再 open 是真重附着，loading 照发
      openedIds.delete(address);
      lastBoot.delete(address);
      // neverclose- 开头：故意不应答（宿主宽限到点强制拆除兜底的测试探针）
      if (address.startsWith("neverclose-")) {
        log("close silent (induced)", address);
        return;
      }
      // busy- 开头且带宽限：模拟 abort→落定耗时，宽限内 delayed 应答
      if (address.startsWith("busy-") && Number(params.graceMs) > 0) {
        setTimeout(() => emit(HOST_ROUTE, { op: "channel.close", address, ok: true }), 30);
        return;
      }
      emit(HOST_ROUTE, { op: "channel.close", address, ok: true });
      return;
    }
    default:
      log("unknown host op:", msg.op);
      emit(HOST_ROUTE, { op: msg.op ?? null, address, ok: false, error: "stub: unknown host op" });
  }
}

/** 频道数据面：地址就是会话 id；信纸里的 id 与 type 原样带回（应答配对靠它） */
function handleChannel(address, msg) {
  const id = address.length > 0 ? address : "default";

  if (msg.type === "_stub_unknown_route") {
    log("deliberate unknown-route line");
    emit("nope", { type: "_stub_probe", detail: "no bridge for this id" });
    return;
  }

  // 宿主超长行处理的测试探针：一条远超宿主单行上限的大行，紧跟一条正常行——
  // 宿主应只丢大行，正常行必须照常到达桥
  if (msg.type === "_stub_huge_line") {
    log("huge line probe");
    emit(id, { type: "_stub_huge_payload", id: msg.id, pad: "x".repeat(4096) });
    emit(id, { type: "_stub_after_huge", id: msg.id });
    return;
  }

  log("session", id, "command:", msg.type);
  emit(id, {
    id: msg.id,
    type: "response",
    command: msg.type,
    success: true,
    data: stubData(id, msg.type),
  });
  // 额外一条事件行，验证宿主对无 id 字段的事件行也能按信封投递
  emit(id, { type: "agent_start", stub: true });
}

function handle(address, paper) {
  let msg;
  try {
    msg = JSON.parse(paper);
  } catch (err) {
    log("bad json:", paper);
    return;
  }
  if (address === PROCESS_ROUTE) {
    handleControl(msg);
    return;
  }
  if (address === HOST_ROUTE) {
    handleHost(msg);
    return;
  }
  handleChannel(address, msg);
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
        // 会话工作目录（channel.open 的 params.cwd；真实 harness 的 get_state 同样带）
        cwd: sessionCwd.get(sessionId) ?? "",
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
    // v3 分帧：按第一个空格切地址与负载；无空格整帧地址为 ""（公共频道 → default）
    const sp = line.indexOf(" ");
    const address = sp < 0 ? "" : line.slice(0, sp);
    const paper = sp < 0 ? line : line.slice(sp + 1);
    handle(address, paper);
  }
});

process.stdin.on("end", () => {
  log("stdin ended, exiting");
  process.exit(0);
});

log("stub ready, pid:", process.pid);
reportEnv();

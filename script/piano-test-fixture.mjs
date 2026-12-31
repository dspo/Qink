#!/usr/bin/env node
// PianoLink 的最小 piano sidecar 夹具（piano_link_test 专用，仅依赖 Node 内置
// 模块；与 sidecar-test-fixture.mjs 同一运行时，CI 直接可用）。换行分帧，帧体
// 「address + 空格 + 负载」，词汇照 docs/piano-protocol.md：
//   - /process：hello 应答 { protocolVersion: 3, pianoDurableVersion: "fixture",
//     pianoProtocol: 3 }；conversations.list 两条罐头会话；conversations.create
//     回显 summary；models.list 两个 provider（其一 oauth+api_key 且已存
//     api_key 凭据，其一仅 api_key 无凭据）；login.start 推 login.prompt(secret)
//     → login.answer 后推 login.done(ok)；其余 op 一律 ok:true，FIXTURE_FAIL_OPS
//     （逗号分隔）点名的 op 回 ok:false + FixtureError。
//   - /host：channel.open / channel.close 应答 ok:true（address 原样带回）。
//   - 频道（uuid 地址）：第一条请求必须是 attach——应答 piano-harness/mock/
//     chat.json 的 attach 块（路径经 STEER_SOURCE_DIR）并随后按 20ms/条流送该
//     录制的 events；其余 op 记 stderr（[piano-fixture] op=…，宿主经 stderrTail
//     断言命令到达）并回 ok:true。attach 记 key（宿主重启后按 key 重附着的判据）。
//   - stderr 记启动与进程级 op（[piano-fixture] op=…）；stdin 结束退出码 0。
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const failOps = new Set((process.env.FIXTURE_FAIL_OPS ?? "").split(",").filter((s) => s !== ""));
const dropOps = new Set((process.env.FIXTURE_DROP_OPS ?? "").split(",").filter((s) => s !== ""));

let buf = Buffer.alloc(0);
let recording = null;

function log(...parts) {
  const line = "[piano-fixture] " + parts.join(" ") + "\n";
  process.stderr.write(line);
  if (process.env.FIXTURE_LOG_FILE) {
    try {
      appendFileSync(process.env.FIXTURE_LOG_FILE, line);
    } catch {
      // 测试日志写失败不影响协议夹具
    }
  }
}

function emit(address, payload) {
  process.stdout.write(address + " " + JSON.stringify(payload) + "\n");
}

function loadRecording() {
  if (recording !== null) return recording;
  const root = process.env.STEER_SOURCE_DIR;
  if (root) {
    try {
      recording = JSON.parse(readFileSync(join(root, "piano-harness/mock/chat.json"), "utf8"));
      return recording;
    } catch (error) {
      log("recording load failed:", String(error));
    }
  }
  // 无录制素材时的兜底最小视图（测试断言 streaming/entries 的相位需真录制）。
  recording = {
    attach: {
      conversation: { id: 2 },
      view: { conversation: { id: 2 }, entries: [], docs: { "pi.agent": { cwd: "/tmp/ws" } } },
    },
    events: [],
  };
  return recording;
}

const cannedConversations = [
  {
    id: 2,
    key: "piano:alpha",
    title: "夹具会话甲",
    cwd: "/tmp/fixture-ws-a",
    model: { provider: "faux", modelId: "faux-1" },
    newestEntryId: 20,
    busy: false,
  },
  {
    id: 3,
    title: "夹具会话乙",
    cwd: "/tmp/fixture-ws-b",
    newestEntryId: 5,
    busy: false,
  },
];

const cannedProviders = [
  {
    id: "faux",
    name: "Faux Provider",
    auth: ["api_key", "oauth"],
    credential: { type: "api_key" },
    models: [
      { id: "faux-1", name: "Faux One", contextWindow: 128000, maxTokens: 8192, reasoning: false },
      { id: "faux-2", name: "Faux Two", contextWindow: 200000, maxTokens: 16384, reasoning: true },
    ],
  },
  {
    id: "keyonly",
    name: "Key Only",
    auth: ["api_key"],
    models: [{ id: "keyonly-1", name: "Key Only One", contextWindow: 32000, maxTokens: 4096, reasoning: false }],
  },
];

function handleProcess(msg) {
  if (msg.op === "hello") {
    emit("/process", {
      op: "hello",
      ok: true,
      protocolVersion: 3,
      pianoDurableVersion: "fixture",
      pianoProtocol: 3,
    });
    return;
  }
  if (failOps.has(msg.op)) {
    log(`op=${msg.op} fail`);
    emit("/process", {
      op: msg.op,
      id: msg.id,
      ok: false,
      error: { name: "FixtureError", message: `fixture: ${msg.op} 失败` },
    });
    return;
  }
  switch (msg.op) {
    case "conversations.list":
      log("op=conversations.list");
      emit("/process", { op: msg.op, id: msg.id, ok: true, conversations: cannedConversations });
      return;
    case "conversations.create":
      log("op=conversations.create");
      emit("/process", {
        op: msg.op,
        id: msg.id,
        ok: true,
        conversation: {
          id: 7,
          title: typeof msg.title === "string" ? msg.title : "夹具新会话",
          ...(typeof msg.cwd === "string" ? { cwd: msg.cwd } : {}),
          ...(typeof msg.key === "string" ? { key: msg.key } : {}),
          busy: false,
        },
      });
      return;
    case "models.list":
      log("op=models.list");
      emit("/process", { op: msg.op, id: msg.id, ok: true, providers: cannedProviders });
      return;
    case "login.providers":
      log("op=login.providers");
      emit("/process", {
        op: msg.op,
        id: msg.id,
        ok: true,
        providers: [
          ...cannedProviders.map((p) => ({
            id: p.id,
            name: p.name,
            auth: p.auth,
            ...(p.credential ? { credential: p.credential } : {}),
          })),
          // 未登录的内置 provider：不在模型目录里，但登录卡要能列出入口
          { id: "opencode-go", name: "OpenCode Go", auth: ["api_key"] },
        ],
      });
      return;
    case "login.start": {
      const loginId = "login-1";
      log(`op=login.start provider=${msg.provider} method=${msg.method}`);
      emit("/process", { op: msg.op, id: msg.id, ok: true, loginId });
      setTimeout(() => {
        emit("/process", {
          event: "login.prompt",
          loginId,
          promptId: "p1",
          prompt: { type: "secret", message: "请输入 API Key" },
        });
      }, 20);
      return;
    }
    case "login.answer":
      log(`op=login.answer loginId=${msg.loginId} promptId=${msg.promptId}`);
      emit("/process", { op: msg.op, id: msg.id, ok: true });
      setTimeout(() => {
        emit("/process", { event: "login.done", loginId: msg.loginId, ok: true });
      }, 20);
      return;
    default:
      log(`op=${msg.op}`);
      emit("/process", { op: msg.op ?? "", id: msg.id, ok: true });
      return;
  }
}

function handleHost(msg) {
  if (msg.op === "channel.open") {
    log(`channel.open address=${msg.address}`);
    emit("/host", { op: "channel.open", ok: true, address: msg.address });
    return;
  }
  if (msg.op === "channel.close") {
    log(`channel.close address=${msg.address}`);
    emit("/host", { op: "channel.close", ok: true, address: msg.address });
    return;
  }
  emit("/host", { op: msg.op ?? "", ok: false, error: "fixture: unknown host op" });
}

function handleChannel(address, paper) {
  let msg;
  try {
    msg = JSON.parse(paper);
  } catch {
    log("bad channel json");
    return;
  }
  if (msg.op === "attach") {
    // attach（契约 §5 首请求）：应答罐头 attach 块 + 流送录制 events（20ms/条，
    // 宿主侧可见 streaming → idle 的推进）。
    log(`op=attach address=${address}${msg.key ? ` key=${msg.key}` : ""}${
      msg.cwd ? ` cwd=${msg.cwd}` : ""}${msg.conversationId !== undefined ? ` conversationId=${msg.conversationId}` : ""}`);
    const record = loadRecording();
    emit(address, {
      op: "attach",
      id: msg.id,
      ok: true,
      conversation: record.attach.conversation,
      view: record.attach.view,
    });
    record.events.forEach((event, i) => {
      setTimeout(() => emit(address, event), 20 * (i + 1));
    });
    return;
  }
  if (msg.op === "abort") log(`op=abort address=${address} background=${msg.background === true}`);
  else log(`op=${msg.op} address=${address}`);
  if (failOps.has(msg.op)) {
    emit(address, {
      op: msg.op,
      id: msg.id,
      ok: false,
      error: { name: "FixtureError", message: `fixture: ${msg.op} 失败` },
    });
    return;
  }
  if (dropOps.has(msg.op)) return;
  if (msg.op === "abort") {
    const delay = Number(process.env.FIXTURE_ABORT_DELAY_MS ?? "0");
    if (delay > 0) setTimeout(() => emit(address, { op: msg.op, id: msg.id, ok: true }), delay);
    else emit(address, { op: msg.op, id: msg.id, ok: true });
    return;
  }
  emit(address, { op: msg.op ?? "", id: msg.id, ok: true });
}

function dispatchFrame(body) {
  const sp = body.indexOf(0x20);
  const address = (sp < 0 ? body : body.subarray(0, sp)).toString("utf8");
  const paper = sp < 0 ? "" : body.subarray(sp + 1).toString("utf8");
  if (address === "/process") {
    try {
      handleProcess(JSON.parse(paper));
    } catch {
      log("bad /process json");
    }
    return;
  }
  if (address === "/host") {
    try {
      handleHost(JSON.parse(paper));
    } catch {
      log("bad /host json");
    }
    return;
  }
  if (address === "" || !address.startsWith("/")) {
    handleChannel(address, paper);
    return;
  }
  log("unknown route:", address);
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const nl = buf.indexOf(0x0a);
    if (nl < 0) return;
    let end = nl;
    if (end > 0 && buf[end - 1] === 0x0d) end -= 1;
    const body = buf.subarray(0, end);
    buf = buf.subarray(nl + 1);
    if (body.length === 0) continue;
    dispatchFrame(body);
  }
});

process.stdin.on("end", () => {
  log("stdin ended, exiting");
  process.exit(0);
});

log("ready, pid:", process.pid);
if (process.env.STEER_STATE_DIR !== undefined)
  process.stderr.write(`[piano-fixture-state-dir] ${process.env.STEER_STATE_DIR}\n`);

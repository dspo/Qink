// scripted-pi-harness 的测试：以子进程方式启动脚本（node 直接运行，验证它不依赖
// Bun），写 stdin、读 stdout，按线协议断言。这样跑的就是宿主将面对的那个进程。
import { describe, test, expect, afterEach } from "bun:test";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ASK_ACK_TEXT,
  ASK_QUESTIONS,
  ASK_SUPERSEDE_RESPONSE,
  ASK_TOOL_CALL_ID,
  BULK_PAIRS,
  createHarness,
  MERMAID_REPLY_TEXT,
  BASH_COMMAND,
  BASH_CLOSING_TEXT,
  BASH_CHAIN_CLOSING_TEXT,
  BASH_CHAIN_COMMAND,
  BASH_CHAIN_OUTPUT,
  BASH_CHAIN_STRUCTURED,
  BASH_FAIL_COMMAND,
  BASH_FAIL_TEXT,
  BASH_FAIL_OUTPUT,
  BASH_FAIL_STRUCTURED,
  BASH_FULL_OUTPUT,
  BASH_FULL_OUTPUT_PATH,
  BASH_HEREDOC_COMMAND,
  BASH_HEREDOC_OUTPUT,
  BASH_HEREDOC_STRUCTURED,
  BASH_OK_STRUCTURED,
  BASH_OUTPUT,
  BASH_SCRIPT_COMMAND,
  BASH_SCRIPT_OUTPUT,
  BASH_SCRIPT_STRUCTURED,
  BASH_STREAM_COMMAND,
  BASH_STREAM_OUTPUT,
  BASH_STREAM_SNAPSHOTS,
  BASH_TRUNCATED_COMMAND,
  BASH_TRUNCATED_TEXT,
  BASH_TRUNCATION,
  CUSTOM_ENTRY_CUSTOMTYPE,
  CUSTOM_ENTRY_DATA,
  DEFAULT_REPLY_TEXT,
  EDIT_ARGS,
  EDIT_CLOSING_TEXT,
  EDIT_DIFF,
  EDIT_FIRST_CHANGED_LINE,
  EDIT_PATCH,
  EDIT_PATH,
  EDIT_RESULT_TEXT,
  READ_CLOSING_TEXT,
  READ_PATH,
  READ_TEXT,
  READ_TRUNCATION,
  SCRIPTED_MODELS,
  SCRIPTED_PROVIDERS,
  SUBAGENT_MIRROR_READ_ONLY_ERROR,
  SUBAGENTS_COMPLETION_TEXT,
  SUBAGENTS_CLOSING_TEXT,
  SUBAGENTS_OUTPUT,
  SUBAGENTS_RUN_RUNNING,
  mirrorAddress,
  SUBAGENTS_RUN_SETTLED,
  SUBAGENTS_TASK_RUNNING,
  SUBAGENTS_TASK_SETTLED,
  SUBAGENTS_RUN_FAILED,
  SUBAGENTS_TASK_FAILED,
  SUBAGENTS_FAILED_OUTPUT,
  BG_BUILD_TASK,
  BG_BUILD_COMMAND,
  BG_SERVER_TASK,
  BG_SERVER_COMMAND,
  DISPATCH_SCOUT_RUN_ID,
  DISPATCH_SCOUT_RESULT_TEXT,
  DISPATCH_WORKER_RUN_ID,
  DISPATCH_WORKER_OUTPUT,
  DISPATCH_UNKNOWN_AGENT_ERROR,
  DISPATCH_CLOSING_TEXT,
  DISPATCH_GHOST_TASK,
  TOOL_CALL_ID,
  THINKING_REPLY_TEXT,
  THINKING_THOUGHTS_TEXT,
  TODO_SCRIPT_ADD_TITLE,
  TODO_SCRIPT_CLOSING_TEXT,
  TODO_SCRIPT_UPDATE_ID,
  VISUALIZE_BEFORE_PATH,
  VISUALIZE_CAPTION,
  VISUALIZE_CLOSING_TEXT,
  VISUALIZE_DETAILS,
  VISUALIZE_PATH,
  VISUALIZE_RESULT_TEXT,
  VISUALIZE_TOOL_CALL_ID,
  SKILL_BASE_DIR,
  SKILL_BODY,
  SKILL_LOCATION,
  SKILL_NAME,
  WRITE_CLOSING_TEXT,
  WRITE_CONTENT,
  WRITE_PATH,
  WRITE_RESULT_TEXT,
  expandScriptedSkill,
  GALLERY_ASK_RESPONSE,
  GALLERY_BASE_MS,
  GALLERY_COMPACTION_SUMMARY,
  GALLERY_COMPACTION_TOKENS_BEFORE,
  GALLERY_EXECUTIONS,
  GALLERY_RUNNING_FOR_MS,
  GALLERY_SCOUT_PLAN,
  GALLERY_MARKDOWN_REPLY,
  GALLERY_MODEL_CHANGE,
  GALLERY_MODELS,
  GALLERY_PLAN_NOTE_TITLE,
  GALLERY_PROVIDERS,
  GALLERY_SESSION_NAME,
  GALLERY_SKILL_COMMAND,
  GALLERY_SUGGEST_PATHS,
  GALLERY_TOOL_CALL_IDS,
  galleryPlanNoteText,
  scriptFor,
} from "./scripted-pi-harness.mjs";
import { SCENARIO_GROUPS, scenarioPrefix } from "../pi-app/src/dev/gallery/shared.ts";

const SCRIPT_PATH = fileURLToPath(new URL("./scripted-pi-harness.mjs", import.meta.url));

/** 按第一个空格切一行（与 contracts/src/frame.ts 的 parseFrame 一致）：v3 地址即频道地址，无空格整帧地址为 ""（公共频道） */
function splitFrame(line) {
  const spaceIndex = line.indexOf(" ");
  if (spaceIndex === -1) return { address: "", letter: line };
  return { address: line.slice(0, spaceIndex), letter: line.slice(spaceIndex + 1) };
}

/** 被测后端的子进程包装：逐行解析「地址 + JSON」（v3：地址即频道地址），供游标式断言 */
class Harness {
  constructor(env = {}) {
    this.proc = spawn("node", [SCRIPT_PATH], {
      env: { ...process.env, STEER_SCRIPT_DELAY_MS: "2", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    /** 全部已到的帧：{ address, payload }；address 是 /process、/host 或会话 id */
    this.frames = [];
    /** 消费游标：next() 从这里向后找 */
    this.cursor = 0;
    this.stdoutBuf = "";
    this.waiters = [];
    /** stderr 的日志行（[scripted-pi-harness] 前缀已去）：open/close 的计数日志在这里断言；
     * 只收集不消费会让管道缓冲填满后卡住子进程 */
    this.stderrLines = [];
    this.stderrBuf = "";
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => {
      this.stderrBuf += chunk;
      let newlineIndex;
      while ((newlineIndex = this.stderrBuf.indexOf("\n")) >= 0) {
        const line = this.stderrBuf.slice(0, newlineIndex);
        this.stderrBuf = this.stderrBuf.slice(newlineIndex + 1);
        if (line.length > 0) this.stderrLines.push(line.replace(/^\[scripted-pi-harness\] /, ""));
      }
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.stdoutBuf += chunk;
      let newlineIndex;
      while ((newlineIndex = this.stdoutBuf.indexOf("\n")) >= 0) {
        const line = this.stdoutBuf.slice(0, newlineIndex);
        this.stdoutBuf = this.stdoutBuf.slice(newlineIndex + 1);
        if (line.length === 0) continue;
        const { address, letter } = splitFrame(line);
        let payload;
        try {
          payload = JSON.parse(letter);
        } catch {
          throw new Error(`非合法 JSON 的信纸：${letter.slice(0, 200)}`);
        }
        this.#push({ address, payload });
      }
    });
    this.exited = new Promise((resolve) => this.proc.on("exit", (code) => resolve(code)));
  }

  /** 新帧到达：先入队，再唤醒匹配的等待者（任意一个匹配即可，允许乱序等待） */
  #push(frame) {
    this.frames.push(frame);
    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i];
      if (waiter.matcher(frame)) {
        this.waiters.splice(i, 1);
        waiter.resolve(frame);
      } else {
        i += 1;
      }
    }
  }

  send(address, payload) {
    this.proc.stdin.write(`${address} ${JSON.stringify(payload)}\n`);
  }

  /** 发一条控制行（/process：v3 只剩 hello） */
  control(payload) {
    this.send("/process", payload);
  }

  /** 发一条宿主行（/host：channel.open / channel.close） */
  host(payload) {
    this.send("/host", payload);
  }

  /** 发一条会话信纸（地址就是会话 id，没有 /sessions/ 前缀） */
  letter(sessionId, payload) {
    this.send(sessionId, payload);
  }

  /** 等下一条匹配的帧（从游标向后；已有帧立即返回） */
  next(matcher, desc = "匹配的帧", timeoutMs = 8000) {
    for (let i = this.cursor; i < this.frames.length; i += 1) {
      if (matcher(this.frames[i])) {
        this.cursor = i + 1;
        return Promise.resolve(this.frames[i]);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待超时：${desc}`)), timeoutMs);
      this.waiters.push({
        matcher,
        // 与缓冲路径一致：结算时也要推进游标，否则后续扫描会重复匹配旧帧
        resolve: (frame) => {
          const index = this.frames.indexOf(frame);
          if (index >= this.cursor) this.cursor = index + 1;
          clearTimeout(timer);
          resolve(frame);
        },
      });
    });
  }

  /** 断言游标之后 windowMs 内不出现匹配的帧（「阻塞在某处」的验证） */
  async expectNone(matcher, desc, windowMs = 300) {
    await new Promise((resolve) => setTimeout(resolve, windowMs));
    const stray = this.frames.slice(this.cursor).find(matcher);
    if (stray !== undefined) {
      throw new Error(`不应出现 ${desc}，却收到了：${JSON.stringify(stray.payload).slice(0, 200)}`);
    }
  }

  /** 快捷：等一个响应（按信纸 id 配对） */
  nextResponse(commandId) {
    return this.next(
      (f) => f.payload.type === "response" && f.payload.id === commandId,
      `command ${commandId} 的响应`,
    );
  }

  /** 收集已缓冲的全部帧（不消费游标），用于拼接与事后断言 */
  frameAll(filter) {
    return this.frames.filter(filter);
  }

  async close() {
    this.proc.stdin.end();
    const code = await Promise.race([
      this.exited,
      new Promise((resolve) => setTimeout(() => resolve("still-running"), 2000)),
    ]);
    if (code === "still-running") {
      this.proc.kill("SIGKILL");
      throw new Error("stdin 结束后进程没有退出");
    }
    expect(code).toBe(0);
  }
}

/** 会话频道的帧过滤器（只看数据面：/host 上的 channel.state 不算） */
function onSession(sessionId) {
  return (f) => f.address === sessionId;
}

/** 打开一个会话（/host channel.open，cwd 走 params）并等 channel.open 应答 */
async function openSession(harness, id, cwd = "/tmp") {
  harness.host({ op: "channel.open", address: id, params: { cwd } });
  const reply = await harness.next(
    (f) => f.address === "/host" && f.payload.op === "channel.open" && f.payload.address === id,
    `open ${id} 的应答`,
  );
  return reply.payload;
}

let harnesses = [];
function startHarness(env) {
  const harness = new Harness(env);
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  const pending = harnesses;
  harnesses = [];
  for (const harness of pending) {
    harness.proc.stdin.end();
    await Promise.race([harness.exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
    if (harness.proc.exitCode === null) harness.proc.kill("SIGKILL");
  }
});

describe("scripted-pi-harness", () => {
  test("hello / channel.open / channel.close 的应答形状", async () => {
    const harness = startHarness();
    harness.control({ op: "hello" });
    const hello = await harness.next((f) => f.address === "/process" && f.payload.op === "hello", "hello 应答");
    expect(hello.payload).toEqual({ op: "hello", ok: true, piVersion: "scripted", protocolVersion: 3 });

    // channel.open 应答前有两阶段装载通知（与真实 harness 同序）：state "loading" +
    // data.boot，旧 progress 的字段原样搬进 data.boot
    harness.host({ op: "channel.open", address: "s1", params: { cwd: "/work/proj" } });
    const models = await harness.next((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.data?.boot?.phase === "models", "models 装载通知");
    expect(models.payload).toEqual({
      op: "channel.state",
      address: "s1",
      state: "loading",
      data: { boot: { phase: "models", elapsedMs: 1, providers: ["scripted"], models: 3 } },
    });
    const resources = await harness.next((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.data?.boot?.phase === "resources", "resources 装载通知");
    expect(resources.payload).toMatchObject({
      op: "channel.state",
      address: "s1",
      state: "loading",
      data: {
        boot: {
          phase: "resources",
          elapsedMs: 2,
          contextFiles: ["/work/proj/AGENTS.md"],
          // bulk-fill-* 是撑高横幅的填充（SC19 死带回归前提），断言面只锁 alpha/beta 在场
          skills: expect.arrayContaining(["alpha", "beta"]),
          extensions: ["scripted-echo"],
          trusted: true,
        },
      },
    });
    const openReply = await harness.next((f) => f.address === "/host" && f.payload.op === "channel.open" && f.payload.address === "s1", "open 应答");
    expect(openReply.payload).toEqual({ op: "channel.open", address: "s1", ok: true });

    harness.host({ op: "channel.close", address: "s1" });
    const close = await harness.next((f) => f.address === "/host" && f.payload.op === "channel.close", "close 应答");
    expect(close.payload).toEqual({ op: "channel.close", address: "s1", ok: true });

    // close 后再 open = 重开会话：每个会话独立装载，同样 models + resources
    harness.host({ op: "channel.open", address: "s1", params: { cwd: "/work/proj" } });
    const reopenModels = await harness.next((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.data?.boot?.phase === "models", "重开 models 装载通知");
    expect(reopenModels.payload).toMatchObject({ op: "channel.state", address: "s1", state: "loading", data: { boot: { providers: ["scripted"], models: 3 } } });
    const reopenResources = await harness.next((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.data?.boot?.phase === "resources", "重开 resources 装载通知");
    expect(reopenResources.payload).toMatchObject({ data: { boot: { skills: expect.arrayContaining(["alpha", "beta"]) } } });
    const reopenReply = await harness.next((f) => f.address === "/host" && f.payload.op === "channel.open" && f.payload.address === "s1", "重开应答");
    expect(reopenReply.payload).toEqual({ op: "channel.open", address: "s1", ok: true });

    // 成功的 open 按地址计数并记 stderr（与 [mux] close 同家族）：重开是同地址的第二次，
    // close 的日志带着 graceMs——宿主自检（SC5 切回重载）据此断言后端真的又收了一次 open
    harness.host({ op: "channel.open", address: "s1" });
    await harness.next((f) => f.address === "/host" && f.payload.op === "channel.open" && f.payload.address === "s1", "幂等重开应答");
    const openLog = harness.stderrLines.filter((line) => line.startsWith("[mux] open s1 #"));
    expect(openLog).toEqual(["[mux] open s1 #1", "[mux] open s1 #2", "[mux] open s1 #3"]);
    expect(harness.stderrLines).toContain("[mux] close s1，graceMs: 0");

    await harness.close();
  });

  test("/host 的拒答词汇与 SDK 同形：未知 op、非法 JSON、地址不是字符串", async () => {
    const harness = startHarness();
    harness.host({ op: "bogus", address: "s1" });
    harness.proc.stdin.write('/host not json\n');
    harness.host({ op: "channel.open", address: 42 });
    const badAddress = await harness.next((f) => f.payload.error === "address must be a string", "地址不是字符串的应答");
    expect(badAddress.payload).toEqual({ op: "channel.open", address: 42, ok: false, error: "address must be a string" });
    const unknown = harness.frameAll((f) => f.payload.error === "unknown host op").map((f) => f.payload.op);
    expect(unknown).toEqual(["bogus", null]);
    await harness.close();
  });

  test("channel.state 三态：空闲 / 在跑 / 释放后收口（终止 drain 的裁决数据，取代旧 status）", async () => {
    const harness = startHarness({ STEER_SCRIPT_DELAY_MS: "5" });
    await openSession(harness, "s1");
    const stateOf = (state) => harness.next((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.address === "s1" && f.payload.state === state, `state ${state}`);

    // 空闲：刚 open，没有在跑的一轮——首个心跳拍出 ready（等值不重发）
    const idle = (await stateOf("ready")).payload;
    expect(idle).toMatchObject({ state: "ready", data: { live: { running: false, turnRunning: false, pendingUICount: 0, pendingAskCount: 0, lastTurnFailed: false } } });
    expect(typeof idle.lastActiveAt).toBe("number");
    expect(idle.summary).toBeUndefined();

    // 在跑：long 剧本流出增量后，running 为真且带人话 summary（终止询问对话框用）
    harness.letter("s1", { id: "2", type: "prompt", message: "long:" });
    await harness.nextResponse("2");
    await harness.next((f) => onSession("s1")(f) && f.payload.type === "message_update", "第一个增量");
    const busy = (await stateOf("running")).payload;
    expect(busy).toMatchObject({ state: "running", data: { live: { running: true, turnRunning: true } } });
    expect(typeof busy.summary).toBe("string");

    // 收尾后回 ready
    harness.letter("s1", { id: "3", type: "abort" });
    await harness.nextResponse("3");
    await harness.next((f) => onSession("s1")(f) && f.payload.type === "agent_settled", "agent_settled");
    expect((await stateOf("ready")).payload).toMatchObject({ data: { live: { running: false, turnRunning: false } } });

    // 释放：close 的收口快照先于应答（与真 mux 的 disposeRuntime 同序），活动全灭、
    // lastActiveAt 保留
    const before = harness.frames.length;
    harness.host({ op: "channel.close", address: "s1" });
    await harness.next((f) => f.address === "/host" && f.payload.op === "channel.close", "close 应答");
    const final = harness.frames.slice(before).find((f) => f.payload.op === "channel.state" && f.address === "s1");
    // 等值不重发：收尾后已是 ready 且没有新活动，收口快照与上一条等值 → 不再有
    expect(final).toBeUndefined();

    await harness.close();
  });

  test("close 时在跑：收口快照 state ready 先于 close 应答", async () => {
    const harness = startHarness({ STEER_SCRIPT_DELAY_MS: "5" });
    await openSession(harness, "s1");
    harness.letter("s1", { id: "2", type: "prompt", message: "long:" });
    await harness.nextResponse("2");
    await harness.next((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.address === "s1" && f.payload.state === "running", "running 通知");
    const before = harness.frames.length;
    harness.host({ op: "channel.close", address: "s1", params: { graceMs: 2000 } });
    const closeReply = await harness.next((f) => f.address === "/host" && f.payload.op === "channel.close", "close 应答");
    const frames = [];
    for (const f of harness.frames.slice(before, harness.frames.indexOf(closeReply) + 1)) {
      if (f.address === "/host" && f.payload.address === "s1") frames.push(f.payload);
    }
    // 顺序：收口 channel.state（活动全灭）→ close 应答
    expect(frames.map((f) => f.op)).toEqual(["channel.state", "channel.close"]);
    expect(frames[0]).toMatchObject({ state: "ready", data: { live: { running: false, turnRunning: false, lastTurnFailed: false } } });
    expect(frames[0].summary).toBeUndefined();
    expect(typeof frames[0].lastActiveAt).toBe("number");
    await harness.close();
  });

  test("fail 剧本：最后一轮失败让 channel.state 亮 error，下一轮 agent_start 清位", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "2", type: "prompt", message: "fail:演示" });
    await harness.nextResponse("2");
    await harness.next((f) => onSession("s1")(f) && f.payload.type === "agent_settled", "agent_settled");
    const failed = await harness.next((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.address === "s1" && f.payload.state === "error", "error 通知");
    expect(failed.payload).toMatchObject({ data: { live: { running: false, lastTurnFailed: true } } });
    await harness.close();
  });

  test("未 open 的会话得到 Pi 形状的失败应答", async () => {
    const harness = startHarness();
    harness.letter("nope", { id: "9", type: "get_state" });
    const reply = await harness.next((f) => f.address === "nope", "失败应答");
    expect(reply.payload).toEqual({
      id: "9",
      type: "response",
      command: "get_state",
      success: false,
      error: "session not opened",
    });
    await harness.close();
  });

  test("未实现的命令回失败应答（信纸里的 id 原样带回）", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "7", type: "bash", command: "ls" });
    const reply = await harness.nextResponse("7");
    expect(reply.payload.success).toBe(false);
    expect(reply.payload.command).toBe("bash");
    expect(typeof reply.payload.error).toBe("string");
    await harness.close();
  });

  test("默认剧本：完整事件序列，text_delta 拼接等于全文", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");

    // 快照先行（协议 §5 的顺序）：先 get_entries 再 prompt
    harness.letter("s1", { id: "1", type: "get_entries" });
    const snapshot = await harness.nextResponse("1");
    expect(snapshot.payload.success).toBe(true);
    expect(snapshot.payload.data).toEqual({ entries: [], leafId: null });

    harness.letter("s1", { id: "2", type: "prompt", message: "你好" });
    const accepted = await harness.nextResponse("2");
    // prompt 的应答在受理时发出，带 disposition
    expect(accepted.payload).toEqual({
      id: "2",
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });

    // 等整轮收尾
    await harness.next((f) => onSession("s1")(f) && f.payload.type === "agent_settled", "agent_settled");

    // 事件序列（受理应答之后）：agent_start → turn_start → 用户消息
    // message_start/message_end → 助手消息流 → turn_end → agent_end →
    // agent_settled。常规消息不发 entry_appended（条目只在 get_entries 里）。
    const startIndex = harness.frames.findIndex((f) => f.payload.id === "2" && f.payload.type === "response");
    // 只取会话数据面：/host 的 channel.state 活态通知不是会话事件（计时器在负载下
    // 可能落在这一窗里，type 为 undefined 会把序列断言搅红）
    const events = harness.frames
      .slice(startIndex + 1)
      .filter((f) => f.address === "s1")
      .map((f) => f.payload.type);
    const updates = events.filter((t) => t === "message_update").length;
    expect(events).toEqual([
      "agent_start",
      "turn_start",
      "message_start",
      "message_end",
      "message_start",
      ...Array(updates).fill("message_update"),
      "message_end",
      "turn_end",
      "agent_end",
      "agent_settled",
    ]);

    // 整轮没有任何 entry_appended；每条 message_end 后不跟条目广播
    const runFrames = harness.frames.slice(startIndex + 1);
    expect(runFrames.filter((f) => f.payload.type === "entry_appended")).toEqual([]);

    // message_update 的线上形式：除 type 外只带 usage 与 assistantMessageEvent，
    // 不带累计消息（message/partial）
    const updatePayloads = runFrames.map((f) => f.payload).filter((p) => p.type === "message_update");
    for (const update of updatePayloads) {
      expect(Object.keys(update).sort()).toEqual(["assistantMessageEvent", "type", "usage"]);
    }
    // 增量序列：text_start 打头、text_end 收尾；text_delta 拼接等于全文
    const kinds = updatePayloads.map((u) => u.assistantMessageEvent.type);
    expect(kinds[0]).toBe("text_start");
    expect(kinds[kinds.length - 1]).toBe("text_end");
    const deltas = updatePayloads.filter((u) => u.assistantMessageEvent.type === "text_delta");
    expect(deltas.map((u) => u.assistantMessageEvent.delta).join("")).toBe(DEFAULT_REPLY_TEXT);
    // 正文覆盖 Markdown 的主要分支
    expect(DEFAULT_REPLY_TEXT).toContain("```");
    expect(DEFAULT_REPLY_TEXT).toContain("| 列 A |");
    expect(DEFAULT_REPLY_TEXT).toContain("`scripted-pi-harness`");

    // 助手 message_end 是权威全文；用户消息也有 message_start/message_end
    const messagePayloads = runFrames.map((f) => f.payload).filter((p) => p.type === "message_end");
    expect(messagePayloads.map((p) => p.message.role)).toEqual(["user", "assistant"]);
    const assistantEnd = messagePayloads[1];
    expect(assistantEnd.message.content).toEqual([{ type: "text", text: DEFAULT_REPLY_TEXT }]);
    expect(assistantEnd.message.stopReason).toBe("stop");
    const assistantStart = runFrames.map((f) => f.payload).find(
      (p) => p.type === "message_start" && p.message.role === "assistant",
    );
    expect(assistantStart.message.stopReason).toBe("pending");
    expect(assistantStart.message.content).toEqual([]);

    // 会话记录：get_entries 里两条，parentId 链接正确，消息与线上一致
    harness.letter("s1", { id: "3", type: "get_entries" });
    const entriesReply = await harness.nextResponse("3");
    const entries = entriesReply.payload.data.entries;
    expect(entries.map((e) => e.message.role)).toEqual(["user", "assistant"]);
    const [userEntry, assistantEntry] = entries;
    expect(userEntry.parentId).toBeNull();
    expect(assistantEntry.parentId).toBe(userEntry.id);
    expect(assistantEntry.message.content[0].text).toBe(DEFAULT_REPLY_TEXT);
    expect(entriesReply.payload.data.leafId).toBe(assistantEntry.id);
    const turnEnd = runFrames.map((f) => f.payload).find((p) => p.type === "turn_end");
    expect(turnEnd.message.role).toBe("assistant");
    expect(turnEnd.toolResults).toEqual([]);
    // agent_end 的 messages 是本 run 产生的全部消息
    const agentEnd = runFrames.map((f) => f.payload).find((p) => p.type === "agent_end");
    expect(agentEnd.messages.map((m) => m.role)).toEqual(["user", "assistant"]);

    await harness.close();
  });

  test("thinking 剧本：思考流式段与收尾文本同一条助手消息，思考全文是紧列表 Markdown", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "2", type: "prompt", message: "thinking:验收" });
    await harness.nextResponse("2");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    const startIndex = harness.frames.findIndex((f) => f.payload.id === "2" && f.payload.type === "response");
    const runFrames = harness.frames.slice(startIndex + 1);
    const updates = runFrames.map((f) => f.payload).filter((p) => p.type === "message_update");
    const kinds = updates.map((u) => u.assistantMessageEvent.type);
    // 思考在前、文本在后：thinking_start 打头，text_end 收尾
    expect(kinds[0]).toBe("thinking_start");
    expect(kinds.lastIndexOf("thinking_end")).toBeLessThan(kinds.indexOf("text_start"));
    expect(kinds[kinds.length - 1]).toBe("text_end");
    // 增量拼接等于全文
    const thoughts = updates
      .filter((u) => u.assistantMessageEvent.type === "thinking_delta")
      .map((u) => u.assistantMessageEvent.delta)
      .join("");
    expect(thoughts).toBe(THINKING_THOUGHTS_TEXT);
    const text = updates
      .filter((u) => u.assistantMessageEvent.type === "text_delta")
      .map((u) => u.assistantMessageEvent.delta)
      .join("");
    expect(text).toBe(THINKING_REPLY_TEXT);
    // 思考正文覆盖思考泳道的目标形状：紧列表、行内代码、围栏代码块
    expect(THINKING_THOUGHTS_TEXT).toContain("\n- ");
    expect(THINKING_THOUGHTS_TEXT).toContain("`render.ts`");
    expect(THINKING_THOUGHTS_TEXT).toContain("```");

    // 助手 message_end 是权威全文：content 是 thinking + text 两个块
    const assistantEnd = runFrames
      .map((f) => f.payload)
      .find((p) => p.type === "message_end" && p.message.role === "assistant");
    expect(assistantEnd.message.content).toEqual([
      { type: "thinking", thinking: THINKING_THOUGHTS_TEXT },
      { type: "text", text: THINKING_REPLY_TEXT },
    ]);
    expect(assistantEnd.message.stopReason).toBe("stop");
    // 会话记录里同一条消息（条目与线上一致）
    harness.letter("s1", { id: "3", type: "get_entries" });
    const entriesReply = await harness.nextResponse("3");
    const entries = entriesReply.payload.data.entries;
    expect(entries.map((e) => e.message.role)).toEqual(["user", "assistant"]);
    expect(entries[1].message.content).toEqual(assistantEnd.message.content);
    await harness.close();
  });

  test("thinking 剧本中止在思考段：文本段不创建，message_end 只有 thinking", async () => {
    // 思考段要足够长才能把 abort 卡在段中：延迟提到 30ms（12 chunk ≈ 360ms），100ms 时中止
    const harness = startHarness({ STEER_SCRIPT_DELAY_MS: "30" });
    await openSession(harness, "s1");
    harness.letter("s1", { id: "2", type: "prompt", message: "thinking:中止" });
    await harness.nextResponse("2");
    await new Promise((resolve) => setTimeout(resolve, 100));
    harness.letter("s1", { id: "3", type: "abort" });
    await harness.nextResponse("3");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    const startIndex = harness.frames.findIndex((f) => f.payload.id === "2" && f.payload.type === "response");
    const runFrames = harness.frames.slice(startIndex + 1);
    const kinds = runFrames
      .map((f) => f.payload)
      .filter((p) => p.type === "message_update")
      .map((u) => u.assistantMessageEvent.type);
    expect(kinds[0]).toBe("thinking_start");
    expect(kinds).not.toContain("text_start");
    // message_end：只有 thinking 块（真实 Pi 中止在思考段不会创建文本块），
    // 已流出的是全文前缀
    const assistantEnd = runFrames
      .map((f) => f.payload)
      .find((p) => p.type === "message_end" && p.message.role === "assistant");
    expect(assistantEnd.message.stopReason).toBe("aborted");
    expect(assistantEnd.message.content).toHaveLength(1);
    expect(assistantEnd.message.content[0].type).toBe("thinking");
    expect(THINKING_THOUGHTS_TEXT.startsWith(assistantEnd.message.content[0].thinking)).toBe(true);
    await harness.close();
  });

  // ── 工具场景共用断言 ──────────────────────────────────────────────

  /** 滤掉 message_update 后的事件类型序列（真实时序 1-13）、无条目广播、agent_end 消息 */
  function assertToolSequence(harness, promptId) {
    const AGENT_EVENT_TYPES = new Set([
      "agent_start",
      "turn_start",
      "message_start",
      "message_end",
      "tool_execution_start",
      "tool_execution_end",
      "turn_end",
      "agent_end",
      "agent_settled",
    ]);
    const startIndex = harness.frames.findIndex((f) => f.payload.id === promptId && f.payload.type === "response");
    const types = harness.frames
      .slice(startIndex + 1)
      .filter((f) => AGENT_EVENT_TYPES.has(f.payload.type))
      .map((f) => f.payload.type);
    expect(types).toEqual([
      "agent_start", // 1
      "turn_start", // 2
      "message_start", // 3 用户消息
      "message_end",
      "message_start", // 5 助手消息（pending）
      "message_end",
      "tool_execution_start", // 7
      "tool_execution_end",
      "message_start", // 8 工具结果消息
      "message_end",
      "turn_end", // 10 message 与 toolResults
      "turn_start", // 11 下一轮
      "message_start",
      "message_end",
      "turn_end",
      "agent_end", // 12
      "agent_settled", // 13
    ]);
    // 常规消息不发 entry_appended：整轮帧里一条也没有
    const frames = harness.frames;
    expect(frames.filter((f) => f.payload.type === "entry_appended")).toEqual([]);
    const agentEnd = frames.find((f) => f.payload.type === "agent_end").payload;
    expect(agentEnd.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  }

  /** 一轮到底的跑法：发出 prompt，等整轮结束 */
  async function runScenario(message) {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "2", type: "prompt", message });
    await harness.nextResponse("2");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");
    return harness;
  }

  /** 收拢工具执行的帧：start、end、工具结果消息、其条目（get_entries 快照）、流式更新 */
  async function toolFrames(harness, entriesId) {
    const frames = harness.frames;
    harness.letter("s1", { id: entriesId, type: "get_entries" });
    const entriesReply = await harness.nextResponse(entriesId);
    const entries = entriesReply.payload.data.entries;
    return {
      start: frames.find((f) => f.payload.type === "tool_execution_start").payload,
      end: frames.find((f) => f.payload.type === "tool_execution_end").payload,
      resultMessage: frames.find((f) => f.payload.type === "message_end" && f.payload.message.role === "toolResult").payload.message,
      resultEntry: entries.find((e) => e.message?.role === "toolResult"),
      updates: frames.filter((f) => f.payload.type === "tool_execution_update").map((f) => f.payload),
    };
  }

  test("tools 剧本（真实 bash）：工具成功且 result 与结果消息一致", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");

    harness.letter("s1", { id: "2", type: "prompt", message: "tools:演示" });
    const accepted = await harness.nextResponse("2");
    expect(accepted.payload.data).toEqual({ disposition: "started" });

    const toolStart = await harness.next(
      (f) => f.payload.type === "tool_execution_start",
      "tool_execution_start",
    );
    expect(toolStart.payload.toolName).toBe("bash");
    expect(toolStart.payload.args).toEqual({ command: BASH_COMMAND });

    // toolcall_start 的线上形式：toJsonEvent 补上了工具调用的 id 与 toolName
    const toolcallStart = harness.frameAll((f) => f.payload.assistantMessageEvent?.type === "toolcall_start");
    expect(toolcallStart.length).toBe(1);
    expect(toolcallStart[0].payload.assistantMessageEvent).toMatchObject({
      contentIndex: 1,
      id: TOOL_CALL_ID,
      toolName: "bash",
    });

    const toolEnd = await harness.next((f) => f.payload.type === "tool_execution_end", "tool_execution_end");
    expect(toolEnd.payload.isError).toBe(false);
    expect(toolEnd.payload.durationMs).toBeGreaterThan(0);
    // result 是 AgentToolResult：content + structuredContent（bashOutputSchema），未截断无 details
    expect(toolEnd.payload.result).toEqual({
      content: [{ type: "text", text: BASH_OUTPUT }],
      structuredContent: BASH_OK_STRUCTURED,
      isError: false,
    });

    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");
    assertToolSequence(harness, "2");
    const frames = harness.frames;

    const { resultMessage, resultEntry } = await toolFrames(harness, "4");
    expect(resultMessage.content).toEqual([{ type: "text", text: BASH_OUTPUT }]);
    expect(resultMessage.isError).toBe(false);
    expect(resultMessage.durationMs).toBeGreaterThan(0);
    expect(Object.keys(resultMessage)).not.toContain("details");
    // 工具结果的 details 落进 get_entries 的条目
    harness.letter("s1", { id: "3", type: "get_entries" });
    const entriesReply = await harness.nextResponse("3");
    const entries = entriesReply.payload.data.entries;
    expect(entries.map((e) => e.message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(entries[0].parentId).toBeNull();
    expect(entries[1].parentId).toBe(entries[0].id);
    expect(entries[2].parentId).toBe(entries[1].id);
    expect(entries[3].parentId).toBe(entries[2].id);
    expect(entries[2].message).toEqual(resultMessage);
    expect(entriesReply.payload.data.leafId).toBe(entries[3].id);

    const turnEnds = frames.filter((f) => f.payload.type === "turn_end");
    expect(turnEnds[0].payload.message.stopReason).toBe("toolUse");
    expect(turnEnds[0].payload.toolResults.map((t) => t.role)).toEqual(["toolResult"]);
    expect(turnEnds[1].payload.toolResults).toEqual([]);
    const closing = frames.map((f) => f.payload).filter((p) => p.type === "message_end");
    expect(closing.at(-1).message.content[0].text).toBe(BASH_CLOSING_TEXT);

    await harness.close();
  });

  test("bash-fail 剧本：非零退出带 appendStatus 的退出码文本", async () => {
    const harness = await runScenario("bash-fail:演示");
    assertToolSequence(harness, "2");
    const { start, end, resultMessage, resultEntry } = await toolFrames(harness, "3");
    expect(start.toolName).toBe("bash");
    expect(start.args).toEqual({ command: BASH_FAIL_COMMAND });
    expect(end.isError).toBe(true);
    // appendStatus：`${text}\n\nCommand exited with code 3`
    expect(end.result.content[0].text).toBe(BASH_FAIL_TEXT);
    expect(end.result.content[0].text).toContain(BASH_FAIL_OUTPUT);
    expect(end.result.structuredContent).toEqual(BASH_FAIL_STRUCTURED);
    expect(end.durationMs).toBeGreaterThan(0);
    expect(resultMessage.isError).toBe(true);
    expect(resultMessage.content).toEqual(end.result.content);
    expect(Object.keys(resultMessage)).not.toContain("details");
    expect(resultEntry.message).toEqual(resultMessage);
    await harness.close();
  });

  test("bash-truncated 剧本：details.truncation 是完整 TruncationResult", async () => {
    const harness = await runScenario("bash-truncated:演示");
    assertToolSequence(harness, "2");
    const { start, end, resultMessage, resultEntry } = await toolFrames(harness, "3");
    expect(start.args).toEqual({ command: BASH_TRUNCATED_COMMAND });
    expect(end.isError).toBe(false);
    expect(end.result.content[0].text).toBe(BASH_TRUNCATED_TEXT);
    expect(end.result.content[0].text).toContain(
      "[Showing lines 601-2600 of 2600. Full output: /tmp/pi-bash-scripted-truncated.log]",
    );
    // TruncationResult 全部字段
    expect(end.result.details).toEqual({ truncation: BASH_TRUNCATION, fullOutputPath: BASH_FULL_OUTPUT_PATH });
    expect(end.result.structuredContent).toEqual({
      output: BASH_FULL_OUTPUT,
      truncated: true,
      full_output_path: BASH_FULL_OUTPUT_PATH,
      exit_code: 0,
      wall_time_seconds: 0.1,
    });
    // 结果消息与条目带同一份 details
    expect(resultMessage.details).toEqual({ truncation: BASH_TRUNCATION, fullOutputPath: BASH_FULL_OUTPUT_PATH });
    expect(resultMessage.content).toEqual(end.result.content);
    expect(resultEntry.message.details).toEqual({ truncation: BASH_TRUNCATION, fullOutputPath: BASH_FULL_OUTPUT_PATH });
    await harness.close();
  });

  test("bash-stream 剧本：执行期间发累计快照的 tool_execution_update", async () => {
    const harness = await runScenario("bash-stream:演示");
    assertToolSequence(harness, "2");
    const { start, end, updates, resultMessage } = await toolFrames(harness, "3");
    expect(start.args).toEqual({ command: BASH_STREAM_COMMAND });
    // 空快照打头（真实 bash 的首个 onUpdate），随后是累计快照
    expect(updates.length).toBe(1 + BASH_STREAM_SNAPSHOTS.length);
    expect(updates[0].toolCallId).toBe(TOOL_CALL_ID);
    expect(updates[0].toolName).toBe("bash");
    expect(updates[0].partialResult).toEqual({ content: [] });
    for (let i = 0; i < BASH_STREAM_SNAPSHOTS.length; i += 1) {
      expect(updates[i + 1].partialResult.content).toEqual([{ type: "text", text: BASH_STREAM_SNAPSHOTS[i] }]);
      expect(updates[i + 1].partialResult.details).toEqual({});
    }
    // 收尾的 end 是完整输出
    expect(end.result.content).toEqual([{ type: "text", text: BASH_STREAM_OUTPUT }]);
    expect(end.isError).toBe(false);
    expect(resultMessage.content).toEqual(end.result.content);
    await harness.close();
  });

  test("bash-chain 剧本：多个 && 串起来的长命令，零退出多行输出", async () => {
    const harness = await runScenario("bash-chain:演示");
    assertToolSequence(harness, "2");
    const { start, end, resultMessage, resultEntry } = await toolFrames(harness, "3");
    expect(start.args).toEqual({ command: BASH_CHAIN_COMMAND });
    expect(end.isError).toBe(false);
    expect(end.result.content[0].text).toBe(BASH_CHAIN_OUTPUT);
    expect(end.result.structuredContent).toEqual(BASH_CHAIN_STRUCTURED);
    expect(end.durationMs).toBeGreaterThan(0);
    expect(resultMessage.content).toEqual(end.result.content);
    expect(Object.keys(resultMessage)).not.toContain("details");
    expect(resultEntry.message).toEqual(resultMessage);
    // 形状契约：单行命令、&& 至少 4 个；输出至少 5 行
    expect(BASH_CHAIN_COMMAND.includes("\n")).toBe(false);
    expect(BASH_CHAIN_COMMAND.split("&&").length).toBeGreaterThanOrEqual(5);
    expect(BASH_CHAIN_OUTPUT.split("\n").length).toBeGreaterThanOrEqual(5);
    const closing = harness.frames.map((f) => f.payload).filter((p) => p.type === "message_end");
    expect(closing.at(-1).message.content[0].text).toBe(BASH_CHAIN_CLOSING_TEXT);
    await harness.close();
  });

  test("bash-heredoc 剧本：python 字面脚本的多行命令，输出 JSON", async () => {
    const harness = await runScenario("bash-heredoc:演示");
    assertToolSequence(harness, "2");
    const { start, end, resultMessage, resultEntry } = await toolFrames(harness, "3");
    expect(start.args).toEqual({ command: BASH_HEREDOC_COMMAND });
    expect(end.isError).toBe(false);
    expect(end.result.content[0].text).toBe(BASH_HEREDOC_OUTPUT);
    expect(end.result.structuredContent).toEqual(BASH_HEREDOC_STRUCTURED);
    expect(resultMessage.content).toEqual(end.result.content);
    expect(Object.keys(resultMessage)).not.toContain("details");
    expect(resultEntry.message).toEqual(resultMessage);
    // 形状契约：heredoc 定界符与行数（10 行以上、带缩进与空行）；输出是合法 JSON
    expect(BASH_HEREDOC_COMMAND.startsWith("python3 - <<'PY'\n")).toBe(true);
    expect(BASH_HEREDOC_COMMAND.endsWith("\nPY")).toBe(true);
    expect(BASH_HEREDOC_COMMAND.split("\n").length).toBeGreaterThanOrEqual(10);
    expect(BASH_HEREDOC_COMMAND).toContain("\n\n");
    expect(BASH_HEREDOC_COMMAND).toContain('\n    count = sum(');
    expect(JSON.parse(BASH_HEREDOC_OUTPUT)).toEqual({ total: 87, files: expect.any(Object) });
    await harness.close();
  });

  test("read 剧本：截断分支带 offset 提示与 details.truncation", async () => {
    const harness = await runScenario("read:演示");
    assertToolSequence(harness, "2");
    const { start, end, resultMessage, resultEntry } = await toolFrames(harness, "3");
    expect(start.toolName).toBe("read");
    expect(start.args).toEqual({ path: READ_PATH });
    expect(end.result.content[0].text).toBe(READ_TEXT);
    expect(end.result.details).toEqual({ truncation: READ_TRUNCATION });
    // read 的 structuredContent 是 toReadOutput 的文本串
    expect(end.result.structuredContent).toBe(READ_TEXT);
    expect(end.isError).toBe(false);
    expect(resultMessage.details).toEqual({ truncation: READ_TRUNCATION });
    expect(resultEntry.message.details).toEqual({ truncation: READ_TRUNCATION });
    const closing = harness.frames.map((f) => f.payload).filter((p) => p.type === "message_end");
    expect(closing.at(-1).message.content[0].text).toBe(READ_CLOSING_TEXT);
    await harness.close();
  });

  test("edit 剧本：details 是真实 generateDiffString/generateUnifiedPatch 产物", async () => {
    const harness = await runScenario("edit:演示");
    assertToolSequence(harness, "2");
    const { start, end, resultMessage, resultEntry } = await toolFrames(harness, "3");
    expect(start.toolName).toBe("edit");
    expect(start.args).toEqual({ path: EDIT_PATH, edits: EDIT_ARGS.edits });
    expect(end.result.content[0].text).toBe(EDIT_RESULT_TEXT);
    // patch 的形状：文件头、@@ 行、上下文行（jsdiff createTwoFilesPatch，FILE_HEADERS_ONLY）
    const patchLines = EDIT_PATCH.split("\n");
    expect(patchLines[0]).toBe(`--- ${EDIT_PATH}`);
    expect(patchLines[1]).toBe(`+++ ${EDIT_PATH}`);
    expect(patchLines[2]).toBe("@@ -1,8 +1,9 @@");
    expect(patchLines[3]).toBe(" const config = {");
    expect(end.result.details).toEqual({
      diff: EDIT_DIFF,
      patch: EDIT_PATCH,
      firstChangedLine: EDIT_FIRST_CHANGED_LINE,
    });
    expect(end.isError).toBe(false);
    expect(resultMessage.details).toEqual(end.result.details);
    expect(resultEntry.message.details).toEqual(end.result.details);
    const closing = harness.frames.map((f) => f.payload).filter((p) => p.type === "message_end");
    expect(closing.at(-1).message.content[0].text).toBe(EDIT_CLOSING_TEXT);
    await harness.close();
  });

  test("write 剧本：成功且 details 缺省", async () => {
    const harness = await runScenario("write:演示");
    assertToolSequence(harness, "2");
    const { start, end, resultMessage, resultEntry } = await toolFrames(harness, "3");
    expect(start.toolName).toBe("write");
    expect(start.args).toEqual({ path: WRITE_PATH, content: WRITE_CONTENT });
    // write.js：details 就是 undefined，线上不带该字段
    expect(end.result).toEqual({ content: [{ type: "text", text: WRITE_RESULT_TEXT }], isError: false });
    expect(Object.keys(end.result)).not.toContain("details");
    expect(Object.keys(resultMessage)).not.toContain("details");
    expect(resultMessage.content[0].text).toBe(WRITE_RESULT_TEXT);
    expect(resultEntry.message).toEqual(resultMessage);
    const closing = harness.frames.map((f) => f.payload).filter((p) => p.type === "message_end");
    expect(closing.at(-1).message.content[0].text).toBe(WRITE_CLOSING_TEXT);
    await harness.close();
  });

  test("confirm 剧本：cancelled 的应答走取消收尾", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "2", type: "prompt", message: "confirm:演示" });
    await harness.nextResponse("2");
    const confirm = await harness.next(
      (f) => f.payload.type === "extension_ui_request" && f.payload.method === "confirm",
      "confirm 界面请求",
    );
    harness.letter("s1", { type: "extension_ui_response", id: confirm.payload.id, cancelled: true });
    const settled = await harness.next(
      (f) => onSession("s1")(f) && f.payload.type === "agent_settled",
      "agent_settled",
    );
    expect(settled.payload.aborted).toBe(false);
    await harness.close();
  });

  test("open 幂等：会话活着时重发未决的界面请求", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "2", type: "prompt", message: "confirm:演示" });
    const confirm = await harness.next(
      (f) => f.payload.type === "extension_ui_request" && f.payload.method === "confirm",
      "confirm 界面请求",
    );

    // 页面重载场景：再 open 一次，未决的 confirm 应原样重发（同一条请求、同一个 id）
    await openSession(harness, "s1");
    const confirmFrames = harness.frames.filter(
      (f) => f.payload.type === "extension_ui_request" && f.payload.method === "confirm",
    );
    expect(confirmFrames.length).toBe(2);
    expect(confirmFrames[1].payload).toEqual(confirmFrames[0].payload);

    // 用同一个 id 应答：阻塞中的剧本继续走
    harness.letter("s1", { type: "extension_ui_response", id: confirm.payload.id, confirmed: true });
    await harness.next((f) => onSession("s1")(f) && f.payload.type === "agent_settled", "agent_settled");
    await harness.close();
  });

  test("open 幂等：流式中先重放在途一轮的事件行，再应答 open；一轮结束后不重放", async () => {
    const harness = startHarness({ STEER_SCRIPT_DELAY_MS: "10" });
    await openSession(harness, "s1");
    // confirm 剧本会阻塞在界面请求上：流停住，重放段因此完全确定
    harness.letter("s1", { id: "1", type: "prompt", message: "confirm:演示" });
    expect((await harness.nextResponse("1")).payload.data).toEqual({ disposition: "started" });
    await harness.next(
      (f) => f.payload.type === "extension_ui_request" && f.payload.method === "confirm",
      "confirm 界面请求",
    );
    const runStart = harness.frames.findIndex((f) => f.payload.type === "agent_start");
    expect(runStart).toBeGreaterThanOrEqual(0);
    const buffered = harness.frames.length;

    // 阻塞中再次 open：先重放在途一轮的全部事件行，再重发未决请求，最后应答
    harness.host({ op: "channel.open", address: "s1", params: { cwd: "/tmp" } });
    const reopen = await harness.next(
      (f) => f.address === "/host" && f.payload.op === "channel.open" && f.payload.address === "s1",
      "重放后的 open 应答",
    );
    const reopenIndex = harness.frames.indexOf(reopen);
    // 未决的 confirm 请求重发在重放之后、应答之前
    const confirmFrames = harness.frames.filter(
      (f) => f.payload.type === "extension_ui_request" && f.payload.method === "confirm",
    );
    const reSelectIndex = harness.frames.indexOf(confirmFrames[1]);
    expect(confirmFrames.length).toBe(2);
    // 只看会话频道：/host 上的 channel.state（活态心跳）会穿插，不属于重放
    const replay = harness.frames.slice(buffered, reSelectIndex).filter(onSession("s1"));

    // 重放从「最近的 agent_start」起、到阻塞前最后一条事件行为止（界面请求
    // 不在缓存里，对照 runtime.ts 只记事件订阅的行），与首次发出的行逐行相同
    const recorded = harness.frames
      .slice(runStart, buffered)
      .filter((f) => onSession("s1")(f) && f.payload.type !== "extension_ui_request");
    expect(replay.length).toBe(recorded.length);
    expect(replay[0].payload.type).toBe("agent_start");
    for (let i = 0; i < replay.length; i += 1) {
      expect(replay[i].address).toBe("s1");
      expect(replay[i].payload).toEqual(recorded[i].payload);
    }
    expect(reSelectIndex).toBeLessThan(reopenIndex);

    // 用同一个 id 应答重发的 confirm：阻塞中的剧本继续走完
    harness.letter("s1", { type: "extension_ui_response", id: confirmFrames[1].payload.id, confirmed: true });
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    // 一轮结束（agent_settled）后缓存即弃：再 open 不重放
    const beforeReopen = harness.frames.length;
    harness.host({ op: "channel.open", address: "s1", params: { cwd: "/tmp" } });
    const reopen2 = await harness.next(
      (f) => f.address === "/host" && f.payload.op === "channel.open" && f.payload.address === "s1",
      "第二轮的 open 应答",
    );
    const between = harness.frames.slice(beforeReopen, harness.frames.indexOf(reopen2));
    expect(between.filter((f) => f.address === "s1")).toEqual([]);

    await harness.close();
  }, 25_000);

  test("long 剧本：abort 后以 aborted 结束，turn_end 空 toolResults", async () => {
    const harness = startHarness({ STEER_SCRIPT_DELAY_MS: "5" });
    await openSession(harness, "s1");
    harness.letter("s1", { id: "2", type: "prompt", message: "long:" });
    expect((await harness.nextResponse("2")).payload.data).toEqual({ disposition: "started" });

    // 流出几个增量后中止
    await harness.next((f) => f.payload.type === "message_update", "第一个增量");
    await harness.next((f) => f.payload.type === "message_update", "第二个增量");
    harness.letter("s1", { id: "3", type: "abort" });
    const abortReply = await harness.nextResponse("3");
    expect(abortReply.payload).toEqual({ id: "3", type: "response", command: "abort", success: true });

    const messageEnd = await harness.next(
      (f) => onSession("s1")(f) && f.payload.type === "message_end" && f.payload.message.role === "assistant",
      "中止后的助手 message_end",
    );
    expect(messageEnd.payload.message.stopReason).toBe("aborted");

    const turnEnd = await harness.next((f) => onSession("s1")(f) && f.payload.type === "turn_end", "turn_end");
    expect(turnEnd.payload.message.stopReason).toBe("aborted");
    expect(turnEnd.payload.toolResults).toEqual([]);

    const settled = await harness.next((f) => onSession("s1")(f) && f.payload.type === "agent_settled", "agent_settled");
    expect(settled.payload.aborted).toBe(true);

    // 中止的 run 不消化队列；部分文本已落成条目
    harness.letter("s1", { id: "4", type: "get_entries" });
    const entriesReply = await harness.nextResponse("4");
    const entries = entriesReply.payload.data.entries;
    expect(entries.map((e) => e.message.role)).toEqual(["user", "assistant"]);
    expect(entries[1].message.stopReason).toBe("aborted");
    expect(entriesReply.payload.data.leafId).toBe(entries[1].id);

    await harness.close();
  }, 20_000);

  test("流式期间 prompt/steer/follow_up 排队并广播 queue_update；clear_queue 清空", async () => {
    const harness = startHarness({ STEER_SCRIPT_DELAY_MS: "5" });
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "long:" });
    expect((await harness.nextResponse("1")).payload.data).toEqual({ disposition: "started" });

    // queue_update 与真实 Pi 同序：入队时先广播、应答后到，所以按内容在帧里找
    const queueUpdates = () => harness.frameAll((f) => onSession("s1")(f) && f.payload.type === "queue_update");

    // 流式期间的三种入队方式
    harness.letter("s1", { id: "2", type: "prompt", message: "text:排队的" });
    expect((await harness.nextResponse("2")).payload.data).toEqual({ disposition: "queued" });
    expect(queueUpdates().some((f) => JSON.stringify(f.payload.followUp) === JSON.stringify(["text:排队的"]))).toBe(true);

    harness.letter("s1", { id: "3", type: "steer", message: "插队的话" });
    expect((await harness.nextResponse("3")).payload.data).toEqual({ disposition: "queued" });
    expect(queueUpdates().some((f) => JSON.stringify(f.payload.steering) === JSON.stringify(["插队的话"]))).toBe(true);

    harness.letter("s1", { id: "4", type: "follow_up", message: "后续的话" });
    expect((await harness.nextResponse("4")).payload.data).toEqual({ disposition: "queued" });
    expect(
      queueUpdates().some(
        (f) => JSON.stringify(f.payload.followUp) === JSON.stringify(["text:排队的", "后续的话"]),
      ),
    ).toBe(true);

    // get_state 的 pendingMessageCount 反映排队数
    harness.letter("s1", { id: "5", type: "get_state" });
    const state = await harness.nextResponse("5");
    expect(state.payload.data.isStreaming).toBe(true);
    expect(state.payload.data.pendingMessageCount).toBe(3);

    // 中止当前流；中止的 run 不续跑队列
    harness.letter("s1", { id: "6", type: "abort" });
    await harness.nextResponse("6");
    await harness.next((f) => onSession("s1")(f) && f.payload.type === "agent_settled", "agent_settled");

    harness.letter("s1", { id: "7", type: "clear_queue" });
    const cleared = await harness.nextResponse("7");
    expect(cleared.payload.data).toEqual({ steering: ["插队的话"], followUp: ["text:排队的", "后续的话"] });
    expect(
      queueUpdates().some((f) => JSON.stringify(f.payload) === JSON.stringify({ type: "queue_update", steering: [], followUp: [] })),
    ).toBe(true);

    await harness.close();
  }, 20_000);

  test("confirm / input 剧本：先发界面请求，等应答后收尾", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "confirm:继续吗" });
    await harness.nextResponse("1");

    const confirm = await harness.next(
      (f) => f.payload.type === "extension_ui_request" && f.payload.method === "confirm",
      "confirm 请求",
    );
    expect(confirm.payload.title).toBe("确认继续？");
    await harness.expectNone((f) => f.payload.type === "agent_end", "confirm 应答前不该结束");
    harness.letter("s1", { type: "extension_ui_response", id: confirm.payload.id, confirmed: true });
    const settled = await harness.next((f) => onSession("s1")(f) && f.payload.type === "agent_settled", "agent_settled");
    expect(settled.payload.aborted).toBe(false);

    // input：取消时以取消文本收尾
    harness.letter("s1", { id: "2", type: "prompt", message: "input:填一下" });
    await harness.nextResponse("2");
    const input = await harness.next(
      (f) => f.payload.type === "extension_ui_request" && f.payload.method === "input",
      "input 请求",
    );
    expect(input.payload.placeholder).toBe("在这里输入");
    harness.letter("s1", { type: "extension_ui_response", id: input.payload.id, cancelled: true });
    const messageEnd = await harness.next(
      (f) =>
        onSession("s1")(f) &&
        f.payload.type === "message_end" &&
        f.payload.message.role === "assistant" &&
        f.payload.message.content[0]?.type === "text",
      "取消后的收尾消息",
    );
    expect(messageEnd.payload.message.content[0].text).toContain("取消");

    // select：选项来自剧本，选中的字符串随应答送回后收尾
    harness.letter("s1", { id: "3", type: "prompt", message: "select:选个环境" });
    await harness.nextResponse("3");
    const select = await harness.next(
      (f) => f.payload.type === "extension_ui_request" && f.payload.method === "select",
      "select 请求",
    );
    expect(select.payload.options).toEqual(["本地开发环境", "预发布环境", "生产环境"]);
    harness.letter("s1", { type: "extension_ui_response", id: select.payload.id, value: "预发布环境" });
    const selectEnd = await harness.next(
      (f) => onSession("s1")(f) && f.payload.type === "message_end" && f.payload.message.role === "assistant",
      "select 收尾消息",
    );
    expect(selectEnd.payload.message.content[0].text).toContain("预发布环境");

    // editor：带预填，修改后的全文随应答送回
    harness.letter("s1", { id: "4", type: "prompt", message: "editor:改一下" });
    await harness.nextResponse("4");
    const editor = await harness.next(
      (f) => f.payload.type === "extension_ui_request" && f.payload.method === "editor",
      "editor 请求",
    );
    expect(editor.payload.prefill).toContain("reduce");
    harness.letter("s1", { type: "extension_ui_response", id: editor.payload.id, value: `${editor.payload.prefill}，并补了用例` });
    const editorEnd = await harness.next(
      (f) => onSession("s1")(f) && f.payload.type === "message_end" && f.payload.message.role === "assistant",
      "editor 收尾消息",
    );
    expect(editorEnd.payload.message.content[0].text).toContain("更新");
    await harness.close();
  });

  test("bg: 剧本与 _zu/tasks/*：起跑即返回、输出逐拍增长、读到 base64 原始字节、停止落 killed", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "bg:起个开发服务器" });
    await harness.nextResponse("1");
    const onS1 = onSession("s1");

    // ① background_bash 起长跑命令：zu.task（started）先到，结果带回 running 的任务记录
    const started = await harness.next(
      (f) => onS1(f) && f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.task" && f.payload.entry.data.phase === "started",
      "zu.task started",
    );
    expect(started.payload.entry.data.task).toMatchObject({ taskId: BG_SERVER_TASK, command: BG_SERVER_COMMAND, status: "running", exitCode: null });
    const serverEnd = await harness.next(
      (f) => onS1(f) && f.payload.type === "tool_execution_end" && f.payload.toolName === "background_bash",
      "background_bash 结果",
    );
    expect(serverEnd.payload.result.details.task.status).toBe("running");
    expect(serverEnd.payload.result.content[0].text).toContain(BG_SERVER_TASK);

    // ② task_output：等输出滴出来后读，文本就是新输出（启动横幅在内）
    const outputEnd = await harness.next(
      (f) => onS1(f) && f.payload.type === "tool_execution_end" && f.payload.toolName === "task_output",
      "task_output 结果",
    );
    expect(outputEnd.payload.result.content[0].text).toContain("ready in 214 ms");

    // ③ 再起一个会自己结束的命令：滴完即落 zu.task（exited）与完成通知，随后
    //    工具结果才回（条目先到、结果后回，与真后端同序）
    const buildExit = await harness.next(
      (f) => onS1(f) && f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.task" && f.payload.entry.data.task.taskId === BG_BUILD_TASK && f.payload.entry.data.phase === "exited",
      "zu.task exited",
    );
    expect(buildExit.payload.entry.data.task).toMatchObject({ status: "exited", exitCode: 0 });
    const completion = await harness.next(
      (f) => onS1(f) && f.payload.type === "message_end" && f.payload.message.role === "custom" && f.payload.message.customType === "zu.task.completion",
      "完成通知",
    );
    expect(completion.payload.message.content[0].text).toContain(`后台任务 ${BG_BUILD_TASK} 已结束：exit 0`);
    const buildEnd = await harness.next(
      (f) => onS1(f) && f.payload.type === "tool_execution_end" && f.payload.toolName === "background_bash" && f.payload.result.details?.task?.taskId === BG_BUILD_TASK,
      "短命令的结果",
    );
    expect(buildEnd.payload.result.details.task).toMatchObject({ taskId: BG_BUILD_TASK, status: "exited", exitCode: 0 });
    expect(buildEnd.payload.result.details.task.bytes).toBeGreaterThan(0);

    // ④ task_stop：长跑的那条落 killed——zu.task（exited，status killed）先到，结果后回
    const serverExit = await harness.next(
      (f) => onS1(f) && f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.task" && f.payload.entry.data.task.taskId === BG_SERVER_TASK && f.payload.entry.data.phase === "exited",
      "长跑任务被停的 zu.task",
    );
    expect(serverExit.payload.entry.data.task.status).toBe("killed");
    const stopEnd = await harness.next(
      (f) => onS1(f) && f.payload.type === "tool_execution_end" && f.payload.toolName === "task_stop",
      "task_stop 结果",
    );
    expect(stopEnd.payload.result.details.task.status).toBe("killed");

    // 命令面：list 最近的在前；read 是 base64 的原始字节（含 ANSI 转义与 \r）；未知任务回失败
    harness.letter("s1", { id: "2", type: "_zu/tasks/list" });
    const list = await harness.nextResponse("2");
    expect(list.payload.data.tasks.map((task) => [task.taskId, task.status, task.exitCode])).toEqual([
      [BG_BUILD_TASK, "exited", 0],
      [BG_SERVER_TASK, "killed", null],
    ]);
    harness.letter("s1", { id: "3", type: "_zu/tasks/read", taskId: BG_BUILD_TASK, offset: 0 });
    const read = await harness.nextResponse("3");
    expect(read.payload.data).toMatchObject({ taskId: BG_BUILD_TASK, status: "exited", size: read.payload.data.nextOffset, exitCode: 0, truncated: false });
    const decoded = Buffer.from(read.payload.data.chunk, "base64").toString("utf8");
    expect(decoded).toContain("built in 1.24s");
    expect(decoded).toContain("\r");
    expect(decoded).toContain("\x1b[32m");
    // 偏移 1：接着读，不重不漏
    harness.letter("s1", { id: "4", type: "_zu/tasks/read", taskId: BG_BUILD_TASK, offset: 1 });
    const sliced = await harness.nextResponse("4");
    expect(Buffer.from(sliced.payload.data.chunk, "base64").toString("utf8")).toBe(decoded.slice(1));
    harness.letter("s1", { id: "5", type: "_zu/tasks/read", taskId: "bg-99", offset: 0 });
    const unknown = await harness.nextResponse("5");
    expect(unknown.payload.success).toBe(false);
    // 已在终态的任务再停：原样返回，不算错
    harness.letter("s1", { id: "6", type: "_zu/tasks/stop", taskId: BG_BUILD_TASK });
    const again = await harness.nextResponse("6");
    expect(again.payload.data.task.status).toBe("exited");
    await harness.close();
  }, 20_000);

  test("fail 剧本：以 stopReason error 结束并带 errorMessage", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "fail:" });
    await harness.nextResponse("1");
    const messageEnd = await harness.next(
      (f) => onSession("s1")(f) && f.payload.type === "message_end" && f.payload.message.role === "assistant",
      "助手的 message_end",
    );
    expect(messageEnd.payload.message.stopReason).toBe("error");
    expect(typeof messageEnd.payload.message.errorMessage).toBe("string");
    const settled = await harness.next((f) => onSession("s1")(f) && f.payload.type === "agent_settled", "agent_settled");
    expect(settled.payload.aborted).toBe(false);
    await harness.close();
  });

  test("get_entries 随对话累积，parentId 链接正确，since 游标分页", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");

    harness.letter("s1", { id: "1", type: "prompt", message: "text:第一轮" });
    await harness.nextResponse("1");
    await harness.next(
      (f) => onSession("s1")(f) && f.payload.type === "agent_settled",
      "第一轮 agent_settled",
    );
    harness.letter("s1", { id: "2", type: "prompt", message: "text:第二轮" });
    await harness.nextResponse("2");
    await harness.next((f) => onSession("s1")(f) && f.payload.type === "agent_settled", "第二轮 agent_settled");

    harness.letter("s1", { id: "3", type: "get_entries" });
    const all = await harness.nextResponse("3");
    const entries = all.payload.data.entries;
    expect(entries.map((e) => e.message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(entries[0].parentId).toBeNull();
    for (let i = 1; i < entries.length; i += 1) {
      expect(entries[i].parentId).toBe(entries[i - 1].id);
    }
    expect(all.payload.data.leafId).toBe(entries[3].id);
    // 消息文本落进条目
    expect(entries[0].message.content).toBe("text:第一轮");
    expect(entries[2].message.content).toBe("text:第二轮");

    // since 游标：取该条目之后的部分
    harness.letter("s1", { id: "4", type: "get_entries", since: entries[1].id });
    const paged = await harness.nextResponse("4");
    expect(paged.payload.data.entries.map((e) => e.message.role)).toEqual(["user", "assistant"]);

    await harness.close();
  });

  test("常规一轮不发任何 entry_appended（工具场景也一样），条目只在 get_entries 里", async () => {
    const harness = await runScenario("bash-fail:演示");
    // 整轮（含工具与两个 turn）线上零次条目广播
    expect(harness.frameAll((f) => f.payload.type === "entry_appended")).toEqual([]);

    // 条目没丢：get_entries 返回全部四条，parentId 链正确，leaf 落在最后一条
    harness.letter("s1", { id: "3", type: "get_entries" });
    const reply = await harness.nextResponse("3");
    const entries = reply.payload.data.entries;
    expect(entries.map((e) => e.message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(entries[0].parentId).toBeNull();
    for (let i = 1; i < entries.length; i += 1) {
      expect(entries[i].parentId).toBe(entries[i - 1].id);
    }
    expect(reply.payload.data.leafId).toBe(entries[3].id);
    await harness.close();
  });

  test("get_entries 的消息与线上 message_end 逐一相等（含 timestamp）", async () => {
    const harness = await runScenario("bash-fail:演示");
    // 线上 message_end 的消息顺序：user → assistant → toolResult → assistant
    const online = harness.frames
      .filter((f) => f.payload.type === "message_end")
      .map((f) => f.payload.message);
    expect(online.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);

    harness.letter("s1", { id: "3", type: "get_entries" });
    const reply = await harness.nextResponse("3");
    const messages = reply.payload.data.entries.map((e) => e.message);
    expect(messages.length).toBe(online.length);
    for (let i = 0; i < online.length; i += 1) {
      // 同一对象：全文一致，timestamp 逐一相等（前端靠它对齐实时行与快照条目）
      expect(messages[i]).toEqual(online[i]);
      expect(messages[i].timestamp).toBe(online[i].timestamp);
    }
    await harness.close();
  });

  test("custom: 剧本：恰有一条 entry_appended，形状照 appendCustomEntry，夹在用户与助手消息之间", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "get_entries" });
    expect((await harness.nextResponse("1")).payload.data).toEqual({ entries: [], leafId: null });

    harness.letter("s1", { id: "2", type: "prompt", message: "custom:演示" });
    await harness.nextResponse("2");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    // 其余事件序列与默认剧本一致，entry_appended 恰好一条、插在用户消息之后
    const startIndex = harness.frames.findIndex((f) => f.payload.id === "2" && f.payload.type === "response");
    // 只取会话数据面：/host 的 channel.state 活态通知不是会话事件（计时器在负载下
    // 可能落在这一窗里，type 为 undefined 会把序列断言搅红）
    const events = harness.frames
      .slice(startIndex + 1)
      .filter((f) => f.address === "s1")
      .map((f) => f.payload.type);
    const updates = events.filter((t) => t === "message_update").length;
    expect(events).toEqual([
      "agent_start",
      "turn_start",
      "message_start",
      "message_end",
      "entry_appended",
      "message_start",
      ...Array(updates).fill("message_update"),
      "message_end",
      "turn_end",
      "agent_end",
      "agent_settled",
    ]);

    // 落点：用户 message_end 之后、助手 message_start 之前
    const appended = harness.frameAll((f) => f.payload.type === "entry_appended");
    expect(appended.length).toBe(1);
    const { entry } = appended[0].payload;
    const appendedIndex = harness.frames.indexOf(appended[0]);
    const userEndIndex = harness.frames.findIndex(
      (f) => f.payload.type === "message_end" && f.payload.message.role === "user",
    );
    const assistantStartIndex = harness.frames.findIndex(
      (f) => f.payload.type === "message_start" && f.payload.message.role === "assistant",
    );
    expect(appendedIndex).toBeGreaterThan(userEndIndex);
    expect(appendedIndex).toBeLessThan(assistantStartIndex);

    // 形状照 appendCustomEntry：type "custom" + customType + data + id/parentId/timestamp
    expect(Object.keys(entry).sort()).toEqual(["customType", "data", "id", "parentId", "timestamp", "type"]);
    expect(entry.type).toBe("custom");
    expect(entry.customType).toBe(CUSTOM_ENTRY_CUSTOMTYPE);
    expect(entry.data).toEqual(CUSTOM_ENTRY_DATA);

    // 进了 get_entries：链是 user → custom → assistant，leaf 落在助手条目
    harness.letter("s1", { id: "3", type: "get_entries" });
    const reply = await harness.nextResponse("3");
    const entries = reply.payload.data.entries;
    expect(entries.map((e) => e.type)).toEqual(["message", "custom", "message"]);
    expect(entries[1]).toEqual(entry);
    expect(entries[0].parentId).toBeNull();
    expect(entries[1].parentId).toBe(entries[0].id);
    expect(entries[2].parentId).toBe(entries[1].id);
    expect(reply.payload.data.leafId).toBe(entries[2].id);
    await harness.close();
  });

  test("ask: 剧本：公告挂卡、pending 列出待答、answer 落定并写收据", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "ask:提问" });
    await harness.nextResponse("1");

    const announce = await harness.next(
      (f) => f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.ask",
      "zu.ask 公告",
    );
    expect(announce.payload.entry.data).toEqual({ toolCallId: ASK_TOOL_CALL_ID, args: { questions: ASK_QUESTIONS } });

    // 信箱扫描：停车期间列出同一条；工具执行还没结束
    harness.letter("s1", { id: "2", type: "_zu/ask/pending" });
    expect((await harness.nextResponse("2")).payload.data).toEqual({
      asks: [{ toolCallId: ASK_TOOL_CALL_ID, args: { questions: ASK_QUESTIONS } }],
    });
    expect(harness.frameAll((f) => f.payload.type === "tool_execution_end").length).toBe(0);

    const response = {
      action: "accept",
      answers: [
        { kind: "option", labels: ["SQLite"] },
        { kind: "option", labels: ["Redis", "不加"] },
      ],
    };
    harness.letter("s1", { id: "3", type: "_zu/ask/answer", toolCallId: ASK_TOOL_CALL_ID, response });
    // 收据先于应答：入口先 appendCustomEntry 再回 _zu/ask/answer
    const receipt = await harness.next(
      (f) => f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.ask.answer",
      "zu.ask.answer 收据",
    );
    expect(receipt.payload.entry.data).toEqual({ toolCallId: ASK_TOOL_CALL_ID, response });
    expect((await harness.nextResponse("3")).payload.data).toEqual({ delivered: "live" });

    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");
    const end = harness.frames.find((f) => f.payload.type === "tool_execution_end" && f.payload.toolCallId === ASK_TOOL_CALL_ID);
    expect(end).toBeDefined();
    expect(String(end.payload.result.content[0].text)).toContain("SQLite");
    expect(end.payload.result.details).toEqual({ kind: "answers", answers: response.answers });

    // 落定后再扫：空表
    harness.letter("s1", { id: "4", type: "_zu/ask/pending" });
    expect((await harness.nextResponse("4")).payload.data).toEqual({ asks: [] });
    await harness.close();
  });

  test("todos: 剧本：todo_* 工具回 details.plan，_zu/todos/write 按 op 改计划回显或回原因码", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "todos:做计划" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    // 两次 todo_* 工具调用，每次的权威回都带 details.plan
    const ends = harness.frameAll((f) => f.payload.type === "tool_execution_end");
    expect(ends.map((f) => f.payload.toolName)).toEqual(["todo_add", "todo_update"]);
    const addEnd = ends[0].payload;
    expect(addEnd.toolCallId).toBe("toolcall-scripted-todo_add");
    expect(addEnd.result.details.plan.todos).toEqual([
      { id: TODO_SCRIPT_UPDATE_ID, title: TODO_SCRIPT_ADD_TITLE, status: "pending", origin: "agent" },
    ]);
    expect(String(addEnd.result.content[0].text)).toContain("loose drafts:");
    const updateEnd = ends[1].payload;
    expect(updateEnd.isError).toBe(false);
    expect(updateEnd.result.details.plan.todos[0].status).toBe("in_progress");
    // 结果消息与 tool_execution_end 的 details 一致（整条落会话文件）
    const resultMessages = harness.frameAll(
      (f) => f.payload.type === "message_end" && f.payload.message.role === "toolResult",
    );
    expect(resultMessages[0].payload.message.details).toEqual(addEnd.result.details);
    // 收尾文本在最后
    const assistantEnds = harness
      .frameAll((f) => f.payload.type === "message_end" && f.payload.message.role === "assistant")
      .map((f) => f.payload.message);
    expect(assistantEnds[assistantEnds.length - 1].content[0].text).toBe(TODO_SCRIPT_CLOSING_TEXT);

    // list：脚本的工具恒在（enabled true），计划是 update 后的现状
    harness.letter("s1", { id: "2", type: "_zu/todos/list" });
    expect((await harness.nextResponse("2")).payload.data).toEqual({
      enabled: true,
      plan: { v: 1, todos: [{ id: TODO_SCRIPT_UPDATE_ID, title: TODO_SCRIPT_ADD_TITLE, status: "in_progress", origin: "agent" }], groups: [] },
    });

    // write 的 add（面板自己的添加 origin user）：成功回写后的计划
    harness.letter("s1", { id: "3", type: "_zu/todos/write", op: { kind: "add", title: "用户新步", origin: "user" } });
    const written = await harness.nextResponse("3");
    expect(written.payload.success).toBe(true);
    expect(written.payload.data.plan.todos).toEqual([
      { id: TODO_SCRIPT_UPDATE_ID, title: TODO_SCRIPT_ADD_TITLE, status: "in_progress", origin: "agent" },
      { id: "t-2", title: "用户新步", status: "pending", origin: "user" },
    ]);
    // list 再读：write 落的事实
    harness.letter("s1", { id: "4", type: "_zu/todos/list" });
    expect((await harness.nextResponse("4")).payload.data.plan.todos[1]).toEqual({
      id: "t-2",
      title: "用户新步",
      status: "pending",
      origin: "user",
    });

    // write 的 update：勾选 done 的回显；再 promote 它成组（保留 id）
    harness.letter("s1", { id: "5", type: "_zu/todos/write", op: { kind: "update", id: "t-2", status: "done" } });
    const done = await harness.nextResponse("5");
    expect(done.payload.data.plan.todos[1].status).toBe("done");
    harness.letter("s1", { id: "6", type: "_zu/todos/write", op: { kind: "promote", id: "t-2" } });
    const promoted = await harness.nextResponse("6");
    expect(promoted.payload.data.plan.todos).toHaveLength(1);
    expect(promoted.payload.data.plan.groups).toEqual([
      { id: "g-1", title: "用户新步", todos: [{ id: "t-2", title: "用户新步", status: "done", origin: "user" }] },
    ]);

    // 失败：error 就是 core 的原因码，计划不动
    harness.letter("s1", { id: "7", type: "_zu/todos/write", op: { kind: "promote", id: "t-404" } });
    const failed = await harness.nextResponse("7");
    expect(failed.payload.success).toBe(false);
    expect(failed.payload.error).toBe("unknown-id");
    harness.letter("s1", { id: "8", type: "_zu/todos/list" });
    expect((await harness.nextResponse("8")).payload.data.plan).toEqual(promoted.payload.data.plan);
    await harness.close();
  });

  test("空会话的计划从零建：list 回空计划，write add 落第一条（计划节空态的入口）", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    // 没跑过 todos: 剧本：list 回 enabled true + 空计划（内存事实的初值）
    harness.letter("s1", { id: "1", type: "_zu/todos/list" });
    expect((await harness.nextResponse("1")).payload.data).toEqual({ enabled: true, plan: { v: 1, todos: [], groups: [] } });
    // 计划节空态「+」走的路：add 不要求计划已存在——它就是建计划的那个 op
    harness.letter("s1", { id: "2", type: "_zu/todos/write", op: { kind: "add", title: "从零的第一条", origin: "user" } });
    const written = await harness.nextResponse("2");
    expect(written.payload.success).toBe(true);
    expect(written.payload.data.plan.todos).toEqual([
      { id: "t-1", title: "从零的第一条", status: "pending", origin: "user" },
    ]);
    // list 再读：add 落下的事实
    harness.letter("s1", { id: "3", type: "_zu/todos/list" });
    expect((await harness.nextResponse("3")).payload.data.plan).toEqual(written.payload.data.plan);
    await harness.close();
  });

  test("subagents: 剧本：running+settled 种入名册，完成消息双路同文，_zu/subagents/* 读写同一份事实", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "subagents:派个活" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    // 两条刷新信号条目（派发在前、交付在后）：页面的名册刷新源，不轮询
    const signals = harness.frameAll(
      (f) =>
        f.payload.type === "entry_appended" &&
        (f.payload.entry.customType === "zu.dispatch" || f.payload.entry.customType === "zu.delivery"),
    );
    expect(signals.map((f) => f.payload.entry.customType)).toEqual(["zu.dispatch", "zu.delivery"]);
    expect(signals[0].payload.entry.data).toMatchObject({ runId: SUBAGENTS_RUN_RUNNING, agent: "scout" });
    expect(signals[1].payload.entry.data).toMatchObject({ runId: SUBAGENTS_RUN_SETTLED, status: "settled" });

    // 完成消息：message_end（role custom）到页面，custom_message 条目落快照，同文
    const completions = harness.frameAll(
      (f) => f.payload.type === "message_end" && f.payload.message.role === "custom",
    );
    expect(completions).toHaveLength(1);
    expect(completions[0].payload.message.customType).toBe("zu.subagent.completion");
    expect(completions[0].payload.message.display).toBe(true);
    expect(completions[0].payload.message.content[0].text).toBe(SUBAGENTS_COMPLETION_TEXT);
    // 来源运行 id 两路同带（横幅来源签的素材，issue_7）
    expect(completions[0].payload.message.details).toEqual({ runs: [SUBAGENTS_RUN_SETTLED] });
    harness.letter("s1", { id: "2", type: "get_entries" });
    const snapshot = (await harness.nextResponse("2")).payload.data.entries.filter(
      (e) => e.type === "custom_message" && e.customType === "zu.subagent.completion",
    );
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].content[0].text).toBe(SUBAGENTS_COMPLETION_TEXT);
    expect(snapshot[0].details).toEqual({ runs: [SUBAGENTS_RUN_SETTLED] });
    // 收尾文本在最后
    const assistantEnds = harness
      .frameAll((f) => f.payload.type === "message_end" && f.payload.message.role === "assistant")
      .map((f) => f.payload.message);
    expect(assistantEnds[assistantEnds.length - 1].content[0].text).toBe(SUBAGENTS_CLOSING_TEXT);

    // list：running + settled 各一份（后进先出照 startedAt 倒序不强制，脚本按种子顺序）
    harness.letter("s1", { id: "3", type: "_zu/subagents/list" });
    const list = await harness.nextResponse("3");
    expect(list.payload.data.runs.map((run) => [run.runId, run.status])).toEqual([
      [SUBAGENTS_RUN_RUNNING, "running"],
      [SUBAGENTS_RUN_SETTLED, "settled"],
    ]);
    expect(list.payload.data.runs[1]).toMatchObject({
      task: SUBAGENTS_TASK_SETTLED,
      verdict: "completed",
      output: SUBAGENTS_OUTPUT,
      collected: true,
    });

    // Q45 世代与能力位：在飞且可停的 running 行两样都带；落定行只带世代（能力位
    // 是投影字段，不落记录）——页面据 stopControl 画不画 Stop 钮
    const [runningRow, settledRow] = list.payload.data.runs;
    expect(runningRow.execution).toMatch(/^exec-/);
    expect(runningRow.stopControl).toEqual({ runId: SUBAGENTS_RUN_RUNNING, execution: runningRow.execution });
    expect(settledRow.execution).toMatch(/^exec-/);
    expect("stopControl" in settledRow).toBe(false);

    // 压扁转录通道已整条退役：这条命令不再在假后端实现（与真后端的 runtime.ts 同
    // 步）。转录的唯一来源是只读镜像面的 get_entries（见下方 subsession 镜像面测试）
    harness.letter("s1", { id: "4", type: "_zu/subagents/transcript", runId: SUBAGENTS_RUN_SETTLED });
    const retired = await harness.nextResponse("4");
    expect(retired.payload.success).toBe(false);
    expect(retired.payload.error).toContain("未实现");

    // abort（Q45）：带了过期的期望世代——不停、不改状态、不写条目，只回原因原话
    //（措辞逐字照 pi-harness/src/subagents.ts 的 staleExecutionMessage）
    harness.letter("s1", { id: "6s", type: "_zu/subagents/abort", runId: SUBAGENTS_RUN_RUNNING, execution: "exec-stale" });
    const staleAbort = await harness.nextResponse("6s");
    expect(staleAbort.payload.success).toBe(false);
    expect(staleAbort.payload.error).toBe(
      `stale execution for run ${SUBAGENTS_RUN_RUNNING}: expected exec-stale, live ${runningRow.execution}`,
    );
    expect(staleAbort.payload.data).toBeUndefined();
    // 被拒的那一行事实不变：仍 running、仍带着可停的能力位（没被顺手收回）
    harness.letter("s1", { id: "6l", type: "_zu/subagents/list" });
    const afterStale = (await harness.nextResponse("6l")).payload.data.runs.find((run) => run.runId === SUBAGENTS_RUN_RUNNING);
    expect(afterStale).toMatchObject({ status: "running" });
    expect(afterStale.stopControl).toEqual({ runId: SUBAGENTS_RUN_RUNNING, execution: runningRow.execution });

    // abort（Q45，与真后端同构）：running = 已 started，受理不等于落定——应答 status
    // 仍是 running（终态等 runner 返回），且不当场写交付条目
    const deliveryOfRunning = () =>
      harness.frameAll(
        (f) =>
          f.payload.type === "entry_appended" &&
          f.payload.entry.customType === "zu.delivery" &&
          f.payload.entry.data.runId === SUBAGENTS_RUN_RUNNING,
      );
    harness.letter("s1", { id: "6", type: "_zu/subagents/abort", runId: SUBAGENTS_RUN_RUNNING });
    const aborted = await harness.nextResponse("6");
    expect(aborted.payload.success).toBe(true);
    expect(aborted.payload.data).toEqual({ runId: SUBAGENTS_RUN_RUNNING, status: "running" });
    expect(deliveryOfRunning()).toHaveLength(0);
    // 下一次名册读取即结算（假后端的「runner 回了话」就装在这里）：status 变
    // aborted、settledAt/verdict 补上、能力位不再给，终态与交付条目同笔写
    harness.letter("s1", { id: "7", type: "_zu/subagents/list" });
    const settledRunning = (await harness.nextResponse("7")).payload.data.runs.find((run) => run.runId === SUBAGENTS_RUN_RUNNING);
    expect(settledRunning).toMatchObject({ status: "aborted", verdict: "aborted" });
    expect(typeof settledRunning.settledAt).toBe("number");
    expect("stopControl" in settledRunning).toBe(false);
    expect(deliveryOfRunning()).toHaveLength(1);
    // 再读不重发条目、不二次结算（已不是 running）：名册读取可幂等重入
    harness.letter("s1", { id: "7b", type: "_zu/subagents/list" });
    expect((await harness.nextResponse("7b")).payload.data.runs.find((run) => run.runId === SUBAGENTS_RUN_RUNNING)).toMatchObject({
      status: "aborted",
      verdict: "aborted",
      settledAt: settledRunning.settledAt,
    });
    expect(deliveryOfRunning()).toHaveLength(1);

    // dispatch：新运行 queued + 派发条目；缺字段显式失败
    harness.letter("s1", { id: "8", type: "_zu/subagents/dispatch", agent: "planner", task: "排个计划" });
    const dispatched = await harness.nextResponse("8");
    expect(dispatched.payload.data.run).toMatchObject({ agent: "planner", task: "排个计划", status: "queued" });
    const dispatchSignal = harness.frameAll(
      (f) =>
        f.payload.type === "entry_appended" &&
        f.payload.entry.customType === "zu.dispatch" &&
        f.payload.entry.data.agent === "planner",
    );
    expect(dispatchSignal).toHaveLength(1);
    harness.letter("s1", { id: "9", type: "_zu/subagents/dispatch", agent: "planner" });
    expect((await harness.nextResponse("9")).payload.success).toBe(false);

    // Q45：dispatch 的应答是记录本身（带世代、不带能力位，照 manager.spawn）；
    // 随后的 list 投影给 queued 行能力位——未 started 的排队运行同样可停
    harness.letter("s1", { id: "10", type: "_zu/subagents/list" });
    const queuedRow = (await harness.nextResponse("10")).payload.data.runs.find((run) => run.agent === "planner");
    expect(queuedRow).toMatchObject({ status: "queued" });
    expect(queuedRow.execution).toMatch(/^exec-/);
    expect(queuedRow.stopControl).toEqual({ runId: queuedRow.runId, execution: queuedRow.execution });
    expect("stopControl" in dispatched.payload.data.run).toBe(false);
    // queued（未 started）带匹配世代的 abort：照 manager 的 !entry.started 分支——
    // 取消它就是落定，同步写终态与交付条目，应答直接是 aborted（与 running 行相反）
    harness.letter("s1", { id: "11", type: "_zu/subagents/abort", runId: queuedRow.runId, execution: queuedRow.execution });
    const queuedAbort = await harness.nextResponse("11");
    expect(queuedAbort.payload.success).toBe(true);
    expect(queuedAbort.payload.data).toEqual({ runId: queuedRow.runId, status: "aborted" });
    // 落定的行不再带能力位：同一个世代不需要第二个 Stop
    harness.letter("s1", { id: "12", type: "_zu/subagents/list" });
    const reclaimed = (await harness.nextResponse("12")).payload.data.runs.find((run) => run.runId === queuedRow.runId);
    expect(reclaimed.status).toBe("aborted");
    expect("stopControl" in reclaimed).toBe(false);
    // 再拿已落定的世代来停：不匹配（live (none)），不会停到后来者
    harness.letter("s1", { id: "13", type: "_zu/subagents/abort", runId: queuedRow.runId, execution: queuedRow.execution });
    const lateAbort = await harness.nextResponse("13");
    expect(lateAbort.payload.success).toBe(false);
    expect(lateAbort.payload.error).toBe(
      `stale execution for run ${queuedRow.runId}: expected ${queuedRow.execution}, live (none)`,
    );
    await harness.close();
  });

  test("dispatch: 剧本：四个 dispatch 调用依次落定，条目与名册同源，未知 agent 照真后端报错", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "dispatch: 派发子代理" });
    await harness.nextResponse("1");
    await harness.next((f) => onSession("s1")(f) && f.payload.type === "agent_settled", "agent_settled");

    // 四次调用的消息对：assistant（toolCall dispatch）×4 + 工具结果 ×4，依次落定
    const calls = harness
      .frameAll((f) => onSession("s1")(f) && f.payload.type === "message_end" && f.payload.message.role === "assistant")
      .map((f) => f.payload.message.content.find((block) => block.type === "toolCall" && block.name === "dispatch"))
      .filter(Boolean);
    expect(calls.map((call) => call.arguments)).toEqual([
      { action: "spawn", agent: "scout", task: expect.any(String) },
      { action: "spawn", agent: "worker", task: expect.any(String), wait: true },
      { action: "abort", runId: DISPATCH_SCOUT_RUN_ID },
      { action: "spawn", agent: "ghost", task: DISPATCH_GHOST_TASK },
    ]);

    // execution_end 四连：① running 的 run、② settled 的 run（wait 认领 collected）、
    // ③ abort 的 runId+status、④ isError + details {}（文本逐字照真后端 unknownAgent）
    const ends = harness.frameAll((f) => onSession("s1")(f) && f.payload.type === "tool_execution_end" && f.payload.toolName === "dispatch");
    expect(ends).toHaveLength(4);
    const [spawnEnd, waitEnd, abortEnd, failEnd] = ends.map((f) => f.payload);
    expect(spawnEnd.isError).toBe(false);
    expect(spawnEnd.result.content[0].text).toBe(DISPATCH_SCOUT_RESULT_TEXT);
    expect(spawnEnd.result.details.run).toMatchObject({ runId: DISPATCH_SCOUT_RUN_ID, agent: "scout", status: "running" });
    expect(waitEnd.result.content[0].text).toBe(DISPATCH_WORKER_OUTPUT);
    expect(waitEnd.result.details.run).toMatchObject({ runId: expect.any(String), agent: "worker", status: "settled", collected: true });
    expect(abortEnd.result.content[0].text).toBe(`aborted ${DISPATCH_SCOUT_RUN_ID}`);
    expect(abortEnd.result.details).toEqual({ runId: DISPATCH_SCOUT_RUN_ID, status: "aborted" });
    expect(failEnd.isError).toBe(true);
    expect(failEnd.result.content[0].text).toBe(DISPATCH_UNKNOWN_AGENT_ERROR);
    expect(failEnd.result.details).toEqual({});

    // 刷新信号两条派发在前、两条交付在后：①② 的 zu.dispatch 落在各自 execution_end
    // 之前，worker 的 settled 交付与 scout 的 aborted 交付（③）随后
    const signals = harness
      .frameAll(
        (f) =>
          onSession("s1")(f) &&
          f.payload.type === "entry_appended" &&
          (f.payload.entry.customType === "zu.dispatch" || f.payload.entry.customType === "zu.delivery"),
      )
      .map((f) => [f.payload.entry.customType, f.payload.entry.data.runId ?? f.payload.entry.data.agent]);
    expect(signals).toEqual([
      ["zu.dispatch", DISPATCH_SCOUT_RUN_ID],
      ["zu.dispatch", DISPATCH_WORKER_RUN_ID],
      ["zu.delivery", DISPATCH_WORKER_RUN_ID],
      ["zu.delivery", DISPATCH_SCOUT_RUN_ID],
    ]);

    // 工具结果消息的 isError（④）与快照条目双路一致
    const failResult = harness.frameAll(
      (f) => onSession("s1")(f) && f.payload.type === "message_end" && f.payload.message.role === "toolResult" && f.payload.message.isError === true,
    );
    expect(failResult).toHaveLength(1);
    expect(failResult[0].payload.message.content[0].text).toBe(DISPATCH_UNKNOWN_AGENT_ERROR);

    // 收尾文本在最后
    const assistantEnds = harness
      .frameAll((f) => onSession("s1")(f) && f.payload.type === "message_end" && f.payload.message.role === "assistant" && f.payload.message.content.some((b) => b.type === "text"))
      .map((f) => f.payload.message);
    expect(assistantEnds[assistantEnds.length - 1].content[0].text).toBe(DISPATCH_CLOSING_TEXT);

    // 名册与工具结果同源：scout aborted、worker settled（_zu/subagents/list 可读）
    harness.letter("s1", { id: "2", type: "_zu/subagents/list" });
    const roster = (await harness.nextResponse("2")).payload.data.runs;
    const byAgent = new Map(roster.map((run) => [run.agent, run]));
    expect(byAgent.get("scout")).toMatchObject({ status: "aborted", verdict: "aborted" });
    expect(byAgent.get("worker")).toMatchObject({ status: "settled", verdict: "completed", collected: true, output: DISPATCH_WORKER_OUTPUT });
    await harness.close();
  });

  test("v2 交互：dispatch 的 model/thinking 覆写同词表校验；_zu/todos/write 的 runId 定向写运行计划", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "subagents:派个活" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    // dispatch 覆写：坏值与 loadout override 校验同词表同原话，不受理、不起运行
    harness.letter("s1", { id: "2", type: "_zu/subagents/dispatch", agent: "planner", task: "排计划", model: "no-slash" });
    const badModel = await harness.nextResponse("2");
    expect(badModel.payload.success).toBe(false);
    expect(badModel.payload.error).toBe(`override 模型必须是 "provider/model-id" 形式，收到 "no-slash"`);
    harness.letter("s1", { id: "3", type: "_zu/subagents/dispatch", agent: "planner", task: "排计划", thinking: "turbo" });
    const badThinking = await harness.nextResponse("3");
    expect(badThinking.payload.success).toBe(false);
    expect(badThinking.payload.error).toBe(`override thinking 档位 "turbo" 无效（可选 off/minimal/low/medium/high/xhigh/max）`);

    // 格式对但不在本会话模型目录里：照 set_model 的口径拒收（真后端同款——
    // 认不出的模型名会被静默换成主会话模型），不起运行
    harness.letter("s1", { id: "3b", type: "_zu/subagents/dispatch", agent: "planner", task: "排计划", model: "anthropic/claude-opus-4-8" });
    const unknownModel = await harness.nextResponse("3b");
    expect(unknownModel.payload.success).toBe(false);
    expect(unknownModel.payload.error).toBe('override 模型 "anthropic/claude-opus-4-8" 不在模型目录里');

    // 好值照常受理（真后端覆写只作用于这一次运行；假后端没有子会话，收下即过）
    harness.letter("s1", {
      id: "4",
      type: "_zu/subagents/dispatch",
      agent: "planner",
      task: "排计划",
      model: "scripted/scripted-max",
      thinking: "high",
    });
    const dispatched = await harness.nextResponse("4");
    expect(dispatched.payload.success).toBe(true);
    const run = dispatched.payload.data.run;
    expect(run.status).toBe("queued");

    // runId 定向写：queued 运行的计划按 runId 键控（缺席按空计划起），回写后现状
    harness.letter("s1", {
      id: "5",
      type: "_zu/todos/write",
      op: { kind: "add", title: "追上去", origin: "user" },
      runId: run.runId,
    });
    const appended = await harness.nextResponse("5");
    expect(appended.payload.success).toBe(true);
    expect(appended.payload.data.plan).toEqual({
      v: 1,
      todos: [{ id: "t-1", title: "追上去", status: "pending", origin: "user" }],
      groups: [],
    });
    // 名册行带同一份 plan（真后端由计划存储现读投影，假后端就是行上这份）
    harness.letter("s1", { id: "6", type: "_zu/subagents/list" });
    const listed = (await harness.nextResponse("6")).payload.data.runs.find((candidate) => candidate.runId === run.runId);
    expect(listed.plan).toEqual(appended.payload.data.plan);

    // 非 add op：明确错误，计划不动
    harness.letter("s1", { id: "7", type: "_zu/todos/write", op: { kind: "remove", id: "t-1" }, runId: run.runId });
    const nonAdd = await harness.nextResponse("7");
    expect(nonAdd.payload.success).toBe(false);
    expect(nonAdd.payload.error).toBe('only "add" ops are supported for a run\'s plan');

    // stale execution：与 abort/inject 同一句原话，拒受理且 plan 不动；带对世代受理
    harness.letter("s1", {
      id: "8",
      type: "_zu/todos/write",
      op: { kind: "add", title: "迟到的一笔" },
      runId: run.runId,
      execution: "exec-stale",
    });
    const stale = await harness.nextResponse("8");
    expect(stale.payload.success).toBe(false);
    expect(stale.payload.error).toBe(`stale execution for run ${run.runId}: expected exec-stale, live ${run.execution}`);
    harness.letter("s1", {
      id: "9",
      type: "_zu/todos/write",
      op: { kind: "add", title: "带对世代的一笔" },
      runId: run.runId,
      execution: run.execution,
    });
    const withExec = await harness.nextResponse("9");
    expect(withExec.payload.success).toBe(true);
    expect(withExec.payload.data.plan.todos.map((todo) => todo.title)).toEqual(["追上去", "带对世代的一笔"]);

    // 非 live（落定行 / 未知 runId）：run is not live
    harness.letter("s1", { id: "10", type: "_zu/todos/write", op: { kind: "add", title: "迟到" }, runId: SUBAGENTS_RUN_SETTLED });
    expect((await harness.nextResponse("10")).payload).toMatchObject({ success: false, error: "run is not live" });
    harness.letter("s1", { id: "11", type: "_zu/todos/write", op: { kind: "add", title: "没有这行" }, runId: "run-nope" });
    expect((await harness.nextResponse("11")).payload).toMatchObject({ success: false, error: "run is not live" });

    // captain 通道不受影响：不带 runId 写的还是会话自己的计划
    harness.letter("s1", { id: "12", type: "_zu/todos/write", op: { kind: "add", title: "会话自己的步" } });
    expect((await harness.nextResponse("12")).payload.data.plan.todos[0].title).toBe("会话自己的步");

    // 落定之后再写：queued 行被 abort 落定后不再 live
    harness.letter("s1", { id: "13", type: "_zu/subagents/abort", runId: run.runId, execution: run.execution });
    expect((await harness.nextResponse("13")).payload.data).toEqual({ runId: run.runId, status: "aborted" });
    harness.letter("s1", { id: "14", type: "_zu/todos/write", op: { kind: "add", title: "停了再写" }, runId: run.runId });
    expect((await harness.nextResponse("14")).payload).toMatchObject({ success: false, error: "run is not live" });

    await harness.close();
  });

  test("title: 剧本：first_input 立即上屏、generated 异步落、custom 改名永远赢、漂移不重生成", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "title:修复登录超时的问题" });
    // first_input 在受理时即写（先于应答与 turn 事件，对照真实 runtime）
    const first = await harness.next(
      (f) => f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.session_title" && f.payload.entry.data.source === "first_input",
      "first_input 条目",
    );
    expect(first.payload.entry.data).toEqual({ v: 1, title: "title:修复登录超时的问题", source: "first_input" });
    const mirror = await harness.next((f) => f.payload.type === "session_info_changed", "session_info_changed 镜像");
    expect(mirror.payload.name).toBe("title:修复登录超时的问题");
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "第一轮 agent_settled");
    // sidecar 桩：generated 异步落（delay 2ms 时 turn 先收），覆盖 first_input
    const gen = await harness.next(
      (f) => f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.session_title" && f.payload.entry.data.source === "generated",
      "generated 条目",
    );
    expect(gen.payload.entry.data.title).toBe("会话速写：title:修复登录超时的问题");
    // get_state 的 sessionName 镜像与 get_entries 快照
    harness.letter("s1", { id: "2", type: "get_state" });
    expect((await harness.nextResponse("2")).payload.data.sessionName).toBe("会话速写：title:修复登录超时的问题");
    harness.letter("s1", { id: "3", type: "get_entries" });
    const snapshot = (await harness.nextResponse("3")).payload.data.entries.filter((e) => e.customType === "zu.session_title");
    expect(snapshot.map((e) => e.data.source)).toEqual(["first_input", "generated"]);
    // 用户改名：custom 永远赢（条目先于应答，与真实 writeTitle 时序一致）
    harness.letter("s1", { id: "4", type: "set_session_name", name: "  我的会话  " });
    const custom = await harness.next(
      (f) => f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.session_title" && f.payload.entry.data.source === "custom",
      "custom 条目",
    );
    expect(custom.payload.entry.data.title).toBe("我的会话");
    expect((await harness.nextResponse("4")).payload.success).toBe(true);
    // 空白名拒绝
    harness.letter("s1", { id: "5", type: "set_session_name", name: "   " });
    expect((await harness.nextResponse("5")).payload.success).toBe(false);
    // 第二个 prompt 话题漂移：标题窗口不再开
    harness.letter("s1", { id: "6", type: "prompt", message: "title:完全不同的新话题" });
    await harness.nextResponse("6");
    await harness.next((f) => f.payload.type === "agent_settled", "第二轮 agent_settled");
    const all = harness.frameAll(
      (f) => f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.session_title",
    );
    expect(all.map((f) => f.payload.entry.data.source)).toEqual(["first_input", "generated", "custom"]);
    await harness.close();
  });

  test("title: sidecar 在途时改名——generated 写回被 CAS 抑制", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "title:original topic" });
    await harness.nextResponse("1");
    // 立刻改名（generated 桩 40ms 后才落）
    harness.letter("s1", { id: "2", type: "set_session_name", name: "抢先改名" });
    await harness.nextResponse("2");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");
    await new Promise((resolve) => setTimeout(resolve, 80));
    const titles = harness.frameAll(
      (f) => f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.session_title",
    );
    expect(titles.map((f) => f.payload.entry.data.source)).toEqual(["first_input", "custom"]);
    await harness.close();
  });

  test("title: 超长首条消息截断到 57+省略号", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    const message = `title:${"长".repeat(100)}`;
    harness.letter("s1", { id: "1", type: "prompt", message });
    const first = await harness.next(
      (f) => f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.session_title" && f.payload.entry.data.source === "first_input",
      "first_input 条目",
    );
    expect(first.payload.entry.data.title).toBe(`${message.slice(0, 57)}...`);
    await harness.nextResponse("1");
    await harness.close();
  });

  test("title: emoji 首条消息按 code point 截断，不切代理对", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    const message = `title:${"🚀".repeat(61)}`;
    harness.letter("s1", { id: "1", type: "prompt", message });
    const first = await harness.next(
      (f) => f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.session_title" && f.payload.entry.data.source === "first_input",
      "first_input 条目",
    );
    expect(first.payload.entry.data.title).toBe(`title:${"🚀".repeat(51)}...`);
    await harness.nextResponse("1");
    await harness.close();
  });

  test("visualize: 剧本：工具只回有界引用 details（before 分支），结果消息与快照同源", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "visualize:看交付物" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    // 调用与参数：type file + 工作区相对路径 + before + caption
    const start = harness.frameAll((f) => f.payload.type === "tool_execution_start");
    expect(start.map((f) => f.payload.toolName)).toEqual(["visualize"]);
    expect(start[0].payload.args).toEqual({
      type: "file",
      path: VISUALIZE_PATH,
      before: VISUALIZE_BEFORE_PATH,
      caption: VISUALIZE_CAPTION,
    });

    // 权威回：正文是 visualizeResult 的 before 分支文本，details 只带引用
    const end = harness.frameAll((f) => f.payload.type === "tool_execution_end");
    expect(end.map((f) => f.payload.toolCallId)).toEqual([VISUALIZE_TOOL_CALL_ID]);
    expect(end[0].payload.result).toEqual({
      content: [{ type: "text", text: VISUALIZE_RESULT_TEXT }],
      details: VISUALIZE_DETAILS,
      isError: false,
    });
    expect(end[0].payload.isError).toBe(false);

    // 结果消息与 end 的 content/details 逐字段一致（createToolResultMessage）；
    // 快照重放里同一条消息原样在场（整条落会话文件）
    const resultMessages = harness.frameAll(
      (f) => f.payload.type === "message_end" && f.payload.message.role === "toolResult",
    );
    expect(resultMessages).toHaveLength(1);
    expect(resultMessages[0].payload.message.content).toEqual(end[0].payload.result.content);
    expect(resultMessages[0].payload.message.details).toEqual(VISUALIZE_DETAILS);
    expect(resultMessages[0].payload.message.isError).toBe(false);
    harness.letter("s1", { id: "2", type: "get_entries" });
    const entries = (await harness.nextResponse("2")).payload.data.entries;
    const snapshot = entries.map((e) => e.message).find((m) => m?.role === "toolResult" && m.toolCallId === VISUALIZE_TOOL_CALL_ID);
    expect(snapshot.details).toEqual(VISUALIZE_DETAILS);

    // 收尾文本在最后
    const assistantEnds = harness
      .frameAll((f) => f.payload.type === "message_end" && f.payload.message.role === "assistant")
      .map((f) => f.payload.message);
    expect(assistantEnds[assistantEnds.length - 1].content[0].text).toBe(VISUALIZE_CLOSING_TEXT);
    await harness.close();
  });

  test("bulk: 剧本：BULK_PAIRS 对 user/assistant，时间戳逐一递增，无 entry_appended", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "bulk:填充" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");
    const ends = harness.frameAll((f) => f.payload.type === "message_end").map((f) => f.payload.message);
    // prompt 的用户消息 + BULK_PAIRS 对
    expect(ends.length).toBe(1 + BULK_PAIRS * 2);
    const stamps = ends.map((m) => m.timestamp);
    for (let i = 1; i < stamps.length; i += 1) expect(stamps[i]).toBeGreaterThan(stamps[i - 1]);
    expect(harness.frameAll((f) => f.payload.type === "entry_appended").length).toBe(0);
    expect(ends[ends.length - 1].content[0].text).toBe(`bulk 助手回复 ${String(BULK_PAIRS).padStart(2, "0")}`);
    await harness.close();
  });

  test("mermaid: 剧本：回复含带信标指令的 mermaid 围栏", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "mermaid:图" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");
    const deltas = harness.frameAll((f) => f.payload.type === "message_update")
      .map((f) => f.payload.assistantMessageEvent).filter((e) => e.type === "text_delta").map((e) => e.delta).join("");
    expect(deltas).toBe(MERMAID_REPLY_TEXT);
    expect(deltas).toContain("beacon.invalid/selftest");
    await harness.close();
  });

  test("STEER_SCRIPT_HISTORY=1：get_entries 返回两条预置历史", async () => {
    const harness = startHarness({ STEER_SCRIPT_HISTORY: "1" });
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "get_entries" });
    const reply = await harness.nextResponse("1");
    const entries = reply.payload.data.entries;
    expect(entries.length).toBe(2);
    expect(entries[0].parentId).toBeNull();
    expect(entries[1].parentId).toBe(entries[0].id);
    expect(reply.payload.data.leafId).toBe(entries[1].id);
    await harness.close();
  });

  test("模型与档位命令：目录、切换、档位与条目落账", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");

    harness.letter("s1", { id: "1", type: "get_available_models" });
    const modelsReply = await harness.nextResponse("1");
    expect(modelsReply.payload.data.models).toEqual(SCRIPTED_MODELS);

    // provider 的显示名走扩展层（Pi 原生目录只带 provider id）：与真后端同形，
    // 且覆盖目录里出现过的每个 provider
    harness.letter("s1", { id: "providers", type: "_zu/providers/list" });
    const providersReply = await harness.nextResponse("providers");
    expect(providersReply.payload.success).toBe(true);
    expect(providersReply.payload.data.providers).toEqual(SCRIPTED_PROVIDERS);
    const listed = new Set(providersReply.payload.data.providers.map((provider) => provider.id));
    expect(SCRIPTED_MODELS.every((model) => listed.has(model.provider))).toBe(true);

    harness.letter("s1", { id: "2", type: "get_available_thinking_levels" });
    const levelsReply = await harness.nextResponse("2");
    expect(levelsReply.payload.data.levels).toEqual(["off", "minimal", "low", "medium", "high"]);

    harness.letter("s1", { id: "3", type: "get_commands" });
    const commandsReply = await harness.nextResponse("3");
    expect(commandsReply.payload.data.commands[0].name).toBe("scripted");
    expect(commandsReply.payload.data.commands[0].sourceInfo).toBeTruthy();

    // 未知模型失败；已知模型成功并落 model_change 条目
    harness.letter("s1", { id: "4", type: "set_model", provider: "scripted", modelId: "nope" });
    expect((await harness.nextResponse("4")).payload.success).toBe(false);
    harness.letter("s1", { id: "5", type: "set_model", provider: "scripted", modelId: "scripted-max" });
    const setModelReply = await harness.nextResponse("5");
    expect(setModelReply.payload.success).toBe(true);
    expect(setModelReply.payload.data.id).toBe("scripted-max");

    harness.letter("s1", { id: "6", type: "set_thinking_level", level: "high" });
    expect((await harness.nextResponse("6")).payload).toEqual({
      id: "6",
      type: "response",
      command: "set_thinking_level",
      success: true,
    });
    // 档位变更事件与真实 Pi 同序（先事件后应答），按内容在帧里找
    expect(
      harness.frameAll((f) => onSession("s1")(f) && f.payload.type === "thinking_level_changed").length,
    ).toBe(1);

    harness.letter("s1", { id: "7", type: "get_state" });
    const state = await harness.nextResponse("7");
    expect(state.payload.data.model.id).toBe("scripted-max");
    expect(state.payload.data.thinkingLevel).toBe("high");

    // 两条状态条目都在会话记录里，parentId 链接正确
    harness.letter("s1", { id: "8", type: "get_entries" });
    const entriesReply = await harness.nextResponse("8");
    const types = entriesReply.payload.data.entries.map((e) => e.type);
    expect(types).toEqual(["model_change", "thinking_level_change"]);
    expect(entriesReply.payload.data.entries[0].parentId).toBeNull();
    expect(entriesReply.payload.data.entries[1].parentId).toBe(entriesReply.payload.data.entries[0].id);

    await harness.close();
  });

  test("无空格的整帧落 default 会话（公共频道，Pi RpcClient 兼容）", async () => {
    const harness = startHarness();
    // 不 open，直接发无地址的信纸（整行 JSON，没有前导空格）
    harness.proc.stdin.write('{"id":"1","type":"get_state"}\n');
    const reply = await harness.next((f) => f.address === "default", "default 会话的应答");
    expect(reply.payload).toMatchObject({ id: "1", type: "response", command: "get_state", success: true });
    expect(reply.payload.data.sessionId).toBe("default");
    await harness.close();
  });

  test("_zu/interrupt：中止在跑的剧本再起新 run（原子接管）", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    const onS1 = onSession("s1");
    harness.letter("s1", { id: "p", type: "prompt", message: "long:被打断的" });
    await harness.next((f) => onS1(f) && f.payload.type === "agent_start", "长剧本 agent_start");
    harness.letter("s1", { id: "i", type: "_zu/interrupt", message: "新的一句" });
    // 被打断的 run 先以 aborted 落定（interrupt 等落定后才应答），再收应答
    await harness.next(
      (f) => onS1(f) && f.payload.type === "agent_settled" && f.payload.aborted === true,
      "中止落定",
    );
    const reply = await harness.nextResponse("i");
    expect(reply.payload).toMatchObject({ command: "_zu/interrupt", success: true, data: { disposition: "started" } });
    // 新 run 起来，用户消息是打断的那句
    const userMsg = await harness.next(
      (f) => onS1(f) && f.payload.type === "message_end" && f.payload.message?.role === "user"
        && JSON.stringify(f.payload.message.content).includes("新的一句"),
      "打断消息进转录",
    );
    expect(userMsg).toBeTruthy();
    await harness.close();
  });

  test("_zu/interrupt 空消息回失败", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "i", type: "_zu/interrupt", message: "  " });
    const reply = await harness.nextResponse("i");
    expect(reply.payload.success).toBe(false);
    await harness.close();
  });

  // ── ask 停车 × 中断：对照 pi-harness 的 runtime-ask-dispose.test.ts（「dispose 与
  // interrupt 的分界」）与 runtime.ts 的 runInterrupt。单纯 abort 不结算停车提问是
  // 真后端的刻意设计（ask 的 execute 故意忽略 abort）；interrupt 受理的第一步是
  // supersedeAll。脚本后端照同一形状走 ──
  const askReceipt = (f) => onSession("s1")(f) && f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.ask.answer";
  const askToolEnd = (f) => onSession("s1")(f) && f.payload.type === "tool_execution_end" && f.payload.toolCallId === ASK_TOOL_CALL_ID;
  // 终止 drain 的裁决数据（v3：channel.state 通知取代 status 应答）：按折叠后的 state 等一条快照
  const stateOf = (harness, id, state) => harness.next((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.address === id && f.payload.state === state, `state ${state}`);

  test("ask 停车期间 abort：提问保持待答、不写收据、run 不落定；之后的答案照常活投递", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    const onS1 = onSession("s1");
    harness.letter("s1", { id: "p", type: "prompt", message: "ask:被中断的" });
    await harness.nextResponse("p");
    await harness.next((f) => onS1(f) && f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.ask", "zu.ask 公告");

    // abort 立即应答，但停车提问不动：没有收据、工具不结束、本轮不落定
    harness.letter("s1", { id: "a", type: "abort" });
    await harness.nextResponse("a");
    await harness.expectNone(
      (f) => onS1(f) && ["agent_settled", "agent_end", "tool_execution_end"].includes(f.payload.type),
      "abort 之后的收束帧",
      400,
    );
    expect(harness.frameAll(askReceipt)).toHaveLength(0);
    harness.letter("s1", { id: "pend", type: "_zu/ask/pending" });
    expect((await harness.nextResponse("pend")).payload.data).toEqual({ asks: [{ toolCallId: ASK_TOOL_CALL_ID, args: { questions: ASK_QUESTIONS } }] });
    // 终止 drain 的裁决数据：仍在跑（turn 在跑）、待答计数如实——等人走 state "waiting"
    expect((await stateOf(harness, "s1", "waiting")).payload).toMatchObject({ data: { live: { running: true, turnRunning: true, pendingAskCount: 1 } } });

    // 之后的答案照常活投递：写收据、唤醒工具、以 answers envelope 的工具结果收束，本轮落定
    const response = { action: "accept", answers: [{ kind: "option", labels: ["SQLite"] }, { kind: "custom", text: "再说" }] };
    harness.letter("s1", { id: "ans", type: "_zu/ask/answer", toolCallId: ASK_TOOL_CALL_ID, response });
    const receipt = await harness.next(askReceipt, "zu.ask.answer 收据");
    expect(receipt.payload.entry.data).toEqual({ toolCallId: ASK_TOOL_CALL_ID, response });
    expect((await harness.nextResponse("ans")).payload.data).toEqual({ delivered: "live" });
    const end = await harness.next(askToolEnd, "工具结果");
    expect(end.payload.result.details).toEqual({ kind: "answers", answers: response.answers });
    await harness.next((f) => onS1(f) && f.payload.type === "agent_settled", "agent_settled");
    expect((await stateOf(harness, "s1", "ready")).payload).toMatchObject({ data: { live: { running: false, pendingAskCount: 0 } } });
    await harness.close();
  });

  test("ask 停车期间 _zu/interrupt：先以 supersede 结算停车提问（收据 + pending ack），上一轮落定后才应答 started，新 run 真正起跑", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    const onS1 = onSession("s1");
    harness.letter("s1", { id: "p", type: "prompt", message: "ask:被打断的" });
    await harness.nextResponse("p");
    await harness.next((f) => onS1(f) && f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.ask", "zu.ask 公告");

    const sentAt = Date.now();
    harness.letter("s1", { id: "i", type: "_zu/interrupt", message: "新的一句" });
    // 结算次序照真后端 runInterrupt：supersedeAll（收据）→ 工具回 pending ack → 本轮落定 → 应答
    const receipt = await harness.next(askReceipt, "supersede 收据");
    expect(receipt.payload.entry.data).toEqual({ toolCallId: ASK_TOOL_CALL_ID, response: ASK_SUPERSEDE_RESPONSE });
    const ack = await harness.next(askToolEnd, "pending ack 工具结果");
    expect(ack.payload.result).toEqual({ content: [{ type: "text", text: ASK_ACK_TEXT }], details: { kind: "ack" } });
    expect(ack.payload.isError).toBe(false);
    const turnEnd = await harness.next((f) => onS1(f) && f.payload.type === "turn_end" && f.payload.message?.role === "assistant", "被打断回合的 turn_end");
    expect(turnEnd.payload.toolResults.map((message) => message.details)).toEqual([{ kind: "ack" }]);
    const settled = await harness.next((f) => onS1(f) && f.payload.type === "agent_settled", "被打断的 run 落定");
    expect(settled.payload.aborted).toBe(true);
    const reply = await harness.nextResponse("i");
    expect(reply.payload).toMatchObject({ command: "_zu/interrupt", success: true, data: { disposition: "started" } });
    // 先落定再应答；停车提问当场结算，不等满兜底时限（此前要等满 5 秒）
    expect(harness.frames.indexOf(settled)).toBeLessThan(harness.frames.indexOf(reply));
    expect(Date.now() - sentAt).toBeLessThan(2000);

    // 新 run 真的起来了：用户消息是打断的那句
    await harness.next(
      (f) => onS1(f) && f.payload.type === "message_end" && f.payload.message?.role === "user" && JSON.stringify(f.payload.message.content).includes("新的一句"),
      "打断消息进转录",
    );
    const newRunSettled = await harness.next((f) => onS1(f) && f.payload.type === "agent_settled", "新 run 落定");
    expect(newRunSettled.payload.aborted).toBe(false);

    // 信箱已清；之后的 prompt 照常开跑
    harness.letter("s1", { id: "pend", type: "_zu/ask/pending" });
    expect((await harness.nextResponse("pend")).payload.data).toEqual({ asks: [] });
    harness.letter("s1", { id: "p2", type: "prompt", message: "之后的一句" });
    expect((await harness.nextResponse("p2")).payload.data).toEqual({ disposition: "started" });
    await harness.next(
      (f) => onS1(f) && f.payload.type === "message_end" && f.payload.message?.role === "user" && JSON.stringify(f.payload.message.content).includes("之后的一句"),
      "下一条 prompt 开跑",
    );
    const again = await harness.next((f) => onS1(f) && f.payload.type === "agent_settled", "下一条 prompt 落定");
    expect(again.payload.aborted).toBe(false);
    await harness.close();
  });

  test("ask 停车期间发普通 prompt：停车提问以 supersede 结算，新消息接管本轮接着跑（照真后端：受理即 supersedeAll）", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    const onS1 = onSession("s1");
    harness.letter("s1", { id: "p", type: "prompt", message: "ask:被打断的" });
    await harness.nextResponse("p");
    await harness.next((f) => onS1(f) && f.payload.type === "entry_appended" && f.payload.entry.customType === "zu.ask", "zu.ask 公告");

    harness.letter("s1", { id: "q", type: "prompt", message: "新的一句" });
    // 受理即结算（照真后端 supersedeAll 先于 prompt 落地）：收据 + pending ack
    const receipt = await harness.next(askReceipt, "supersede 收据");
    expect(receipt.payload.entry.data).toEqual({ toolCallId: ASK_TOOL_CALL_ID, response: ASK_SUPERSEDE_RESPONSE });
    expect((await harness.nextResponse("q")).payload.data).toEqual({ disposition: "queued" });
    const ack = await harness.next(askToolEnd, "pending ack 工具结果");
    expect(ack.payload.result.details).toEqual({ kind: "ack" });
    // 没有被中止：接管本轮的新消息紧跟着进转录、作为下一轮跑完，run 才落定
    await harness.next(
      (f) => onS1(f) && f.payload.type === "message_end" && f.payload.message?.role === "user" && JSON.stringify(f.payload.message.content).includes("新的一句"),
      "接管本轮的消息进转录",
    );
    const settled = await harness.next((f) => onS1(f) && f.payload.type === "agent_settled", "run 落定");
    expect(settled.payload.aborted).toBe(false);
    // 信箱已清；之后的 prompt 照常开跑
    harness.letter("s1", { id: "pend", type: "_zu/ask/pending" });
    expect((await harness.nextResponse("pend")).payload.data).toEqual({ asks: [] });
    harness.letter("s1", { id: "p2", type: "prompt", message: "之后的一句" });
    expect((await harness.nextResponse("p2")).payload.data).toEqual({ disposition: "started" });
    await harness.next(
      (f) => onS1(f) && f.payload.type === "message_end" && f.payload.message?.role === "user" && JSON.stringify(f.payload.message.content).includes("之后的一句"),
      "下一条 prompt 开跑",
    );
    await harness.next((f) => onS1(f) && f.payload.type === "agent_settled", "下一条 prompt 落定");
    await harness.close();
  });

  test("_zu/interrupt：上一轮迟迟不落定时回失败应答，不回不启动任何东西的 started", async () => {
    // 白盒（进程内嵌）：把会话摆成「上一轮还在跑」。正常剧本在 abort 旗标与
    // supersede 之后都会及时落定，走不到兜底分支——这里直接钉住它的应答形状
    const previousTimeout = process.env.STEER_SCRIPT_INTERRUPT_TIMEOUT_MS;
    process.env.STEER_SCRIPT_INTERRUPT_TIMEOUT_MS = "50";
    try {
      const frames = [];
      let markReply;
      const replied = new Promise((resolve) => {
        markReply = resolve;
      });
      const harness = createHarness((route, line) => {
        const payload = JSON.parse(line);
        frames.push({ route, payload });
        if (payload.type === "response" && payload.id === "i") markReply(payload);
      });
      harness.handleFrame("/host", JSON.stringify({ op: "channel.open", address: "s1", params: { cwd: "/tmp" } }));
      const session = harness.sessions.get("s1");
      session.streaming = true;

      harness.handleFrame("s1", JSON.stringify({ id: "i", type: "_zu/interrupt", message: "新的一句" }));
      // 应答文案照真后端 runInterrupt 受理失败的那一条
      expect(await replied).toMatchObject({ id: "i", command: "_zu/interrupt", success: false, error: "interrupt 未被受理" });
      expect(frames.some((f) => f.payload.type === "agent_start")).toBe(false);
      session.streaming = false;
      harness.disposeAll();
    } finally {
      if (previousTimeout === undefined) delete process.env.STEER_SCRIPT_INTERRUPT_TIMEOUT_MS;
      else process.env.STEER_SCRIPT_INTERRUPT_TIMEOUT_MS = previousTimeout;
    }
  });

  test("_zu/queue/rebuild：引导队列做成恰好这份列表", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    const onS1 = onSession("s1");
    harness.letter("s1", { id: "a", type: "steer", message: "甲" });
    await harness.nextResponse("a");
    harness.letter("s1", { id: "b", type: "steer", message: "乙" });
    await harness.nextResponse("b");
    harness.letter("s1", { id: "r", type: "_zu/queue/rebuild", entries: [{ text: "丙" }] });
    const reply = await harness.nextResponse("r");
    expect(reply.payload).toMatchObject({ command: "_zu/queue/rebuild", success: true, data: { steering: ["丙"] } });
    // 最终 queue_update 只剩丙
    const lastQueue = harness.frameAll((f) => onS1(f) && f.payload.type === "queue_update").at(-1);
    expect(lastQueue.payload.steering).toEqual(["丙"]);
    await harness.close();
  });

  test("_zu/queue/rebuild 形状不对回失败", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "r", type: "_zu/queue/rebuild", entries: [{ noText: 1 }] });
    const reply = await harness.nextResponse("r");
    expect(reply.payload.success).toBe(false);
    await harness.close();
  });

  // 只读镜像面（<captainId>/<runId> 地址，v3 不再带 subsession: 前缀）。形状逐条对齐真后端
  // （pi-harness/src/subagent-mirror.ts + mux.ts 的 attachMirror）：进张、字段名、
  // 错误文案不许两边各说各话（本仓库自检面的纪律）。
  test("镜像面：open 不带 loading、channel.state 从名册现算、写面统一拒、close 不碰 captain", async () => {
    const harness = startHarness();
    await openSession(harness, "cap-1");
    harness.letter("cap-1", { id: "1", type: "prompt", message: "subagents:派个活" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    const mirrorId = mirrorAddress("cap-1", SUBAGENTS_RUN_RUNNING);
    harness.host({ op: "channel.open", address: mirrorId, params: { cwd: "/work/proj" } });
    const openReply = await harness.next(
      (f) => f.address === "/host" && f.payload.op === "channel.open" && f.payload.address === mirrorId,
      "镜像 open 应答",
    );
    // 应答就是「同地址的 {op, address, ok:true}」（同 mux）；cwd 值不被解释
    expect(openReply.payload).toEqual({ op: "channel.open", address: mirrorId, ok: true });
    // 镜像**不发 loading**：真 attachMirror 不经 onProgress（协议 §4.2）
    expect(harness.frameAll((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.address === mirrorId && f.payload.data?.boot !== undefined)).toHaveLength(0);

    // 活态从名册记录现算（取代旧 status / activity）：在飞→state running，data.live 的
    // running/turnRunning 同真，只读面其余恒否；summary 是人话（照 SubagentMirror.status()）
    const activity = await harness.next(
      (f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.address === mirrorId,
      "镜像 channel.state 通知",
    );
    expect(activity.payload).toMatchObject({
      op: "channel.state", address: mirrorId, state: "running", summary: "子代理运行中",
      data: { live: {
        running: true, turnRunning: true, bashRunning: false, compacting: false,
        pendingUICount: 0, pendingAskCount: 0, subagentRunning: false, lastTurnFailed: false,
      } },
    });
    expect(typeof activity.payload.lastActiveAt).toBe("number");
    expect(activity.payload.lastActiveAt).toBe(activity.payload.data.live.lastActiveAt);

    // get_entries：给的是**原样 Pi 会话条目**（parentId 链 + leafId），不是压扁面
    harness.letter(mirrorId, { id: "m1", type: "get_entries" });
    const entries = await harness.nextResponse("m1");
    expect(entries.address).toBe(mirrorId);
    expect(entries.payload).toMatchObject({ type: "response", command: "get_entries", success: true });
    const rows = entries.payload.data.entries;
    expect(rows.map((row) => [row.type, row.message.role])).toEqual([["message", "user"]]);
    expect(rows[0].message.content).toBe(SUBAGENTS_TASK_RUNNING);
    expect(rows[0].parentId).toBe(null);
    expect(entries.payload.data.leafId).toBe(rows[0].id);

    // get_state：事实字段（假后端不落盘，故无 sessionFile）+ readOnly: true（镜像
    // 一处盖戳，页面据此走只读形态；与真后端 subagent-mirror.ts 同形）
    harness.letter(mirrorId, { id: "m2", type: "get_state" });
    expect((await harness.nextResponse("m2")).payload.data).toEqual({
      sessionId: SUBAGENTS_RUN_RUNNING, messageCount: 1, readOnly: true,
    });

    // 写面逐条统一拒：同一句文案，不假装「这条命令不认识」
    const writes = [
      { id: "w1", type: "prompt", message: "改一下" },
      { id: "w2", type: "steer", message: "拐一下" },
      { id: "w3", type: "abort" },
      { id: "w4", type: "set_model", provider: "p", modelId: "m" },
      { id: "w5", type: "_zu/subagents/abort", runId: SUBAGENTS_RUN_RUNNING },
    ];
    for (const write of writes) harness.letter(mirrorId, write);
    for (const write of writes) {
      const reply = await harness.nextResponse(write.id);
      expect(reply.payload).toEqual({
        id: write.id, type: "response", command: write.type, success: false,
        error: SUBAGENT_MIRROR_READ_ONLY_ERROR,
      });
    }

    // close：同串 ok（镜像表项即刻释放，不看 graceMs：没有在途工作可等）
    harness.host({ op: "channel.close", address: mirrorId, params: { graceMs: 2000 } });
    const close = await harness.next(
      (f) => f.address === "/host" && f.payload.op === "channel.close" && f.payload.address === mirrorId,
      "镜像 close 应答",
    );
    expect(close.payload).toEqual({ op: "channel.close", address: mirrorId, ok: true });
    // 不牵连：captain 的会话面照旧（名册仍可读），镜像表项已摸
    harness.letter("cap-1", { id: "8", type: "_zu/subagents/list" });
    const roster = await harness.nextResponse("8");
    expect(roster.payload.success).toBe(true);
    expect(roster.payload.data.runs.map((run) => run.runId)).toContain(SUBAGENTS_RUN_RUNNING);
    harness.letter(mirrorId, { id: "9", type: "get_entries" });
    const afterClose = await harness.nextResponse("9");
    expect(afterClose.payload).toMatchObject({ success: false, error: "session not opened" });
    await harness.close();
  });

  test("镜像面：非法地址与不在名册的 run 显式失败（文案逐字同真后端）", async () => {
    const harness = startHarness();
    await openSession(harness, "cap-2");
    harness.letter("cap-2", { id: "1", type: "prompt", message: "subagents:派个活" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    // 形状不对（runId 段里还有 '/'）：照 SubagentMirror 构造器的抛错原话
    const badShape = "cap-2/one/two";
    harness.host({ op: "channel.open", address: badShape, params: { cwd: "/work/proj" } });
    expect((await harness.next(
      (f) => f.payload.op === "channel.open" && f.payload.address === badShape, "非法地址的 open 应答",
    )).payload).toEqual({ op: "channel.open", address: badShape, ok: false, error: `invalid subagent mirror address: ${badShape}` });

    // 地址合法但名册没这条 run：不创建、不拿空快照冒充成功
    const unknown = "cap-2/run-404";
    harness.host({ op: "channel.open", address: unknown, params: { cwd: "/work/proj" } });
    expect((await harness.next(
      (f) => f.payload.op === "channel.open" && f.payload.address === unknown, "未知 run 的 open 应答",
    )).payload).toEqual({
      op: "channel.open", address: unknown, ok: false,
      error: "run run-404 is not in the roster of captain cap-2",
    });

    // captain 本身不在本机（没有可查的名册）：同样显式失败
    const noCaptain = "ghost-9/run-1";
    harness.host({ op: "channel.open", address: noCaptain, params: { cwd: "/work/proj" } });
    expect((await harness.next(
      (f) => f.payload.op === "channel.open" && f.payload.address === noCaptain, "无 captain 的 open 应答",
    )).payload).toEqual({
      op: "channel.open", address: noCaptain, ok: false,
      error: "no subagent roster available for captain ghost-9",
    });

    // params.cwd 缺省不拒（v3 的 params 可为空对象）：夹具回进程工作目录，镜像本就不解释 cwd
    expect(await openSession(harness, mirrorAddress("cap-2", SUBAGENTS_RUN_SETTLED), "")).toMatchObject({
      op: "channel.open", ok: true,
    });
    harness.host({ op: "channel.close", address: mirrorAddress("cap-2", SUBAGENTS_RUN_SETTLED) });
    await harness.next((f) => f.address === "/host" && f.payload.op === "channel.close", "close 应答");
    await harness.close();
  });
  // subagent-fail: 剧本（A.9）：往同一份名册再加一条 status "failed" 的落定运行。
  // 镜像的 lastTurnFailed 只从运行记录现算（不读会话文件），所以「失败红点」这条
  // 事实必须有名册里的一条真失败行才钉得住——selftest 的 SUBSESSION 组据此断。
  test("subagent-fail: 剧本：名册多一条 failed 终态行，镜像 channel.state 亮 error、转录以 error 收场", async () => {
    const harness = startHarness();
    await openSession(harness, "cap-3");
    harness.letter("cap-3", { id: "1", type: "prompt", message: "subagents:派个活" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");
    harness.letter("cap-3", { id: "2", type: "prompt", message: "subagent-fail:看看失败行" });
    await harness.nextResponse("2");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled 2");

    // 两个剧本各自的行都在（幂等按 runId 判，不看数组非空）
    harness.letter("cap-3", { id: "3", type: "_zu/subagents/list" });
    const runs = (await harness.nextResponse("3")).payload.data.runs;
    expect(runs.map((run) => [run.runId, run.status])).toEqual([
      [SUBAGENTS_RUN_RUNNING, "running"],
      [SUBAGENTS_RUN_SETTLED, "settled"],
      [SUBAGENTS_RUN_FAILED, "failed"],
    ]);
    const failedRow = runs.find((run) => run.runId === SUBAGENTS_RUN_FAILED);
    // 终态行不可停：后端不给能力位（页面据此不画 Stop 钮，Q45）
    expect("stopControl" in failedRow).toBe(false);
    expect(failedRow.verdict).toBe("failed");
    // 刷新条目照真后端 appendCaptainNote 同路：failed 行带派发与交付各一条
    const deliveries = harness.frameAll(
      (f) =>
        f.payload.entry?.customType === "zu.delivery" &&
        f.payload.entry.data.runId === SUBAGENTS_RUN_FAILED,
    );
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].payload.entry.data).toMatchObject({ status: "failed", verdict: "failed" });

    // 镜像面活态：running 不亮、lastTurnFailed 亮 → state "error"（页签的 busy / failed 红点由此而来）
    const mirrorId = mirrorAddress("cap-3", SUBAGENTS_RUN_FAILED);
    expect(await openSession(harness, mirrorId)).toMatchObject({ op: "channel.open", address: mirrorId, ok: true });
    const activity = await harness.next(
      (f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.address === mirrorId,
      "失败镜像 channel.state",
    );
    expect(activity.payload).toMatchObject({
      op: "channel.state", address: mirrorId, state: "error",
      data: { live: { running: false, turnRunning: false, lastTurnFailed: true } },
    });
    expect(activity.payload.summary).toBeUndefined();

    // 转录：user（任务）+ assistant 以 stopReason "error" 收场，errorMessage 是失败原因
    harness.letter(mirrorId, { id: "m1", type: "get_entries" });
    const entries = (await harness.nextResponse("m1")).payload.data.entries;
    expect(entries.map((row) => row.message.role)).toEqual(["user", "assistant"]);
    expect(entries[0].message.content).toBe(SUBAGENTS_TASK_FAILED);
    expect(entries[1].message.stopReason).toBe("error");
    expect(entries[1].message.errorMessage).toBe(SUBAGENTS_FAILED_OUTPUT);

    // 终止裁决：终态行不在飞（data.live.running false，关页签即 settled，不问用户）
    expect(activity.payload.data.live.running).toBe(false);
    await harness.close();
  });

  test("skill: 剧本：用户消息按 SDK 展开形落账，快照同文；未知技能透传原文", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");

    // 命令广告里有样例技能（source "skill"）：页面的乐观行凭它提前按参数显示
    harness.letter("s1", { id: "0", type: "get_commands" });
    const commands = (await harness.nextResponse("0")).payload.data.commands;
    expect(commands.some((c) => c.source === "skill" && c.name === `skill:${SKILL_NAME}`)).toBe(true);

    const command = "/skill:scripted-skill 请按技能办";
    harness.letter("s1", { id: "1", type: "prompt", message: command });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    // 用户 message_end 的文本是展开形（拼接逐字对齐 SDK 的 _expandSkillCommand），
    // 参数落在闭合标签之后的 \n\n 之后；期望串不借 expandScriptedSkill 直接写死，
    // 防止「实现与期望同一处写错」的自证
    const expected =
      `<skill name="${SKILL_NAME}" location="${SKILL_LOCATION}">\n` +
      `References are relative to ${SKILL_BASE_DIR}.\n\n${SKILL_BODY}\n</skill>\n\n请按技能办`;
    expect(expandScriptedSkill(command)).toBe(expected);
    const userEnds = harness
      .frameAll((f) => f.payload.type === "message_end" && f.payload.message.role === "user")
      .map((f) => f.payload.message);
    expect(userEnds).toHaveLength(1);
    // 无图消息的 content 就是文本串（userMessage 夹具与真实 SDK 同形）
    expect(userEnds[0].content).toBe(expected);
    expect(expected.endsWith("\n\n请按技能办")).toBe(true);

    // 快照重放同文：整条消息原样落账（timestamp 一致，页面靠它对齐实时行）
    harness.letter("s1", { id: "2", type: "get_entries" });
    const entries = (await harness.nextResponse("2")).payload.data.entries;
    const snapshotUser = entries.map((e) => e.message).find((m) => m?.role === "user");
    expect(snapshotUser.content).toBe(expected);

    await harness.close();
  });

  test("skill: 剧本：未知技能原样透传（用户消息就是敲入的命令），无参命令不带参数尾巴", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "/skill:nope 参数" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");
    const userEnds = harness
      .frameAll((f) => f.payload.type === "message_end" && f.payload.message.role === "user")
      .map((f) => f.payload.message);
    expect(userEnds).toHaveLength(1);
    expect(userEnds[0].content).toBe("/skill:nope 参数");

    const harness2 = startHarness();
    await openSession(harness2, "s2");
    harness2.letter("s2", { id: "1", type: "prompt", message: "/skill:scripted-skill" });
    await harness2.nextResponse("1");
    await harness2.next((f) => f.payload.type === "agent_settled", "agent_settled");
    const bare = harness2
      .frameAll((f) => f.payload.type === "message_end" && f.payload.message.role === "user")
      .map((f) => f.payload.message);
    expect(bare[0].content).toBe(expandScriptedSkill("/skill:scripted-skill"));
    expect(bare[0].content.endsWith("</skill>")).toBe(true);
    await harness2.close();
    await harness.close();
  });

  test("剧本清单 ↔ scriptFor 一一对应：SCENARIO_GROUPS 的每条消息都选中预期的剧本", () => {
    // 清单在 pi-app/src/dev/gallery/shared.ts（样板页的剧本菜单），分派在 scriptFor
    // ——两边手写，这里钉住不漂移：带前缀的必须选中一个非默认剧本（前缀打错字会
    // 静默落回默认文本），无前缀的必须是默认剧本。
    for (const group of SCENARIO_GROUPS) {
      for (const item of group.items) {
        const kind = scriptFor(item.message).kind;
        if (scenarioPrefix(item.message) === "") expect(kind).toBe("text");
        else expect(kind).not.toBe("text");
      }
    }
    // 关键前缀逐条点名（新增剧本时在此补一行，与清单同段）
    expect(scriptFor("dispatch: 派发子代理").kind).toBe("dispatch");
    expect(scriptFor("subagents: 派发").kind).toBe("subagents");
    expect(scriptFor("todos: 写个计划").kind).toBe("todos");
    // 无中生有的前缀落回默认文本，不吃掉相邻前缀
    expect(scriptFor("dispatchx: nope").kind).toBe("text");
    expect(scriptFor("随便说点什么").kind).toBe("text");
  });
});

// 进程内嵌：pi-app 的设计样板页在浏览器里 import 本文件、用 createHarness 起同一份
// 后端（docs/pi-app-v2-design.md §13）。这里钉住两件事——嵌入 API 走得通，以及文件
// 在 main() 之外不碰 node 专属 API（碰了样板页连求值都过不去）。
describe("scripted-pi-harness：进程内嵌", () => {
  test("createHarness：hello → channel.open → loading 两阶段 → open ok，与会话命令，同步可取", () => {
    const frames = [];
    const harness = createHarness((address, line) => frames.push({ address, payload: JSON.parse(line) }));
    /** 发一帧并取它同步引出的帧（控制面与宿主路由都在 handleFrame 返回前应答） */
    const sent = (address, payload) => {
      const before = frames.length;
      harness.handleFrame(address, JSON.stringify(payload));
      return frames.slice(before);
    };

    const hello = sent("/process", { op: "hello" });
    expect(hello).toEqual([{ address: "/process", payload: { op: "hello", ok: true, piVersion: "scripted", protocolVersion: 3 } }]);

    const opened = sent("/host", { op: "channel.open", address: "embed-1", params: { cwd: "/work/proj" } });
    expect(opened.map((f) => f.payload.op)).toEqual(["channel.state", "channel.state", "channel.open"]);
    expect(opened.map((f) => f.address)).toEqual(["/host", "/host", "/host"]);
    expect(opened[0].payload.data.boot.phase).toBe("models");
    expect(opened[1].payload.data.boot.phase).toBe("resources");
    expect(opened[2].payload).toEqual({ op: "channel.open", address: "embed-1", ok: true });

    const before = frames.length;
    harness.handleFrame("embed-1", JSON.stringify({ id: "1", type: "get_state" }));
    const reply = frames.slice(before);
    expect(reply).toHaveLength(1);
    expect(reply[0].address).toBe("embed-1");
    expect(reply[0].payload).toMatchObject({ id: "1", command: "get_state", success: true });
    expect(reply[0].payload.data.sessionId).toBe("embed-1");

    // disposeAll 幂等，之后会话不复存在
    harness.disposeAll();
    harness.disposeAll();
    expect(harness.sessions.size).toBe(0);
  });

  test("main() 之外不碰 node 专属 API：没有静态 node: import，process 只经守卫过的入口", () => {
    const source = readFileSync(SCRIPT_PATH, "utf8");
    const mainStart = source.indexOf("\nfunction main() {");
    expect(mainStart).toBeGreaterThan(0);
    const head = source.slice(0, mainStart);
    const tail = source.slice(source.indexOf("\n}\n", mainStart) + 3);
    // main() 之后只剩主流程块：node:url 在那里按需动态取，且以 process 的存在为门
    expect(tail).toContain('await import("node:url")');
    expect(tail).toContain('typeof process !== "undefined"');
    // main() 之前：静态 node: import 一处都不许有（浏览器里求值即抛）
    expect(/^import\s[^\n]*from\s+"node:/m.test(head)).toBe(false);
    // main() 之前出现 process. / Buffer. 的代码行，必须自带「有 process 才取」的守卫
    const offenders = head
      .split("\n")
      .map((line, index) => ({ line: index + 1, text: line }))
      .filter(({ text }) => /(^|[^.\w$])(process\.|Buffer\.)/.test(text))
      .filter(({ text }) => !/^\s*(\/\/|\*)/.test(text))
      .filter(({ text }) => !/typeof process[^\n]*!== "undefined"/.test(text))
      .map(({ line, text }) => `${line}: ${text.trim()}`);
    expect(offenders).toEqual([]);
  });
});


// ── 样板会话（gallery）：富转录预设与样板数据 ──────────────────────────
// 进程内直驱（同步可取）：open 一条 gallery 开头的会话，按信纸 id 断言应答。
// 转录预设经真实归约的行型断言在 pi-app 侧做（sanity 脚本与组件测试），这里
// 断言线上的条目形状与确定性——归约消费的字段逐一钉住。
describe("scripted-pi-harness：样板会话（gallery）", () => {
  /** 进程内开一条会话并收集帧：handleFrame 同步应答，按信纸 id 取应答 */
  function embedded(cwd = "/work/proj") {
    const frames = [];
    const harness = createHarness((address, line) => frames.push({ address, payload: JSON.parse(line) }));
    /** 发一帧宿主/控制路由的请求，取它同步引出的帧 */
    const control = (address, payload) => {
      const before = frames.length;
      harness.handleFrame(address, JSON.stringify(payload));
      return frames.slice(before);
    };
    /** 发一条会话信纸并取它的应答（handleCommand 在首个 await 前同步出应答） */
    const letter = (sessionId, payload) => {
      const before = frames.length;
      harness.handleFrame(sessionId, JSON.stringify(payload));
      return frames.slice(before);
    };
    const replyOf = (sessionId, commandId) =>
      frames.find((f) => f.address === sessionId && f.payload.id === commandId)?.payload;
    /** 宿主路由的请求（channel.open / channel.close） */
    const host = (payload) => control("/host", payload);
    host({ op: "channel.open", address: "gallery-1", params: { cwd } });
    return { harness, frames, control, host, letter, replyOf };
  }

  function galleryEntries(embeddedState) {
    embeddedState.letter("gallery-1", { id: "snap", type: "get_entries" });
    const reply = embeddedState.replyOf("gallery-1", "snap");
    expect(reply.success).toBe(true);
    return reply.data;
  }

  test("loading 两阶段：gallery 给三 provider、三新面与多条诊断；非 gallery 的载荷不含三新面", () => {
    const frames = [];
    const harness = createHarness((address, line) => frames.push({ address, payload: JSON.parse(line) }));

    harness.handleFrame("/host", JSON.stringify({ op: "channel.open", address: "gallery-1", params: { cwd: "/work/proj" } }));
    const models = frames.find((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.data?.boot?.phase === "models").payload;
    // 信封是 /host channel.state（state loading），旧 progress 的字段原样在 data.boot 里
    expect(models).toEqual({
      op: "channel.state",
      address: "gallery-1",
      state: "loading",
      data: {
        boot: {
          phase: "models",
          elapsedMs: 1,
          providers: ["anthropic", "deepseek", "bailian"],
          models: GALLERY_MODELS.length,
        },
      },
    });
    const resources = frames.find((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.data?.boot?.phase === "resources").payload.data.boot;
    expect(resources.tools).toEqual(expect.arrayContaining(["bash", "read", "edit", "write"]));
    expect(resources.mcps).toEqual(["github", "sqlite"]);
    expect(resources.subagents).toEqual(["scout", "worker", "planner"]);
    expect(resources.skillWarnings).toHaveLength(2);
    expect(resources.skillWarnings[0].path).toBe("/work/proj/.agents/skills/surge/SKILL.md");
    expect(resources.extensionErrors).toHaveLength(1);
    expect(resources.contextFiles).toEqual(["/work/proj/AGENTS.md", "/work/proj/pi-app/AGENTS.md"]);

    // 非 gallery 会话：载荷保持原样（三新面键不出场，警告与错误单条/空）
    frames.length = 0;
    harness.handleFrame("/host", JSON.stringify({ op: "channel.open", address: "s1", params: { cwd: "/work/proj" } }));
    const plainResources = frames.find((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.data?.boot?.phase === "resources").payload.data.boot;
    expect(Object.keys(plainResources).sort()).toEqual(
      ["contextFiles", "elapsedMs", "extensionErrors", "extensions", "phase", "skillWarnings", "skills", "trusted"].sort(),
    );
    expect(plainResources.contextFiles).toEqual(["/work/proj/AGENTS.md"]);
    expect(plainResources.skillWarnings).toHaveLength(1);
    expect(plainResources.extensionErrors).toEqual([]);
    const plainModels = frames.find((f) => f.address === "/host" && f.payload.op === "channel.state" && f.payload.data?.boot?.phase === "models").payload;
    expect(plainModels).toEqual({ op: "channel.state", address: "s1", state: "loading", data: { boot: { phase: "models", elapsedMs: 1, providers: ["scripted"], models: 3 } } });
    harness.disposeAll();
  });

  test("运行态 channel.state 随行保留装载载荷（照 mux 的 lastBoot）：会话带 data.boot，镜像不带", () => {
    const frames = [];
    const harness = createHarness((address, line) => frames.push({ address, payload: JSON.parse(line) }));

    harness.handleFrame("/host", JSON.stringify({ op: "channel.open", address: "s1", params: { cwd: "/work/proj" } }));
    const loadingBoot = frames.find((f) => f.address === "/host" && f.payload.state === "loading" && f.payload.data?.boot?.phase === "resources").payload.data.boot;
    // 心跳拍的活态（或任一出站后的拍）：data 是 { boot, live }，boot 与装载通知里那份逐字相同
    // ——宿主整份替换 stateData，不随行就等于把保留值丢了（页面热重开后 onBootFacts 订阅即读）
    harness.sessions.get("s1").pushActivity();
    const live = frames.filter((f) => f.address === "/host" && f.payload.address === "s1" && f.payload.data?.live);
    expect(live.length).toBeGreaterThan(0);
    for (const f of live) {
      expect(f.payload.data.boot).toEqual(loadingBoot);
      expect(f.payload.data.live.running).toBe(false);
    }
    // open 计数：进程内也读得到（子进程跑法看 stderr 的 [mux] open）
    expect(harness.openCounts.get("s1")).toBe(1);
    harness.handleFrame("/host", JSON.stringify({ op: "channel.open", address: "s1" }));
    expect(harness.openCounts.get("s1")).toBe(2);
    // 镜像：open 不带 loading、活态也不随行 boot（SUBSESSION 组断言 stateData 不含 boot）。
    // 镜像要名册里有在飞运行才建得起来：经 _zu/subagents/dispatch 同步种一条（runId 从应答取）
    harness.handleFrame("s1", JSON.stringify({ id: "d1", type: "_zu/subagents/dispatch", agent: "scout", task: "在飞的 queued 行" }));
    const dispatched = frames.find((f) => f.address === "s1" && f.payload.id === "d1").payload.data.run.runId;
    const mirrorId = `s1/${dispatched}`;
    harness.handleFrame("/host", JSON.stringify({ op: "channel.open", address: mirrorId, params: { cwd: "/work/proj" } }));
    harness.mirrors.get(mirrorId).pushActivity();
    const mirrorStates = frames.filter((f) => f.address === "/host" && f.payload.address === mirrorId && f.payload.op === "channel.state");
    expect(mirrorStates.length).toBeGreaterThan(0);
    for (const f of mirrorStates) expect(f.payload.data.boot).toBeUndefined();
    expect(harness.openCounts.get(mirrorId)).toBe(1);
    harness.disposeAll();
  });

  test("富转录预设：条目型覆盖、parentId 链完整、时间戳严格递增、两次构建逐字节一致", () => {
    const state = embedded();
    const { entries, leafId } = galleryEntries(state);

    // 条目型覆盖：消息、压缩、模型切换、扩展自定义条目、custom_message
    const tally = entries.reduce((acc, entry) => ((acc[entry.type] = (acc[entry.type] ?? 0) + 1), acc), {});
    expect(tally).toEqual({ message: 68, compaction: 1, model_change: 1, custom: 9, custom_message: 3 });
    expect(leafId).toBe(entries[entries.length - 1].id);

    // parentId 链完整：从 leaf 走回根恰好收齐全量条目（无断链、无环）
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    let cursor = byId.get(leafId);
    const chain = [];
    while (cursor) {
      chain.push(cursor);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    chain.reverse();
    expect(chain).toHaveLength(entries.length);

    // 时间戳严格递增：条目 timestamp 与消息 timestamp（行身份键）都不许撞
    let lastMs = 0;
    for (const entry of chain) {
      const ms = Date.parse(entry.timestamp);
      expect(ms).toBeGreaterThan(lastMs);
      if (entry.message) expect(entry.message.timestamp).toBeGreaterThan(lastMs);
      lastMs = Math.max(lastMs, ms, entry.message?.timestamp ?? 0);
    }

    // 确定性：另一条 gallery 会话的预设逐字节一致（无随机、不取 Date.now()）。
    // 唯一会话间不同的是 dispatch 样例 details.run.captainId（指回本会话，↗ 开
    // 只读页签要用真 id）——比对前按会话身份归一化；时间轴与内容零漂移照钉。
    const normalize = (text) => text.replaceAll('"captainId":"gallery-1"', '"captainId":"<gid>"').replaceAll('"captainId":"gallery-2"', '"captainId":"<gid>"');
    state.host({ op: "channel.open", address: "gallery-2", params: { cwd: "/work/proj" } });
    state.letter("gallery-2", { id: "snap2", type: "get_entries" });
    const again = state.replyOf("gallery-2", "snap2").data;
    expect(again.entries.map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id));
    expect(normalize(JSON.stringify(again.entries))).toBe(normalize(JSON.stringify(entries)));

    // 非 gallery 会话的快照不变：空转录起步
    state.host({ op: "channel.open", address: "s1", params: { cwd: "/work/proj" } });
    state.letter("s1", { id: "plain", type: "get_entries" });
    expect(state.replyOf("s1", "plain").data).toEqual({ entries: [], leafId: null });
    state.harness.disposeAll();
  });

  test("预设静默：open 样板会话时 open-ok 之前会话路由零帧；历史只进快照，在跑的任务照常滴答", async () => {
    // 滴答调快（与子进程用例同一档）：在跑的开发服务器每拍约 40ms 追加一行
    const previousDelay = process.env.STEER_SCRIPT_DELAY_MS;
    process.env.STEER_SCRIPT_DELAY_MS = "2";
    try {
      const state = embedded();
      // 从 open 帧到 open-ok：只有 /host 路由的 loading 两阶段与应答。样板页先订阅再
      // open，构造期若往会话频道发帧它真收得到——此前任务种子经 bgStart / bgFinish
      // 在这里发了 5 帧（3 条 entry_appended 带构造期墙钟时间戳 + 完成通知的消息对）
      expect(state.frames.map((f) => `${f.address} ${f.payload.op}`)).toEqual(["/host channel.state", "/host channel.state", "/host channel.open"]);
      expect(state.frames[2].payload).toMatchObject({ op: "channel.open", address: "gallery-1", ok: true });

      // 预设的四条任务历史只在快照里：起跑 ×2、落定 ×1、完成通知 ×1，时间戳都在预设时间轴上
      const taskEntries = galleryEntries(state).entries.filter(
        (entry) => entry.customType === "zu.task" || entry.customType === "zu.task.completion",
      );
      expect(taskEntries.map((entry) => [entry.type, entry.data?.phase])).toEqual([
        ["custom", "started"],
        ["custom", "started"],
        ["custom", "exited"],
        ["custom_message", undefined],
      ]);
      expect(taskEntries.every((entry) => Date.parse(entry.timestamp) >= GALLERY_BASE_MS)).toBe(true);
      expect(taskEntries.map((entry) => Date.parse(entry.timestamp))).toEqual([...taskEntries.map((entry) => Date.parse(entry.timestamp))].sort((a, b) => a - b));

      // 页面的任务清单取自 _zu/tasks/list（权威），不靠预设期间的事件：两条都在，
      // 起跑时刻最近的在前（在跑的那条取「现在之前一会儿」）
      const listTasks = (commandId) => {
        state.letter("gallery-1", { id: commandId, type: "_zu/tasks/list" });
        return state.replyOf("gallery-1", commandId).data.tasks;
      };
      const before = listTasks("tasks-before");
      expect(before.map((task) => [task.taskId, task.status])).toEqual([
        [BG_SERVER_TASK, "running"],
        [BG_BUILD_TASK, "exited"],
      ]);

      // 在跑的那条没有被预设静默波及：预设落完照常滴答，输出实时增长
      await new Promise((resolve) => setTimeout(resolve, 150));
      const after = listTasks("tasks-after");
      const grew = after.find((task) => task.taskId === BG_SERVER_TASK);
      expect(grew.status).toBe("running");
      expect(grew.bytes).toBeGreaterThan(before.find((task) => task.taskId === BG_SERVER_TASK).bytes);
      state.harness.disposeAll();
    } finally {
      if (previousDelay === undefined) delete process.env.STEER_SCRIPT_DELAY_MS;
      else process.env.STEER_SCRIPT_DELAY_MS = previousDelay;
    }
  });

  test("预设的行型形状：工具结果、ask 收据、skill 展开形、计划备注、子代理交付、压缩与切换", () => {
    const state = embedded();
    const { entries } = galleryEntries(state);
    const messages = entries.filter((entry) => entry.type === "message").map((entry) => entry.message);
    const toolResults = messages.filter((message) => message.role === "toolResult");
    const toolCallOf = (toolCallId) => {
      for (const message of messages) {
        if (message.role !== "assistant") continue;
        const block = message.content.find((candidate) => candidate.type === "toolCall" && candidate.id === toolCallId);
        if (block) return { message, block };
      }
      return undefined;
    };
    const resultOf = (toolCallId) => toolResults.find((message) => message.toolCallId === toolCallId);

    // 工具回合：思考块 + 调用块 + 结果消息（形状与各剧本夹具逐字段一致）
    const bashOk = resultOf(GALLERY_TOOL_CALL_IDS.bashOk);
    expect(bashOk.content).toEqual([{ type: "text", text: BASH_OUTPUT }]);
    expect(bashOk.isError).toBe(false);
    expect(toolCallOf(GALLERY_TOOL_CALL_IDS.bashOk).block.arguments).toEqual({ command: BASH_COMMAND });
    expect(toolCallOf(GALLERY_TOOL_CALL_IDS.bashOk).message.content[0].type).toBe("thinking");

    const bashFail = resultOf(GALLERY_TOOL_CALL_IDS.bashFail);
    expect(bashFail.isError).toBe(true);
    expect(bashFail.content).toEqual([{ type: "text", text: BASH_FAIL_TEXT }]);

    const truncated = resultOf(GALLERY_TOOL_CALL_IDS.bashTruncated);
    expect(truncated.details).toEqual({ truncation: BASH_TRUNCATION, fullOutputPath: BASH_FULL_OUTPUT_PATH });

    // 长命令与多行脚本：三个相邻的 bash 回合，命令原文（含换行缩进）与多行输出同源
    const bashChain = resultOf(GALLERY_TOOL_CALL_IDS.bashChain);
    expect(bashChain.isError).toBe(false);
    expect(bashChain.content).toEqual([{ type: "text", text: BASH_CHAIN_OUTPUT }]);
    expect(toolCallOf(GALLERY_TOOL_CALL_IDS.bashChain).block.arguments).toEqual({ command: BASH_CHAIN_COMMAND });
    const bashHeredoc = resultOf(GALLERY_TOOL_CALL_IDS.bashHeredoc);
    expect(bashHeredoc.isError).toBe(false);
    expect(bashHeredoc.content).toEqual([{ type: "text", text: BASH_HEREDOC_OUTPUT }]);
    expect(toolCallOf(GALLERY_TOOL_CALL_IDS.bashHeredoc).block.arguments).toEqual({ command: BASH_HEREDOC_COMMAND });
    const bashScript = resultOf(GALLERY_TOOL_CALL_IDS.bashScript);
    expect(bashScript.isError).toBe(false);
    expect(bashScript.content).toEqual([{ type: "text", text: BASH_SCRIPT_OUTPUT }]);
    expect(toolCallOf(GALLERY_TOOL_CALL_IDS.bashScript).block.arguments).toEqual({ command: BASH_SCRIPT_COMMAND });

    const read = resultOf(GALLERY_TOOL_CALL_IDS.read);
    expect(read.details).toEqual({ truncation: READ_TRUNCATION });
    expect(read.content[0].text).toBe(READ_TEXT);

    const edit = resultOf(GALLERY_TOOL_CALL_IDS.edit);
    expect(edit.details).toEqual({ diff: EDIT_DIFF, patch: EDIT_PATCH, firstChangedLine: EDIT_FIRST_CHANGED_LINE });
    expect(toolCallOf(GALLERY_TOOL_CALL_IDS.edit).block.arguments).toEqual({ path: EDIT_ARGS.path, edits: EDIT_ARGS.edits });

    const write = resultOf(GALLERY_TOOL_CALL_IDS.write);
    expect(write.content).toEqual([{ type: "text", text: WRITE_RESULT_TEXT }]);
    expect(write.details).toBeUndefined();

    const visualize = resultOf(GALLERY_TOOL_CALL_IDS.visualize);
    expect(visualize.details).toEqual({ ...VISUALIZE_DETAILS });
    expect(visualize.content[0].text).toBe(VISUALIZE_RESULT_TEXT);

    // 富 Markdown 正文：思考块 + 列表/代码/表格/公式/mermaid 的主要分支
    const markdownMessage = messages.find(
      (message) => message.role === "assistant" && message.content.some((block) => block.type === "text" && block.text.includes("```mermaid")),
    );
    expect(markdownMessage.content[0]).toEqual({ type: "thinking", thinking: THINKING_THOUGHTS_TEXT });
    const markdownText = markdownMessage.content.find((block) => block.type === "text").text;
    expect(markdownText).toBe(GALLERY_MARKDOWN_REPLY);
    expect(GALLERY_MARKDOWN_REPLY).toContain("| --- |");
    expect(GALLERY_MARKDOWN_REPLY).toContain("$");
    expect(GALLERY_MARKDOWN_REPLY).toContain("$$");
    expect(GALLERY_MARKDOWN_REPLY).toContain("```ts");

    // ask 既定答案：公告条目、收据条目与工具结果三件同源
    const customEntries = entries.filter((entry) => entry.type === "custom");
    const announce = customEntries.find((entry) => entry.customType === "zu.ask");
    expect(announce.data).toEqual({ toolCallId: GALLERY_TOOL_CALL_IDS.ask, args: { questions: ASK_QUESTIONS } });
    const receipt = customEntries.find((entry) => entry.customType === "zu.ask.answer");
    expect(receipt.data).toEqual({ toolCallId: GALLERY_TOOL_CALL_IDS.ask, response: GALLERY_ASK_RESPONSE });
    const askResult = resultOf(GALLERY_TOOL_CALL_IDS.ask);
    expect(askResult.details).toEqual({ kind: "answers", answers: GALLERY_ASK_RESPONSE.answers });
    expect(askResult.content[0].text).toContain("SQLite");
    expect(askResult.content[0].text).toContain("User has answered your questions");

    // 计划备注（zu.plan.note，display true）与共享计划的现值同源
    const planNote = entries.find((entry) => entry.type === "custom_message" && entry.customType === "zu.plan.note");
    expect(planNote.display).toBe(true);
    expect(planNote.content).toEqual([{ type: "text", text: galleryPlanNoteText(GALLERY_PLAN_NOTE_TITLE) }]);

    // 子代理交付（zu.subagent.completion）与名册种子同源；名册可读
    const completion = entries.find(
      (entry) => entry.type === "custom_message" && entry.customType === "zu.subagent.completion",
    );
    expect(completion.display).toBe(true);
    expect(completion.content[0].text).toBe(SUBAGENTS_COMPLETION_TEXT);
    expect(completion.details).toEqual({ runs: [SUBAGENTS_RUN_SETTLED] });
    state.letter("gallery-1", { id: "roster", type: "_zu/subagents/list" });
    const runs = state.replyOf("gallery-1", "roster").data.runs;
    expect(runs.map((run) => [run.runId, run.status])).toEqual([
      [SUBAGENTS_RUN_RUNNING, "running"],
      [SUBAGENTS_RUN_SETTLED, "settled"],
    ]);
    expect(runs[0].execution).toBe(GALLERY_EXECUTIONS.running);
    // 名册时刻取 now 相对值（时长上计划节头行，不挂转录的预设时间轴）——先于下面的
    // toMatchObject 读：bun 的 toMatchObject 会把 expect.any 匹配器对象写回被测字段
    const runningFor = Date.now() - runs[0].startedAt;
    expect(runningFor).toBeGreaterThanOrEqual(GALLERY_RUNNING_FOR_MS - 1000);
    expect(runningFor).toBeLessThan(60_000);
    expect(runs[1].settledAt - runs[1].startedAt).toBe(35_000);
    expect(runs[1]).toMatchObject({ verdict: "completed", output: SUBAGENTS_OUTPUT, settledAt: expect.any(Number) });
    // scout 带计划投影（agent → todos 两级视图的样例数据）；worker 不带（只有头行的样例）
    expect(runs[0].plan).toEqual(GALLERY_SCOUT_PLAN);
    expect(runs[1].plan).toBeUndefined();

    // Dispatch 工具行（三条已落定的样例）：结果与名册种子同源，task 完全相等
    // （页面卡片的关联规则③据此对上），failed 例 details {}
    const dispatchScout = resultOf(GALLERY_TOOL_CALL_IDS.dispatchScout);
    expect(dispatchScout.isError).toBe(false);
    expect(dispatchScout.content).toEqual([{ type: "text", text: `dispatched scout as ${SUBAGENTS_RUN_RUNNING}` }]);
    expect(dispatchScout.details.run).toMatchObject({ runId: SUBAGENTS_RUN_RUNNING, agent: "scout", task: SUBAGENTS_TASK_RUNNING, status: "running" });
    expect(toolCallOf(GALLERY_TOOL_CALL_IDS.dispatchScout).block.arguments).toEqual({ agent: "scout", task: SUBAGENTS_TASK_RUNNING });

    const dispatchWorker = resultOf(GALLERY_TOOL_CALL_IDS.dispatchWorker);
    expect(dispatchWorker.isError).toBe(false);
    expect(dispatchWorker.content).toEqual([{ type: "text", text: SUBAGENTS_OUTPUT }]);
    expect(dispatchWorker.details.run).toMatchObject({ runId: SUBAGENTS_RUN_SETTLED, agent: "worker", status: "settled", collected: true });
    expect(toolCallOf(GALLERY_TOOL_CALL_IDS.dispatchWorker).block.arguments).toEqual({ agent: "worker", task: SUBAGENTS_TASK_SETTLED, wait: true });

    const dispatchGhost = resultOf(GALLERY_TOOL_CALL_IDS.dispatchGhost);
    expect(dispatchGhost.isError).toBe(true);
    expect(dispatchGhost.content).toEqual([{ type: "text", text: DISPATCH_UNKNOWN_AGENT_ERROR }]);
    expect(dispatchGhost.details).toEqual({});

    // 因果位置：三条 dispatch 行都在子代理交付横幅（zu.subagent.completion）之前
    const indexOfEntryBy = (predicate) => entries.findIndex(predicate);
    const completionIndex = indexOfEntryBy((entry) => entry.type === "custom_message" && entry.customType === "zu.subagent.completion");
    const dispatchScoutIndex = indexOfEntryBy((entry) => entry.type === "message" && entry.message.toolCallId === GALLERY_TOOL_CALL_IDS.dispatchScout);
    const dispatchWorkerIndex = indexOfEntryBy((entry) => entry.type === "message" && entry.message.toolCallId === GALLERY_TOOL_CALL_IDS.dispatchWorker);
    const dispatchGhostIndex = indexOfEntryBy((entry) => entry.type === "message" && entry.message.toolCallId === GALLERY_TOOL_CALL_IDS.dispatchGhost);
    expect(dispatchScoutIndex).toBeGreaterThan(-1);
    expect(dispatchScoutIndex).toBeLessThan(completionIndex);
    expect(dispatchWorkerIndex).toBeLessThan(completionIndex);
    expect(dispatchGhostIndex).toBeLessThan(completionIndex);

    // details.run 是转录内容：startedAt 是预设时间轴上的确定值（逐字节可复现），
    // captainId 指回本会话
    expect(typeof dispatchScout.details.run.startedAt).toBe("number");
    expect(dispatchScout.details.run.startedAt).toBeLessThan(Date.parse(entries[0].timestamp) + 10 * 60_000);
    expect(dispatchScout.details.run.captainId).toBe("gallery-1");

    // skill 调用按 SDK 展开形落账（快照与线上同文）
    const skillUser = messages.find((message) => message.role === "user" && typeof message.content === "string" && message.content.includes("<skill"));
    expect(skillUser.content).toBe(expandScriptedSkill(GALLERY_SKILL_COMMAND));

    // 会话标题（zu.session_title，custom 来源）与 get_state 的 sessionName 同值
    const titleEntry = customEntries.find((entry) => entry.customType === "zu.session_title");
    expect(titleEntry.data).toEqual({ v: 1, title: GALLERY_SESSION_NAME, source: "custom" });
    state.letter("gallery-1", { id: "state", type: "get_state" });
    const stateReply = state.replyOf("gallery-1", "state").data;
    expect(stateReply.sessionName).toBe(GALLERY_SESSION_NAME);
    expect(stateReply.model.id).toBe(GALLERY_MODEL_CHANGE.modelId);

    // 模型切换：切换条目之前有 deepseek 的产出、之后全是 claude 的产出
    const modelChange = entries.find((entry) => entry.type === "model_change");
    expect(modelChange.provider).toBe(GALLERY_MODEL_CHANGE.provider);
    expect(modelChange.modelId).toBe(GALLERY_MODEL_CHANGE.modelId);
    const changeIndex = entries.findIndex((entry) => entry.id === modelChange.id);
    const beforeSwitch = entries.find(
      (entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.provider === "deepseek",
    );
    expect(beforeSwitch).toBeDefined();
    expect(entries.findIndex((entry) => entry.id === beforeSwitch.id)).toBeLessThan(changeIndex);
    const afterSwitch = entries.slice(changeIndex + 1).map((entry) => entry.message).filter((message) => message?.role === "assistant");
    expect(afterSwitch.length).toBeGreaterThan(0);
    for (const message of afterSwitch) expect(message.provider).toBe(GALLERY_MODEL_CHANGE.provider);
    state.harness.disposeAll();
  });

  test("模型目录：三 provider 显示名（deepseek 同名演示），set_model 收目录内任一模型", () => {
    const state = embedded();
    state.letter("gallery-1", { id: "models", type: "get_available_models" });
    expect(state.replyOf("gallery-1", "models").data.models).toEqual(GALLERY_MODELS);

    state.letter("gallery-1", { id: "providers", type: "_zu/providers/list" });
    const providers = state.replyOf("gallery-1", "providers").data.providers;
    expect(providers).toEqual(GALLERY_PROVIDERS);
    // 显示名与 id 同串（deepseek）→ 页面只画一行；中文显示名（bailian）→ 两行
    const deepseek = providers.find((provider) => provider.id === "deepseek");
    expect(deepseek.name).toBe(deepseek.id);
    expect(providers.find((provider) => provider.id === "bailian").name).toBe("百炼");
    const listed = new Set(providers.map((provider) => provider.id));
    expect(GALLERY_MODELS.every((model) => listed.has(model.provider))).toBe(true);

    // 目录内任一模型可切（含非首 provider），切完落 model_change 条目
    state.letter("gallery-1", { id: "set", type: "set_model", provider: "bailian", modelId: "qwen3-max" });
    const setReply = state.replyOf("gallery-1", "set");
    expect(setReply.success).toBe(true);
    expect(setReply.data.id).toBe("qwen3-max");
    state.letter("gallery-1", { id: "entries", type: "get_entries" });
    const types = state.replyOf("gallery-1", "entries").data.entries.map((entry) => entry.type);
    expect(types[types.length - 1]).toBe("model_change");
    state.letter("gallery-1", { id: "set2", type: "set_model", provider: "scripted", modelId: "scripted-mini" });
    expect(state.replyOf("gallery-1", "set2").success).toBe(false);
    state.harness.disposeAll();
  });

  test("装载六面：投影带树深度与锁定集，set 按双粒度折叠，定稿后整条拒绝", () => {
    const state = embedded();
    state.letter("gallery-1", { id: "get", type: "_zu/loadout/get" });
    const loadout = state.replyOf("gallery-1", "get").data;
    expect(loadout.editable).toBe(true);
    const faces = loadout.faces;
    // 六面键序即面板分区次序
    expect(Object.keys(faces)).toEqual(["context", "skills", "tools", "mcps", "extensions", "subagents"]);
    // 树深度：技能跨项目与插件 cache 两个根（版本段供折叠），子代理覆盖 builtin 与文件
    expect(faces.context.items).toEqual(expect.arrayContaining(["/work/proj/AGENTS.md", "/work/proj/pi-app/AGENTS.md"]));
    expect(Object.keys(faces.skills.paths)).toEqual(["scripted-skill", "surge", "daily", "commit-lint"]);
    expect(faces.skills.paths.daily).toContain("/0.5.3/skills/daily/SKILL.md");
    expect(faces.skills.locked).toEqual(["scripted-skill"]);
    // 来源：五面各带一张（上下文不带）——用户作用域下技能有约定目录与 npm 包两个提供方，
    // 工具归注册它的扩展，MCP 归 mcp.json，子代理的 builtin 定义归内置
    expect(faces.context.origins).toBeUndefined();
    expect(faces.skills.origins).toEqual({
      "scripted-skill": { scope: "builtin", kind: "builtin", id: "builtin" },
      surge: { scope: "user", kind: "ecosystem", id: "/Users/demo/.agents/skills", label: "~/.agents/skills", detail: "/Users/demo/.agents/skills" },
      daily: { scope: "user", kind: "package", id: "npm:@zcode-official/daily@0.5.3", label: "@zcode-official/daily", via: "npm" },
      "commit-lint": { scope: "project", kind: "ecosystem", id: "/work/proj/.agents/skills", label: ".agents/skills", detail: "/work/proj/.agents/skills" },
    });
    expect(faces.tools.origins.read).toEqual({ scope: "builtin", kind: "builtin", id: "builtin" });
    expect(faces.tools.origins.todo_add).toEqual({ scope: "builtin", kind: "extension", id: "<inline:zu:todos>" });
    expect(faces.mcps.origins.github).toEqual({
      scope: "user",
      kind: "ecosystem",
      id: "/Users/demo/.pi/agent/mcp.json",
      label: "~/.pi/agent/mcp.json",
      detail: "/Users/demo/.pi/agent/mcp.json",
    });
    expect(faces.extensions.origins["/work/proj/.pi/extensions/scripted-echo.ts"]).toEqual({
      scope: "project",
      kind: "ecosystem",
      id: "/work/proj/.pi/extensions",
      label: ".pi/extensions",
      detail: "/work/proj/.pi/extensions",
    });
    expect(faces.extensions.origins["<inline:zu:ask>"]).toEqual({ scope: "builtin", kind: "builtin", id: "builtin" });
    expect(faces.subagents.origins).toEqual({
      scout: { scope: "builtin", kind: "builtin", id: "builtin" },
      worker: { scope: "project", kind: "ecosystem", id: "/work/proj/.pi/agents", label: ".pi/agents", detail: "/work/proj/.pi/agents" },
      planner: { scope: "project", kind: "ecosystem", id: "/work/proj/.pi/agents", label: ".pi/agents", detail: "/work/proj/.pi/agents" },
    });
    expect(faces.mcps.tools).toEqual({
      github: ["mcp__github__create_issue", "mcp__github__list_issues", "mcp__github__search_code"],
      sqlite: ["mcp__sqlite__query", "mcp__sqlite__list_tables"],
    });
    expect(faces.extensions.locked).toEqual(expect.arrayContaining(["<inline:zu:ask>"]));
    expect(faces.extensions.locked).not.toContain("<inline:zu:title>");
    expect(faces.subagents.paths.scout).toBe("builtin:scout");
    expect(faces.subagents.overrides).toEqual({ worker: { model: "anthropic/claude-opus-4-8", thinking: "high" } });
    expect(faces.subagents.levels["anthropic/claude-sonnet-4-5"]).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(faces.subagents.levels["deepseek/deepseek-chat"]).toEqual(["off"]);

    // set：工具移除 → 投影折叠；加回 → 恢复
    state.letter("gallery-1", { id: "set", type: "_zu/loadout/set", tools: { remove: ["read"] } });
    const removed = state.replyOf("gallery-1", "set").data;
    expect(removed.editable).toBe(true);
    expect(removed.faces.tools.removed).toEqual(["read"]);
    expect(removed.faces.tools.items).not.toContain("read");
    state.letter("gallery-1", { id: "set2", type: "_zu/loadout/set", tools: { add: ["read"] } });
    expect(state.replyOf("gallery-1", "set2").data.faces.tools.removed).toEqual([]);

    // set：MCP 双粒度（server/tool 编码），server 名单不动
    state.letter("gallery-1", { id: "set3", type: "_zu/loadout/set", mcps: { remove: ["sqlite/query"] } });
    const toolRemoved = state.replyOf("gallery-1", "set3").data.faces.mcps;
    expect(toolRemoved.removedTools).toEqual(["sqlite/query"]);
    expect(toolRemoved.removed).toEqual([]);
    expect(toolRemoved.items).toContain("sqlite");
    state.letter("gallery-1", { id: "set4", type: "_zu/loadout/set", mcps: { add: ["sqlite/query"] } });
    expect(state.replyOf("gallery-1", "set4").data.faces.mcps.removedTools).toEqual([]);

    // set：override 合并（保留 worker 的 thinking）与清除
    state.letter("gallery-1", { id: "set5", type: "_zu/loadout/set", subagents: { overrides: { scout: { model: "bailian/qwen3-max" } } } });
    const overrides = state.replyOf("gallery-1", "set5").data.faces.subagents.overrides;
    expect(overrides.scout).toEqual({ model: "bailian/qwen3-max" });
    expect(overrides.worker).toEqual({ model: "anthropic/claude-opus-4-8", thinking: "high" });
    state.letter("gallery-1", { id: "set6", type: "_zu/loadout/set", subagents: { overrides: { scout: null } } });
    expect(state.replyOf("gallery-1", "set6").data.faces.subagents.overrides.scout).toBeUndefined();

    // 拒绝路径：锁定项、未知名字、未知工具、坏的 override 模型
    const expectRejected = (id, payload, errorPart) => {
      state.letter("gallery-1", { id, type: "_zu/loadout/set", ...payload });
      const reply = state.replyOf("gallery-1", id);
      expect(reply.success).toBe(false);
      expect(reply.error).toContain(errorPart);
    };
    expectRejected("r1", { extensions: { remove: ["<inline:zu:ask>"] } }, "锁定项");
    expectRejected("r2", { skills: { remove: ["scripted-skill"] } }, "锁定项");
    expectRejected("r3", { tools: { remove: ["nope"] } }, "未知的 tools 名字");
    expectRejected("r4", { mcps: { remove: ["github/nope"] } }, "没有工具");
    expectRejected("r5", { subagents: { overrides: { ghost: null } } }, "override 未知的子代理");
    expectRejected("r6", { subagents: { overrides: { scout: { model: "qwen3-max" } } } }, "provider/model-id");

    // 非 gallery 会话同样有这条命令（共享路径）
    state.host({ op: "channel.open", address: "s1", params: { cwd: "/work/proj" } });
    state.letter("s1", { id: "plain", type: "_zu/loadout/get" });
    expect(state.replyOf("s1", "plain").data.editable).toBe(true);
    // 样板的子代理 override 只种给样板会话（样板页档位选项的数据源）：普通会话
    // 一打开没有待定改动——页脚装载钮不带计数
    expect(Object.keys(faces.subagents.overrides)).toEqual(["worker"]);
    const plain = state.replyOf("s1", "plain").data;
    expect(plain.faces.subagents.overrides).toEqual({});
    for (const face of Object.values(plain.faces)) expect(face.removed).toEqual([]);
    expect(plain.faces.mcps.removedTools).toEqual([]);
    // 普通会话的技能面带自检用的断言面与填充（装载块的高度前提），样板会话不带
    expect(plain.faces.skills.items.slice(4, 6)).toEqual(["alpha", "beta"]);
    expect(plain.faces.skills.items.at(-1)).toBe("bulk-fill-skill-119");
    expect(faces.skills.items).not.toContain("alpha");

    // 首条 prompt 受理即定稿：投影翻只读，set 整条拒绝（文案照 runtime）
    state.letter("gallery-1", { id: "prompt", type: "prompt", message: "你好" });
    expect(state.replyOf("gallery-1", "prompt").data.disposition).toBe("started");
    state.letter("gallery-1", { id: "get2", type: "_zu/loadout/get" });
    expect(state.replyOf("gallery-1", "get2").data.editable).toBe(false);
    expectRejected("r7", { tools: { remove: ["bash"] } }, "已定稿");
    state.harness.disposeAll();
  });

  test("open 带 loadoutFinal：样板会话的装载按定稿给（既成事实的对话），set 整条拒绝", () => {
    const state = embedded();
    state.host({ op: "channel.open", address: "gallery-final", params: { cwd: "/work/proj", loadoutFinal: true } });
    state.letter("gallery-final", { id: "get", type: "_zu/loadout/get" });
    expect(state.replyOf("gallery-final", "get").data.editable).toBe(false);
    state.letter("gallery-final", { id: "set", type: "_zu/loadout/set", tools: { remove: ["read"] } });
    const reply = state.replyOf("gallery-final", "set");
    expect(reply.success).toBe(false);
    expect(reply.error).toContain("已定稿");
    // 不带开关的会话缺省仍是编辑态（首条 prompt 受理才定稿）
    state.host({ op: "channel.open", address: "gallery-plain", params: { cwd: "/work/proj" } });
    state.letter("gallery-plain", { id: "get", type: "_zu/loadout/get" });
    expect(state.replyOf("gallery-plain", "get").data.editable).toBe(true);
    state.harness.disposeAll();
  });

  test("_zu/context/composition：类别下钻、粗投影与命中率，修订号单调递增", () => {
    const state = embedded();
    state.letter("gallery-1", { id: "c1", type: "_zu/context/composition" });
    const first = state.replyOf("gallery-1", "c1").data;
    expect(first.enabled).toBe(true);
    expect(first.revision).toBe(1);
    expect(first.phase).toBe("request");
    expect(first.tokenMethod).toBe("estimated");
    expect(first.model).toEqual({ providerId: GALLERY_MODEL_CHANGE.provider, modelId: GALLERY_MODEL_CHANGE.modelId, contextWindow: expect.any(Number) });
    expect(first.cache.hitRate).toBeGreaterThan(0);
    expect(first.providerInputTokens).toBeGreaterThan(0);
    // 细类别带下钻条目，粗投影按投影表汇总且无零值
    expect(first.categories.length).toBeGreaterThan(4);
    for (const category of first.categories) {
      expect(category.tokens).toBeGreaterThan(0);
      expect(category.items.length).toBeGreaterThan(0);
    }
    const sumOf = (coarseId) =>
      first.categories
        .filter((category) => category.id === coarseId)
        .reduce((sum, category) => sum + category.tokens, 0);
    const messages = first.coarse.find((coarse) => coarse.id === "messages");
    expect(messages.tokens).toBe(sumOf("messages"));
    expect(first.estimatedTokens).toBe(first.categories.reduce((sum, category) => sum + category.tokens, 0));
    expect(first.freeTokens).toBe(first.model.contextWindow - first.estimatedTokens);

    // 修订号每次单调递增
    state.letter("gallery-1", { id: "c2", type: "_zu/context/composition" });
    expect(state.replyOf("gallery-1", "c2").data.revision).toBe(2);
    state.harness.disposeAll();
  });

  test("_zu/files/suggest：子序列匹配、分层排序与上限", () => {
    const state = embedded();
    const suggest = (id, query, limit) => {
      state.letter("gallery-1", { id, type: "_zu/files/suggest", query, ...(limit !== undefined ? { limit } : {}) });
      return state.replyOf("gallery-1", id).data;
    };
    // 空查询 = 枚举序全量
    expect(suggest("all", "")).toEqual({ paths: GALLERY_SUGGEST_PATHS, truncated: false });
    // basename 命中的排最前（transcript.ts 是子序列匹配里的 basename 命中），
    // 纯子序列命中的（script/…）随后
    const trans = suggest("trans", "trans");
    expect(trans.paths[0]).toBe("pi-app/src/store/transcript.ts");
    expect(trans.paths).toContain("script/scripted-pi-harness.test.mjs");
    // 不命中的查询回空表
    expect(suggest("none", "zzz-not-there").paths).toEqual([]);
    // 上限收口
    expect(suggest("limit", "", 2).paths).toHaveLength(2);
    state.harness.disposeAll();
  });

  test("get_commands：prompt 模板、扩展命令与技能广告三类汇齐（样例技能仍在）", () => {
    const state = embedded();
    state.letter("gallery-1", { id: "cmds", type: "get_commands" });
    const commands = state.replyOf("gallery-1", "cmds").data.commands;
    expect(commands[0].name).toBe("scripted");
    const sources = new Set(commands.map((command) => command.source));
    expect(sources).toEqual(new Set(["prompt", "extension", "skill"]));
    expect(commands.some((command) => command.source === "extension" && command.name === "export-session")).toBe(true);
    expect(commands.some((command) => command.source === "skill" && command.name === `skill:${SKILL_NAME}`)).toBe(true);
    expect(commands.every((command) => command.sourceInfo && typeof command.sourceInfo.path === "string")).toBe(true);
    state.harness.disposeAll();
  });
});

// ── 样板会话之外的新命令（所有会话）：compact ──────────────────────────
describe("scripted-pi-harness：compact", () => {
  test("compact：compaction_start → 摘要条目（entry_appended）→ compaction_end，应答是 CompactionResult", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "prompt", message: "你好" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    harness.letter("s1", { id: "2", type: "compact", customInstructions: "保留工具调用细节" });
    const start = await harness.next((f) => f.payload.type === "compaction_start", "compaction_start");
    expect(start.payload.reason).toBe("manual");
    const appended = await harness.next(
      (f) => f.payload.type === "entry_appended" && f.payload.entry.type === "compaction",
      "compaction 条目",
    );
    expect(appended.payload.entry.summary).toContain("保留工具调用细节");
    expect(typeof appended.payload.entry.tokensBefore).toBe("number");
    const end = await harness.next((f) => f.payload.type === "compaction_end", "compaction_end");
    expect(end.payload).toMatchObject({ reason: "manual", aborted: false, willRetry: false });
    const reply = await harness.nextResponse("2");
    expect(reply.payload.success).toBe(true);
    expect(reply.payload.data).toEqual(end.payload.result);
    expect(typeof reply.payload.data.firstKeptEntryId).toBe("string");
    expect(reply.payload.data.estimatedTokensAfter).toBeGreaterThan(0);

    // 条目进了快照，firstKeptEntryId 指向链上真实存在的条目
    harness.letter("s1", { id: "3", type: "get_entries" });
    const entries = (await harness.nextResponse("3")).payload.data.entries;
    const compaction = entries.find((entry) => entry.type === "compaction");
    expect(compaction).toBeDefined();
    expect(entries.some((entry) => entry.id === compaction.firstKeptEntryId)).toBe(true);
    await harness.close();
  });

  test("compact 空会话回失败", async () => {
    const harness = startHarness();
    await openSession(harness, "s1");
    harness.letter("s1", { id: "1", type: "compact" });
    const reply = await harness.nextResponse("1");
    expect(reply.payload.success).toBe(false);
    expect(reply.payload.error).toContain("nothing to compact");
    await harness.close();
  });
});

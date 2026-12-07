// scripted-pi-harness 的测试：以子进程方式启动脚本（node 直接运行，验证它不依赖
// Bun），写 stdin、读 stdout，按线协议断言。这样跑的就是宿主将面对的那个进程。
import { describe, test, expect, afterEach } from "bun:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ASK_QUESTIONS,
  ASK_TOOL_CALL_ID,
  BULK_PAIRS,
  MERMAID_REPLY_TEXT,
  BASH_COMMAND,
  BASH_CLOSING_TEXT,
  BASH_FAIL_COMMAND,
  BASH_FAIL_TEXT,
  BASH_FAIL_OUTPUT,
  BASH_FAIL_STRUCTURED,
  BASH_FULL_OUTPUT,
  BASH_FULL_OUTPUT_PATH,
  BASH_OK_STRUCTURED,
  BASH_OUTPUT,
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
  SUBAGENT_MIRROR_READ_ONLY_ERROR,
  SUBAGENTS_COMPLETION_TEXT,
  SUBAGENTS_CLOSING_TEXT,
  SUBAGENTS_OUTPUT,
  SUBAGENTS_RUN_RUNNING,
  SUBSESSION_ADDRESS_PREFIX,
  SUBAGENTS_RUN_SETTLED,
  SUBAGENTS_TASK_RUNNING,
  SUBAGENTS_TASK_SETTLED,
  SUBAGENTS_RUN_FAILED,
  SUBAGENTS_TASK_FAILED,
  SUBAGENTS_FAILED_OUTPUT,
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
  WRITE_CLOSING_TEXT,
  WRITE_CONTENT,
  WRITE_PATH,
  WRITE_RESULT_TEXT,
} from "./scripted-pi-harness.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("./scripted-pi-harness.mjs", import.meta.url));

/** 按第一个空格切一行（与 contracts/src/frame.ts 的分帧一致） */
function splitFrame(line) {
  const spaceIndex = line.indexOf(" ");
  if (spaceIndex === -1) return { route: line, letter: "" };
  return { route: line.slice(0, spaceIndex), letter: line.slice(spaceIndex + 1) };
}

/** 被测后端的子进程包装：逐行解析「路由 + JSON」，供游标式断言 */
class Harness {
  constructor(env = {}) {
    this.proc = spawn("node", [SCRIPT_PATH], {
      env: { ...process.env, STEER_SCRIPT_DELAY_MS: "2", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    /** 全部已到的帧：{ route, payload } */
    this.frames = [];
    /** 消费游标：next() 从这里向后找 */
    this.cursor = 0;
    this.stdoutBuf = "";
    this.waiters = [];
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.stdoutBuf += chunk;
      let newlineIndex;
      while ((newlineIndex = this.stdoutBuf.indexOf("\n")) >= 0) {
        const line = this.stdoutBuf.slice(0, newlineIndex);
        this.stdoutBuf = this.stdoutBuf.slice(newlineIndex + 1);
        if (line.length === 0) continue;
        const { route, letter } = splitFrame(line);
        let payload;
        try {
          payload = JSON.parse(letter);
        } catch {
          throw new Error(`非合法 JSON 的信纸：${letter.slice(0, 200)}`);
        }
        this.#push({ route, payload });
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

  send(route, payload) {
    this.proc.stdin.write(`${route} ${JSON.stringify(payload)}\n`);
  }

  /** 发一条控制行 */
  control(payload) {
    this.send("/process", payload);
  }

  /** 发一条会话信纸 */
  letter(sessionId, payload) {
    this.send(`/sessions/${sessionId}`, payload);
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

/** 会话路由的帧过滤器 */
function onSession(sessionId) {
  return (f) => f.route === `/sessions/${sessionId}`;
}

/** 打开一个会话并等 open 应答 */
async function openSession(harness, id, cwd = "/tmp") {
  harness.control({ op: "open", id, cwd });
  const reply = await harness.next(
    (f) => f.route === "/process" && f.payload.op === "open" && f.payload.id === id,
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
  test("hello / open / close 的应答形状", async () => {
    const harness = startHarness();
    harness.control({ op: "hello" });
    const hello = await harness.next((f) => f.route === "/process" && f.payload.op === "hello", "hello 应答");
    expect(hello.payload).toEqual({ op: "hello", ok: true, piVersion: "scripted", protocolVersion: 2 });

    // open 应答前有两阶段装载进度（与真实 harness 同序）
    harness.control({ op: "open", id: "s1", cwd: "/work/proj" });
    const models = await harness.next((f) => f.route === "/process" && f.payload.op === "progress" && f.payload.phase === "models", "models 进度");
    expect(models.payload).toMatchObject({ op: "progress", id: "s1", phase: "models", providers: ["scripted"], models: 3 });
    const resources = await harness.next((f) => f.route === "/process" && f.payload.op === "progress" && f.payload.phase === "resources", "resources 进度");
    expect(resources.payload).toMatchObject({
      op: "progress",
      id: "s1",
      phase: "resources",
      contextFiles: ["/work/proj/AGENTS.md"],
      // bulk-fill-* 是撑高横幅的填充（SC19 死带回归前提），断言面只锁 alpha/beta 在场
      skills: expect.arrayContaining(["alpha", "beta"]),
      extensions: ["scripted-echo"],
      trusted: true,
    });
    const openReply = await harness.next((f) => f.route === "/process" && f.payload.op === "open" && f.payload.id === "s1", "open 应答");
    expect(openReply.payload).toEqual({ op: "open", id: "s1", ok: true });

    harness.control({ op: "close", id: "s1" });
    const close = await harness.next((f) => f.route === "/process" && f.payload.op === "close", "close 应答");
    expect(close.payload).toEqual({ op: "close", id: "s1", ok: true });

    // close 后再 open = 重开会话：每个会话独立装载，同样 models + resources
    harness.control({ op: "open", id: "s1", cwd: "/work/proj" });
    const reopenModels = await harness.next((f) => f.route === "/process" && f.payload.op === "progress" && f.payload.phase === "models", "重开 models 进度");
    expect(reopenModels.payload).toMatchObject({ op: "progress", id: "s1", phase: "models", providers: ["scripted"], models: 3 });
    const reopenResources = await harness.next((f) => f.route === "/process" && f.payload.op === "progress" && f.payload.phase === "resources", "重开 resources 进度");
    expect(reopenResources.payload).toMatchObject({ op: "progress", id: "s1", phase: "resources", skills: expect.arrayContaining(["alpha", "beta"]) });
    const reopenReply = await harness.next((f) => f.route === "/process" && f.payload.op === "open" && f.payload.id === "s1", "重开应答");
    expect(reopenReply.payload).toEqual({ op: "open", id: "s1", ok: true });

    await harness.close();
  });

  test("status 三态：空闲 / 在跑 / 已释放（终止 drain 的裁决数据）", async () => {
    const harness = startHarness({ STEER_SCRIPT_DELAY_MS: "5" });
    await openSession(harness, "s1");
    const statusOf = (id) => harness.next((f) => f.route === "/process" && f.payload.op === "status" && f.payload.id === id, "status 应答");

    // 空闲：刚 open，没有在跑的一轮
    harness.control({ op: "status", id: "s1" });
    expect((await statusOf("s1")).payload).toMatchObject({ ok: true, running: false, turnRunning: false });

    // 在跑：long 剧本流出增量后查询，running 为真且带人话 summary
    harness.letter("s1", { id: "2", type: "prompt", message: "long:" });
    await harness.nextResponse("2");
    await harness.next((f) => f.payload.type === "message_update", "第一个增量");
    harness.control({ op: "status", id: "s1" });
    const busy = (await statusOf("s1")).payload;
    expect(busy).toMatchObject({ ok: true, running: true, turnRunning: true });
    expect(typeof busy.summary).toBe("string");

    // 收尾后回空闲
    harness.letter("s1", { id: "3", type: "abort" });
    await harness.nextResponse("3");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");
    harness.control({ op: "status", id: "s1" });
    expect((await statusOf("s1")).payload).toMatchObject({ ok: true, running: false });

    // 已释放：close 之后按空闲应答（mux 同形，不报错）
    harness.control({ op: "close", id: "s1" });
    await harness.next((f) => f.route === "/process" && f.payload.op === "close", "close 应答");
    harness.control({ op: "status", id: "s1" });
    expect((await statusOf("s1")).payload).toMatchObject({ ok: true, running: false });

    await harness.close();
  });

  test("未 open 的会话得到 Pi 形状的失败应答", async () => {
    const harness = startHarness();
    harness.letter("nope", { id: "9", type: "get_state" });
    const reply = await harness.next((f) => f.route === "/sessions/nope", "失败应答");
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
    const events = harness.frames.slice(startIndex + 1).map((f) => f.payload.type);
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
    harness.control({ op: "open", id: "s1", cwd: "/tmp" });
    const reopen = await harness.next(
      (f) => f.route === "/process" && f.payload.op === "open" && f.payload.id === "s1",
      "重放后的 open 应答",
    );
    const reopenIndex = harness.frames.indexOf(reopen);
    // 未决的 confirm 请求重发在重放之后、应答之前
    const confirmFrames = harness.frames.filter(
      (f) => f.payload.type === "extension_ui_request" && f.payload.method === "confirm",
    );
    const reSelectIndex = harness.frames.indexOf(confirmFrames[1]);
    expect(confirmFrames.length).toBe(2);
    const replay = harness.frames.slice(buffered, reSelectIndex);

    // 重放从「最近的 agent_start」起、到阻塞前最后一条事件行为止（界面请求
    // 不在缓存里，对照 runtime.ts 只记事件订阅的行），与首次发出的行逐行相同；
    // 重放段里没有控制行
    const recorded = harness.frames
      .slice(runStart, buffered)
      .filter((f) => f.payload.type !== "extension_ui_request");
    expect(replay.length).toBe(recorded.length);
    expect(replay[0].payload.type).toBe("agent_start");
    for (let i = 0; i < replay.length; i += 1) {
      expect(replay[i].route).toBe("/sessions/s1");
      expect(replay[i].payload).toEqual(recorded[i].payload);
    }
    expect(replay.some((f) => f.route === "/process")).toBe(false);
    expect(reSelectIndex).toBeLessThan(reopenIndex);

    // 用同一个 id 应答重发的 confirm：阻塞中的剧本继续走完
    harness.letter("s1", { type: "extension_ui_response", id: confirmFrames[1].payload.id, confirmed: true });
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    // 一轮结束（agent_settled）后缓存即弃：再 open 不重放
    const beforeReopen = harness.frames.length;
    harness.control({ op: "open", id: "s1", cwd: "/tmp" });
    const reopen2 = await harness.next(
      (f) => f.route === "/process" && f.payload.op === "open" && f.payload.id === "s1",
      "第二轮的 open 应答",
    );
    const between = harness.frames.slice(beforeReopen, harness.frames.indexOf(reopen2));
    expect(between.filter((f) => f.route === "/sessions/s1")).toEqual([]);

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
    await harness.close();
  });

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
    const events = harness.frames.slice(startIndex + 1).map((f) => f.payload.type);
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

  test("无路由的行落到 default 会话（Pi RpcClient 兼容）", async () => {
    const harness = startHarness();
    // 不 open，直接发无路由的信纸（整行 JSON）
    harness.proc.stdin.write('{"id":"1","type":"get_state"}\n');
    const reply = await harness.next((f) => f.route === "/sessions/default", "default 会话的应答");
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

  // 只读镜像面（subsession: 地址）。形状逐条对齐真后端
  // （pi-harness/src/subagent-mirror.ts + mux.ts 的 attachMirror）：进张、字段名、
  // 错误文案不许两边各说各话（本仓库自检面的纪律）。
  test("subsession 镜像面：open 不带 progress、status/activity 从名册现算、写面统一拒、close 不碰 captain", async () => {
    const harness = startHarness();
    await openSession(harness, "cap-1");
    harness.letter("cap-1", { id: "1", type: "prompt", message: "subagents:派个活" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    const mirrorId = `${SUBSESSION_ADDRESS_PREFIX}cap-1/${SUBAGENTS_RUN_RUNNING}`;
    harness.control({ op: "open", id: mirrorId, cwd: "/work/proj" });
    const openReply = await harness.next(
      (f) => f.route === "/process" && f.payload.op === "open" && f.payload.id === mirrorId,
      "镜像 open 应答",
    );
    // 应答就是「同串的 {op, id, ok:true}」（同 mux）；cwd 只过非空闸，值不被解释
    expect(openReply.payload).toEqual({ op: "open", id: mirrorId, ok: true });
    // 镜像**不发 progress**：真 attachMirror 不经 onProgress（协议 §4.2）
    expect(harness.frameAll((f) => f.payload.op === "progress" && f.payload.id === mirrorId)).toHaveLength(0);

    // 活态从名册记录现算：在飞→running/turnRunning 同真，只读面其余恒否
    const activity = await harness.next(
      (f) => f.payload.op === "activity" && f.payload.id === mirrorId,
      "镜像 activity 通知",
    );
    expect(activity.payload).toMatchObject({
      running: true, turnRunning: true, bashRunning: false, compacting: false,
      pendingUICount: 0, pendingAskCount: 0, subagentRunning: false, lastTurnFailed: false,
    });
    expect(typeof activity.payload.lastActiveAt).toBe("number");

    // status（终止谓词）：同样只给「这条 run 在飞」，summary 是人话
    harness.control({ op: "status", id: mirrorId });
    const status = await harness.next(
      (f) => f.route === "/process" && f.payload.op === "status" && f.payload.id === mirrorId,
      "镜像 status 应答",
    );
    expect(status.payload).toMatchObject({
      op: "status", id: mirrorId, ok: true, running: true, turnRunning: true,
      pendingAskCount: 0, subagentRunning: false,
    });

    // get_entries：给的是**原样 Pi 会话条目**（parentId 链 + leafId），不是压扁面
    harness.letter(mirrorId, { id: "m1", type: "get_entries" });
    const entries = await harness.nextResponse("m1");
    expect(entries.route).toBe(`/sessions/${mirrorId}`);
    expect(entries.payload).toMatchObject({ type: "response", command: "get_entries", success: true });
    const rows = entries.payload.data.entries;
    expect(rows.map((row) => [row.type, row.message.role])).toEqual([["message", "user"]]);
    expect(rows[0].message.content).toBe(SUBAGENTS_TASK_RUNNING);
    expect(rows[0].parentId).toBe(null);
    expect(entries.payload.data.leafId).toBe(rows[0].id);

    // get_state：事实字段（假后端不落盘，故无 sessionFile）
    harness.letter(mirrorId, { id: "m2", type: "get_state" });
    expect((await harness.nextResponse("m2")).payload.data).toEqual({
      sessionId: SUBAGENTS_RUN_RUNNING, messageCount: 1,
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
    harness.control({ op: "close", id: mirrorId, graceMs: 2000 });
    const close = await harness.next(
      (f) => f.route === "/process" && f.payload.op === "close" && f.payload.id === mirrorId,
      "镜像 close 应答",
    );
    expect(close.payload).toEqual({ op: "close", id: mirrorId, ok: true });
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

  test("subsession 镜像面：非法地址与不在名册的 run 显式失败（文案逐字同真后端）", async () => {
    const harness = startHarness();
    await openSession(harness, "cap-2");
    harness.letter("cap-2", { id: "1", type: "prompt", message: "subagents:派个活" });
    await harness.nextResponse("1");
    await harness.next((f) => f.payload.type === "agent_settled", "agent_settled");

    // 形状不对（runId 段里还有 '/'）：照 SubagentMirror 构造器的抛错原话
    const badShape = `${SUBSESSION_ADDRESS_PREFIX}cap-2/one/two`;
    harness.control({ op: "open", id: badShape, cwd: "/work/proj" });
    expect((await harness.next(
      (f) => f.payload.op === "open" && f.payload.id === badShape, "非法地址的 open 应答",
    )).payload).toEqual({ op: "open", id: badShape, ok: false, error: `invalid subagent mirror address: ${badShape}` });

    // 地址合法但名册没这条 run：不创建、不拿空快照冒充成功
    const unknown = `${SUBSESSION_ADDRESS_PREFIX}cap-2/run-404`;
    harness.control({ op: "open", id: unknown, cwd: "/work/proj" });
    expect((await harness.next(
      (f) => f.payload.op === "open" && f.payload.id === unknown, "未知 run 的 open 应答",
    )).payload).toEqual({
      op: "open", id: unknown, ok: false,
      error: "run run-404 is not in the roster of captain cap-2",
    });

    // captain 本身不在本机（没有可查的名册）：同样显式失败
    const noCaptain = `${SUBSESSION_ADDRESS_PREFIX}ghost-9/run-1`;
    harness.control({ op: "open", id: noCaptain, cwd: "/work/proj" });
    expect((await harness.next(
      (f) => f.payload.op === "open" && f.payload.id === noCaptain, "无 captain 的 open 应答",
    )).payload).toEqual({
      op: "open", id: noCaptain, ok: false,
      error: "no subagent roster available for captain ghost-9",
    });

    // 镜像地址也过 open 的非空闸（mux 同形：缺 cwd 先回既有错误）
    expect(await openSession(harness, `${SUBSESSION_ADDRESS_PREFIX}cap-2/${SUBAGENTS_RUN_SETTLED}`, "")).toMatchObject({
      op: "open", ok: false, error: "open requires id and cwd",
    });
    await harness.close();
  });
  // subagent-fail: 剧本（A.9）：往同一份名册再加一条 status "failed" 的落定运行。
  // 镜像的 lastTurnFailed 只从运行记录现算（不读会话文件），所以「失败红点」这条
  // 事实必须有名册里的一条真失败行才钉得住——selftest 的 SUBSESSION 组据此断。
  test("subagent-fail: 剧本：名册多一条 failed 终态行，镜像 activity 亮 lastTurnFailed、转录以 error 收场", async () => {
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

    // 镜像面活态：running 不亮、lastTurnFailed 亮（页签的 busy / failed 红点由此而来）
    const mirrorId = `${SUBSESSION_ADDRESS_PREFIX}cap-3/${SUBAGENTS_RUN_FAILED}`;
    expect(await openSession(harness, mirrorId)).toMatchObject({ op: "open", id: mirrorId, ok: true });
    const activity = await harness.next(
      (f) => f.payload.op === "activity" && f.payload.id === mirrorId,
      "失败镜像 activity",
    );
    expect(activity.payload).toMatchObject({
      running: false, turnRunning: false, lastTurnFailed: true,
    });

    // 转录：user（任务）+ assistant 以 stopReason "error" 收场，errorMessage 是失败原因
    harness.letter(mirrorId, { id: "m1", type: "get_entries" });
    const entries = (await harness.nextResponse("m1")).payload.data.entries;
    expect(entries.map((row) => row.message.role)).toEqual(["user", "assistant"]);
    expect(entries[0].message.content).toBe(SUBAGENTS_TASK_FAILED);
    expect(entries[1].message.stopReason).toBe("error");
    expect(entries[1].message.errorMessage).toBe(SUBAGENTS_FAILED_OUTPUT);

    // 终止谓词：终态行不在飞（关页签即 settled，不问用户）
    harness.control({ op: "status", id: mirrorId });
    const status = await harness.next(
      (f) => f.route === "/process" && f.payload.op === "status" && f.payload.id === mirrorId,
      "失败镜像 status",
    );
    expect(status.payload).toMatchObject({ ok: true, running: false, turnRunning: false });
    await harness.close();
  });
});

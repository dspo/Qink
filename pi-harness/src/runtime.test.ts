import { describe, expect, test } from "bun:test";
import type { AgentSession, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { PiSessionRuntime } from "./runtime";
import { TITLE_ENTRY_TYPE } from "./title/core";
import { SessionTitleSurface } from "./title/surface";

/** 假 session：prompt() 一直挂起，由测试显式受理/放行/拒绝 */
class FakePromptSession {
  messages: unknown[] = [];
  names: string[] = [];
  lastOptions: { preflightResult?: (d: "started" | "handled" | "queued") => void } | null = null;
  private resolvers: Array<() => void> = [];
  private rejecters: Array<(error: unknown) => void> = [];

  subscribe(_listener: (event: unknown) => void): () => void {
    return () => {};
  }

  prompt(_text: string, options: { preflightResult?: (d: "started" | "handled" | "queued") => void }): Promise<void> {
    this.lastOptions = options;
    return new Promise<void>((resolve, reject) => {
      this.resolvers.push(resolve);
      this.rejecters.push(reject);
    });
  }

  /** 测试触发受理钩子（对应 SDK 内部接受 prompt 的时机） */
  accept(disposition: "started" | "handled" | "queued" = "started"): void {
    this.lastOptions?.preflightResult?.(disposition);
  }

  setSessionName(name: string): void {
    this.names.push(name);
  }

  settlePrompt(): void {
    this.resolvers.shift()?.();
  }

  failPrompt(error: Error): void {
    this.rejecters.shift()?.(error);
  }

  dispose(): void {}

  get isIdle(): boolean {
    return true;
  }
}

function makeRuntime(session: unknown, emitted: string[]): PiSessionRuntime {
  return PiSessionRuntime.fromSession(
    session as AgentSession,
    { id: "p1", cwd: "/tmp", out: (line) => emitted.push(line), log: () => {} },
  );
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** 假 session：测试直接驱动订阅器发事件（界面请求与事件缓存测试用） */
class FakeEventSession {
  private listener: ((event: unknown) => void) | null = null;

  subscribe(listener: (event: unknown) => void): () => void {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }

  emit(event: unknown): void {
    this.listener?.(event);
  }

  dispose(): void {}

  get isIdle(): boolean {
    return true;
  }
}

/** 取私有的 uiContext（真实路径经 bindExtensions，单测直接拿） */
function uiOf(runtime: PiSessionRuntime): ExtensionUIContext {
  return (runtime as unknown as { uiContext: () => ExtensionUIContext }).uiContext();
}

/**
 * 页面侧重建的最小模拟：get_entries 快照条目 + open 重放的事件行 →
 * 条目集合与流式文本（条目按 id 去重，同一条消息经 message_end 与
 * entry_appended 两次到达也只收一次）。
 */
function rebuildFrom(
  snapshotEntries: Array<{ id: string; role?: string; text?: string }>,
  replayLines: string[],
): { entries: Map<string, unknown>; assistantText: string } {
  const entries = new Map<string, unknown>();
  for (const entry of snapshotEntries) entries.set(entry.id, entry);
  let currentId: string | null = null;
  const textById = new Map<string, string>();
  for (const line of replayLines) {
    const event = JSON.parse(line) as {
      type: string;
      message?: { id: string };
      entry?: { id: string };
      assistantMessageEvent?: { type?: string; delta?: string };
    };
    switch (event.type) {
      case "message_start":
        currentId = event.message!.id;
        textById.set(currentId, textById.get(currentId) ?? "");
        break;
      case "message_update":
        if (currentId && event.assistantMessageEvent?.type === "text_delta") {
          textById.set(currentId, (textById.get(currentId) ?? "") + (event.assistantMessageEvent.delta ?? ""));
        }
        break;
      case "message_end":
        if (!entries.has(event.message!.id)) entries.set(event.message!.id, event.message);
        currentId = null;
        break;
      case "entry_appended":
        if (!entries.has(event.entry!.id)) entries.set(event.entry!.id, event.entry);
        break;
    }
  }
  return { entries, assistantText: [...textById.values()].join("") };
}

describe("prompt 的应答时机（A1）", () => {
  test("受理（preflight）时立刻应答，不等 prompt() 结束，且只应答一次", async () => {
    const session = new FakePromptSession();
    const emitted: string[] = [];
    const runtime = makeRuntime(session, emitted);

    runtime.handleLetter('{"id":"1","type":"prompt","message":"你好"}');
    await settle();
    // prompt() 还挂着、也没受理：不应答
    expect(emitted).toEqual([]);

    // 受理 → 立刻回成功应答（带 disposition）
    session.accept("started");
    expect(emitted).toHaveLength(1);
    expect(JSON.parse(emitted[0]!)).toEqual({
      id: "1",
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });

    // 整轮跑完 prompt() 才 resolve：不重复应答
    session.settlePrompt();
    await settle();
    expect(emitted).toHaveLength(1);
  });

  test("受理前抛错：回失败应答", async () => {
    const session = new FakePromptSession();
    const emitted: string[] = [];
    const runtime = makeRuntime(session, emitted);

    runtime.handleLetter('{"id":"2","type":"prompt","message":"hi"}');
    await settle();
    expect(emitted).toEqual([]);
    session.failPrompt(new Error("boom"));
    await settle();
    expect(emitted).toHaveLength(1);
    expect(JSON.parse(emitted[0]!)).toMatchObject({
      id: "2",
      type: "response",
      command: "prompt",
      success: false,
      error: "boom",
    });
  });

  test("受理之后抛错：不重复应答，只记日志", async () => {
    const session = new FakePromptSession();
    const emitted: string[] = [];
    const runtime = makeRuntime(session, emitted);

    runtime.handleLetter('{"id":"3","type":"prompt","message":"hi"}');
    session.accept();
    await settle();
    expect(emitted).toHaveLength(1);
    session.failPrompt(new Error("turn failed"));
    await settle();
    expect(emitted).toHaveLength(1);
  });
});

describe("已释放 runtime 的信纸（A5）", () => {
  test("按信纸里的 id 与 type 回失败应答", () => {
    const emitted: string[] = [];
    const runtime = makeRuntime(new FakePromptSession(), emitted);
    runtime.dispose();

    runtime.handleLetter('{"id":"7","type":"get_state"}');
    const parsed = JSON.parse(emitted[0]!) as Record<string, unknown>;
    expect(parsed).toMatchObject({ id: "7", type: "response", command: "get_state", success: false });
    expect(String(parsed.error)).toContain("disposed");

    runtime.handleLetter('{"type":"abort"}');
    const noId = JSON.parse(emitted[1]!) as Record<string, unknown>;
    expect(noId).toMatchObject({ type: "response", command: "abort", success: false });
    expect("id" in noId).toBe(false);

    // 不是合法 JSON 才落 "parse"、无 id
    runtime.handleLetter("not json");
    expect(JSON.parse(emitted[2]!)).toMatchObject({ type: "response", command: "parse", success: false });
  });
});

describe("界面请求带 timeout（B1）", () => {
  test("select/confirm/input 调用方传了 timeout 就写进请求，没传就不带", async () => {
    const session = new FakeEventSession();
    const emitted: string[] = [];
    const runtime = makeRuntime(session, emitted);
    const ui = uiOf(runtime);

    void ui.select("允许?", ["允许一次", "拒绝"], { timeout: 5000 });
    void ui.confirm("继续?", "内容", { timeout: 1000 });
    void ui.input("名字", undefined, { timeout: 300 });
    void ui.select("无超时", ["a", "b"]);
    await settle();

    const requests = emitted.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(requests[0]).toMatchObject({
      type: "extension_ui_request",
      method: "select",
      title: "允许?",
      options: ["允许一次", "拒绝"],
      timeout: 5000,
    });
    expect(requests[1]).toMatchObject({ method: "confirm", title: "继续?", timeout: 1000 });
    expect(requests[2]).toMatchObject({ method: "input", title: "名字", timeout: 300 });
    // 没传 timeout 的请求不带这个字段（与 Pi 自带 RPC 模式的线上形状一致）
    expect(requests[3]).toEqual({ type: "extension_ui_request", id: requests[3]!.id, method: "select", title: "无超时", options: ["a", "b"] });

    // 应答收尾：不留挂着的 Promise 与超时定时器
    runtime.handleLetter('{"type":"extension_ui_response","id":"ui-1","value":"允许一次"}');
    runtime.handleLetter('{"type":"extension_ui_response","id":"ui-2","confirmed":true}');
    runtime.handleLetter('{"type":"extension_ui_response","id":"ui-3","value":"x"}');
    runtime.handleLetter('{"type":"extension_ui_response","id":"ui-4","value":"a"}');
    await settle();
  });
});

describe("在途一轮的事件行缓存（B2）", () => {
  test("agent_start 起缓存、agent_settled 后清空；agent_start 之前的行不进缓存", () => {
    const session = new FakeEventSession();
    const emitted: string[] = [];
    const runtime = makeRuntime(session, emitted);

    // agent_start 之前的事件（如用户消息落盘）：不进重放缓存，出站照常
    session.emit({ type: "entry_appended", entry: { id: "user-1" } });
    expect(runtime.turnReplayLines()).toEqual([]);
    expect(emitted).toHaveLength(1);

    session.emit({ type: "agent_start" });
    session.emit({
      type: "message_update",
      message: {},
      usage: {},
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你" },
    });
    session.emit({ type: "entry_appended", entry: { id: "e1" } });

    // 按序缓存，行与出站一致（线上形式，message_update 无 partial）
    const replay = runtime.turnReplayLines();
    expect(replay).toHaveLength(3);
    expect(JSON.parse(replay[0]!)).toMatchObject({ type: "agent_start" });
    expect(JSON.parse(replay[1]!)).toMatchObject({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "你" },
    });
    expect(JSON.parse(replay[2]!)).toMatchObject({ type: "entry_appended", entry: { id: "e1" } });
    expect(emitted).toHaveLength(4); // 缓存不改变出站

    // 一轮收尾：缓存即弃，之后的 open 不重放
    session.emit({ type: "agent_settled", aborted: false });
    expect(runtime.turnReplayLines()).toEqual([]);
  });

  test("新一轮从最近的 agent_start 重新开始", () => {
    const session = new FakeEventSession();
    const emitted: string[] = [];
    const runtime = makeRuntime(session, emitted);

    session.emit({ type: "agent_start" });
    session.emit({
      type: "message_update",
      message: {},
      usage: {},
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "上一轮残行" },
    });
    session.emit({ type: "agent_start" }); // 最近的 agent_start：重置
    session.emit({
      type: "message_update",
      message: {},
      usage: {},
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "新一轮" },
    });

    const replay = runtime.turnReplayLines();
    expect(replay).toHaveLength(2);
    expect(JSON.parse(replay[1]!)).toMatchObject({ assistantMessageEvent: { delta: "新一轮" } });
  });

  test("超过 8 MiB 上限：放弃缓存且不再重放，日志说明，出站不受影响", () => {
    const session = new FakeEventSession();
    const emitted: string[] = [];
    const logged: string[] = [];
    const runtime = PiSessionRuntime.fromSession(session as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: (line) => logged.push(line),
    });

    session.emit({ type: "agent_start" });
    session.emit({
      type: "message_update",
      message: {},
      usage: {},
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x".repeat(8 * 1024 * 1024) },
    });
    // 超限：缓存清空、本轮不再重放
    expect(runtime.turnReplayLines()).toEqual([]);
    session.emit({
      type: "message_update",
      message: {},
      usage: {},
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "y" },
    });
    expect(runtime.turnReplayLines()).toEqual([]);
    expect(logged.some((line) => line.includes("放弃缓存"))).toBe(true);
    // 出站不受缓存影响：三行事件都发出去了
    expect(emitted).toHaveLength(3);
  });

  test("页面用 get_entries 快照加重放的事件重建同一条消息，条目按 id 去重后不重复", () => {
    const session = new FakeEventSession();
    const emitted: string[] = [];
    const runtime = makeRuntime(session, emitted);

    // 一轮：assistant 消息流式 → message_end 落盘 → entry_appended
    session.emit({ type: "agent_start" });
    session.emit({ type: "message_start", message: { id: "m1", role: "assistant", content: [] } });
    session.emit({
      type: "message_update",
      message: { id: "m1" },
      usage: {},
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你好" },
    });
    session.emit({
      type: "message_update",
      message: { id: "m1" },
      usage: {},
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "世界" },
    });
    session.emit({
      type: "message_end",
      message: { id: "m1", role: "assistant", content: [{ type: "text", text: "你好世界" }] },
    });
    session.emit({ type: "entry_appended", entry: { id: "m1", role: "assistant", text: "你好世界" } });
    const replay = runtime.turnReplayLines();
    expect(replay).toHaveLength(6);

    // 场景一：流式中切回——快照还没有 m1（未落盘完成），重放补全整条消息
    const midStream = rebuildFrom([], replay);
    expect(midStream.assistantText).toBe("你好世界");
    expect([...midStream.entries.keys()]).toEqual(["m1"]);

    // 场景二：message_end 之后切回——快照已含 m1，重放按 id 去重，不出现第二条
    const afterEnd = rebuildFrom([{ id: "m1", role: "assistant", text: "你好世界" }], replay);
    expect(afterEnd.assistantText).toBe("你好世界");
    expect([...afterEnd.entries.keys()]).toEqual(["m1"]);
  });
});

describe("会话标题接线", () => {
  function makeTitleRuntime(session: unknown, emitted: string[]) {
    const appended: { customType: string; data: unknown }[] = [];
    const mirrored: string[] = [];
    const title = new SessionTitleSurface({
      entries: [],
      append: (customType, data) => appended.push({ customType, data }),
      mirrorName: (name) => mirrored.push(name),
      log: () => {},
    });
    const runtime = PiSessionRuntime.fromSession(
      session as AgentSession,
      { id: "t1", cwd: "/tmp", out: (line) => emitted.push(line), log: () => {} },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      title,
    );
    return { runtime, appended, mirrored };
  }

  test("首个 prompt 写 first_input 截断并镜像原生会话名", async () => {
    const session = new FakePromptSession();
    const emitted: string[] = [];
    const { runtime, appended, mirrored } = makeTitleRuntime(session, emitted);
    runtime.handleLetter('{"id":"1","type":"prompt","message":"  修复   登录超时  "}');
    await settle();
    session.accept();
    session.settlePrompt();
    await settle();
    expect(appended).toEqual([
      { customType: TITLE_ENTRY_TYPE, data: { v: 1, title: "修复 登录超时", source: "first_input" } },
    ]);
    expect(mirrored).toEqual(["修复 登录超时"]);
    runtime.dispose();
  });

  test("有历史后的 prompt 不再开标题窗口", async () => {
    const session = new FakePromptSession();
    const emitted: string[] = [];
    const { runtime, appended } = makeTitleRuntime(session, emitted);
    runtime.handleLetter('{"id":"1","type":"prompt","message":"first"}');
    await settle();
    session.accept();
    session.settlePrompt();
    await settle();
    session.messages.push({ role: "user" });
    runtime.handleLetter('{"id":"2","type":"prompt","message":"a different topic"}');
    await settle();
    session.accept();
    session.settlePrompt();
    await settle();
    expect(appended).toHaveLength(1);
    runtime.dispose();
  });

  test("无标题写面（扩展被关/直构）：set_session_name 回落原生，不谎报", async () => {
    const session = new FakePromptSession();
    const emitted: string[] = [];
    const runtime = makeRuntime(session, emitted);
    runtime.handleLetter('{"id":"1","type":"set_session_name","name":"原生改名"}');
    await settle();
    expect(JSON.parse(emitted[0])).toMatchObject({ command: "set_session_name", success: true });
    expect(session.names).toEqual(["原生改名"]);
    // 无写面时 prompt 不开标题窗口（不抛、无条目）
    runtime.handleLetter('{"id":"2","type":"prompt","message":"hi"}');
    await settle();
    session.accept();
    session.settlePrompt();
    await settle();
    expect(emitted.some((line) => line.includes("zu.session_title"))).toBe(false);
    runtime.dispose();
  });

  test("set_session_name 走 custom 改名；空白名回失败", async () => {
    const session = new FakePromptSession();
    const emitted: string[] = [];
    const { runtime, appended, mirrored } = makeTitleRuntime(session, emitted);
    runtime.handleLetter('{"id":"1","type":"set_session_name","name":"  我的会话  "}');
    await settle();
    expect(JSON.parse(emitted[0])).toMatchObject({ command: "set_session_name", success: true });
    expect(appended).toEqual([
      { customType: TITLE_ENTRY_TYPE, data: { v: 1, title: "我的会话", source: "custom" } },
    ]);
    expect(mirrored).toEqual(["我的会话"]);
    runtime.handleLetter('{"id":"2","type":"set_session_name","name":"   "}');
    await settle();
    expect(JSON.parse(emitted[1])).toMatchObject({ command: "set_session_name", success: false });
    expect(appended).toHaveLength(1);
    runtime.dispose();
  });
});

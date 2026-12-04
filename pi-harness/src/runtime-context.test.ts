/**
 * runtime 级的上下文组成接线：`_zu/context/composition` 命令回
 * ContextCompositionData；读面不齐的假 session 按未就绪回 enabled:false。
 * 照 runtime-todos.test.ts 的假 session 模式。
 */

import { describe, expect, test } from "bun:test";
import type { AgentSession, ToolInfo } from "@earendil-works/pi-coding-agent";
import type { ContextCompositionData } from "@steer/pi-contracts";
import { PiSessionRuntime } from "./runtime";

class FakeContextSession {
  model = { provider: "anthropic", id: "claude", contextWindow: 1000 };
  systemPrompt = "base prompt";
  messages: unknown[] = [{ role: "user", content: "u".repeat(40), timestamp: 0 }];

  subscribe(_listener: (event: unknown) => void): () => void {
    return () => {};
  }

  getAllTools(): ToolInfo[] {
    return [
      {
        name: "read",
        description: "Read a file",
        parameters: {} as ToolInfo["parameters"],
        exposure: "direct",
        sourceInfo: { path: "builtin:read", source: "builtin", scope: "temporary", origin: "top-level" },
      } as ToolInfo,
    ];
  }

  get sessionManager(): { getEntries: () => unknown[] } {
    return { getEntries: () => [] };
  }

  dispose(): void {}

  get isIdle(): boolean {
    return true;
  }
}

function responseFor(emitted: string[], command: string): { success: boolean; data?: unknown } {
  for (const line of emitted) {
    const parsed = JSON.parse(line) as { type?: string; command?: string; success: boolean; data?: unknown };
    if (parsed.type === "response" && parsed.command === command) return parsed;
  }
  throw new Error(`no response for ${command}`);
}

describe("_zu/context/composition", () => {
  test("回 enabled:true 的组成分解（无快照 → draft-preview）", () => {
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(new FakeContextSession() as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    runtime.handleLetter('{"id":"1","type":"_zu/context/composition"}');
    const response = responseFor(emitted, "_zu/context/composition");
    expect(response.success).toBe(true);
    const data = response.data as ContextCompositionData;
    expect(data.enabled).toBe(true);
    expect(data.phase).toBe("draft-preview");
    expect(data.tokenMethod).toBe("estimated");
    expect(data.model).toEqual({ providerId: "anthropic", modelId: "claude", contextWindow: 1000 });
    expect(data.estimatedTokens).toBeGreaterThan(0);
    expect(data.freeTokens).toBe(1000 - data.estimatedTokens);
    expect(data.cache).toEqual({ hitRate: null, read: 0, write: 0, input: 0 });
  });

  test("modelSelection 透传：所查模型不同 → 窗口未知", () => {
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(new FakeContextSession() as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    runtime.handleLetter('{"id":"1","type":"_zu/context/composition","modelSelection":{"providerId":"openai","modelId":"gpt"}}');
    const data = responseFor(emitted, "_zu/context/composition").data as ContextCompositionData;
    expect(data.model).toEqual({ providerId: "openai", modelId: "gpt", contextWindow: null });
    expect(data.freeTokens).toBeNull();
  });

  test("组成应答带 contextUsage：读面不齐的假 session 落诚实未知态", () => {
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(new FakeContextSession() as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    runtime.handleLetter('{"id":"1","type":"_zu/context/composition"}');
    const data = responseFor(emitted, "_zu/context/composition").data as ContextCompositionData;
    expect(data.contextUsage).toEqual({ tokens: null, contextWindow: 1000, percent: null, usageTokens: 0 });
  });

  test("读面不齐（未就绪）→ enabled:false", () => {
    const emitted: string[] = [];
    const bare = {
      subscribe: () => () => {},
      dispose: () => {},
      isIdle: true,
    };
    const runtime = PiSessionRuntime.fromSession(bare as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    runtime.handleLetter('{"id":"1","type":"_zu/context/composition"}');
    const data = responseFor(emitted, "_zu/context/composition").data as ContextCompositionData;
    expect(data.enabled).toBe(false);
    expect(data.categories).toEqual([]);
    expect(data.coarse).toEqual([]);
    expect(data.contextUsage).toEqual({ tokens: null, contextWindow: 0, percent: null, usageTokens: 0 });
  });
});

/** 假会话：可驱动事件 + 测量读面齐全（usage 专线 relay 测试用） */
class FakeRelaySession extends FakeContextSession {
  private listener: ((event: unknown) => void) | null = null;

  override subscribe(listener: (event: unknown) => void): () => void {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }

  emit(event: unknown): void {
    this.listener?.(event);
  }

  getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } {
    return { tokens: this.nativeTokens, contextWindow: 1000, percent: this.nativeTokens / 10 };
  }

  /** native 测量返回值（终局重测夹具：节流窗口内测量已变） */
  nativeTokens = 100;

  override get sessionManager(): {
    getEntries: () => unknown[];
    buildSessionProjection: () => unknown;
    getBranch: () => unknown[];
  } {
    return {
      getEntries: () => [],
      buildSessionProjection: () => ({ entries: [], messages: [], thinkingLevel: "off", model: null }),
      getBranch: () => [],
    };
  }
}

describe("usage 专线的 contextUsage relay（≤250ms 节流，终局必附）", () => {
  function setup(startNow = 10_000): { session: FakeRelaySession; emitted: string[]; clock: { now: number } } {
    const session = new FakeRelaySession();
    const emitted: string[] = [];
    const clock = { now: startNow };
    PiSessionRuntime.fromSession(session as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
      now: () => clock.now,
    });
    return { session, emitted, clock };
  }

  const delta = (text: string): unknown => ({
    type: "message_update",
    message: { usage: { input: 90, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 100 } },
    usage: {},
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text },
  });

  test("首条附测量；250ms 内的后续 delta 不附（页面保持上一次）；窗口过后恢复", () => {
    const { session, emitted, clock } = setup();
    session.emit(delta("你"));
    expect(JSON.parse(emitted[0]!).contextUsage).toEqual({ tokens: 100, contextWindow: 1000, percent: 10, usageTokens: 0 });
    clock.now += 100;
    session.emit(delta("好"));
    expect(JSON.parse(emitted[1]!).contextUsage).toBeUndefined();
    // usage 本体不受节流影响
    expect(JSON.parse(emitted[1]!).usage.totalTokens).toBe(100);
    clock.now += 200;
    session.emit(delta("！"));
    expect(JSON.parse(emitted[2]!).contextUsage).toEqual({ tokens: 100, contextWindow: 1000, percent: 10, usageTokens: 0 });
  });

  test("终局 done 绕过节流必附：一轮收尾不留节流残影", () => {
    const { session, emitted, clock } = setup();
    session.emit(delta("你"));
    clock.now += 10;
    session.emit({
      type: "message_update",
      message: { usage: { input: 90, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 100 } },
      usage: {},
      assistantMessageEvent: { type: "done", reason: "stop", message: {} },
    });
    expect(JSON.parse(emitted[1]!).contextUsage).toEqual({ tokens: 100, contextWindow: 1000, percent: 10, usageTokens: 0 });
  });

  test("终局 error 绕过节流必附：错误收尾也不留残影", () => {
    const { session, emitted, clock } = setup();
    session.emit(delta("你"));
    clock.now += 10;
    session.emit({
      type: "message_update",
      message: { usage: { input: 90, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 100 } },
      usage: {},
      assistantMessageEvent: { type: "error", reason: "error", error: {} },
    });
    expect(JSON.parse(emitted[1]!).contextUsage).toEqual({ tokens: 100, contextWindow: 1000, percent: 10, usageTokens: 0 });
  });

  test("终局 aborted（error reason:aborted）绕过节流必附：中止收尾同口径", () => {
    const { session, emitted, clock } = setup();
    session.emit(delta("你"));
    clock.now += 10;
    session.emit({
      type: "message_update",
      message: { usage: { input: 90, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 100 } },
      usage: {},
      assistantMessageEvent: { type: "error", reason: "aborted", error: {} },
    });
    expect(JSON.parse(emitted[1]!).contextUsage).toEqual({ tokens: 100, contextWindow: 1000, percent: 10, usageTokens: 0 });
  });

  test("节流窗口内测量已变：非终局保持残影，终局重测刷新到最终值", () => {
    const { session, emitted, clock } = setup();
    session.emit(delta("你"));
    expect(JSON.parse(emitted[0]!).contextUsage.tokens).toBe(100);
    // 窗口内会话状态变化（native 测量 100 → 250）：非终局被节流，页面暂持残影
    clock.now += 10;
    session.nativeTokens = 250;
    session.emit(delta("好"));
    expect(JSON.parse(emitted[1]!).contextUsage).toBeUndefined();
    // 终局必测：拿到的是变化后的最终值，不是节流残影
    clock.now += 10;
    session.emit({
      type: "message_update",
      message: { usage: { input: 240, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 250 } },
      usage: {},
      assistantMessageEvent: { type: "done", reason: "stop", message: {} },
    });
    expect(JSON.parse(emitted[2]!).contextUsage).toEqual({ tokens: 250, contextWindow: 1000, percent: 25, usageTokens: 0 });
  });

  test("注入时钟从 0 起步：首条非终局测量不被节流吞掉", () => {
    const { session, emitted } = setup(0);
    session.emit(delta("你"));
    expect(JSON.parse(emitted[0]!).contextUsage).toEqual({ tokens: 100, contextWindow: 1000, percent: 10, usageTokens: 0 });
  });

  test("非 message_update 事件不附；读面不齐的假 session 不附（不报错）", () => {
    const { session, emitted } = setup();
    session.emit({ type: "agent_start" });
    expect(JSON.parse(emitted[0]!).contextUsage).toBeUndefined();

    // 测量读面不齐（实例属性遮住原型方法）：relay 安全降级，事件照发不附字段
    const bare = new FakeRelaySession();
    (bare as { getContextUsage?: unknown }).getContextUsage = undefined;
    const lines: string[] = [];
    PiSessionRuntime.fromSession(bare as unknown as AgentSession, {
      id: "p2",
      cwd: "/tmp",
      out: (line) => lines.push(line),
      log: () => {},
    });
    bare.emit(delta("x"));
    expect(JSON.parse(lines[0]!).type).toBe("message_update");
    expect(JSON.parse(lines[0]!).contextUsage).toBeUndefined();
  });
});
import { describe, expect, test } from "bun:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { PiSessionRuntime } from "../runtime";
import { QueueLedger, queueSurfaceFor, type QueueSteerEntry } from "./queue";

/** 假会话：记录 steer/clearQueue 调用，prompt 挂起由测试受理。 */
class FakeQueueSession {
  steerCalls: Array<{ text: string; images?: unknown }> = [];
  clearCount = 0;
  abortCount = 0;
  private steering: string[] = [];
  private lastPreflight: ((d: "started" | "queued" | "handled") => void) | null = null;
  private promptResolvers: Array<() => void> = [];

  subscribe(_listener: (event: unknown) => void): () => void {
    return () => {};
  }
  steer(text: string, images?: unknown): Promise<"queued"> {
    this.steerCalls.push({ text, ...(images ? { images } : {}) });
    this.steering.push(text);
    return Promise.resolve("queued");
  }
  clearQueue(): { steering: string[]; followUp: string[] } {
    this.clearCount += 1;
    const steering = [...this.steering];
    this.steering = [];
    return { steering, followUp: [] };
  }
  getSteeringMessages(): readonly string[] {
    return this.steering;
  }
  abort(): Promise<void> {
    this.abortCount += 1;
    return Promise.resolve();
  }
  prompt(_text: string, options: { preflightResult?: (d: "started" | "queued" | "handled") => void }): Promise<void> {
    this.lastPreflight = options.preflightResult ?? null;
    return new Promise<void>((resolve) => this.promptResolvers.push(resolve));
  }
  accept(d: "started" | "queued" | "handled" = "started"): void {
    this.lastPreflight?.(d);
  }
  settle(): void {
    this.promptResolvers.shift()?.();
  }
  dispose(): void {}
  get isIdle(): boolean {
    return true;
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function responses(emitted: string[]): Array<Record<string, unknown>> {
  return emitted
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((msg) => msg.type === "response");
}

describe("QueueLedger（SDK 缺口的扩展实现）", () => {
  test("rebuild：先全清再按序重放，图片随每条带回", async () => {
    const session = new FakeQueueSession();
    const ledger = new QueueLedger(session as unknown as AgentSession);
    const entries: QueueSteerEntry[] = [
      { text: "第一条", images: [{ type: "image", data: "a", mimeType: "image/png" }] },
      { text: "第二条" },
    ];
    const result = await ledger.rebuild(entries);
    expect(session.clearCount).toBe(1);
    expect(session.steerCalls.map((c) => c.text)).toEqual(["第一条", "第二条"]);
    expect(session.steerCalls[0].images).toEqual([{ type: "image", data: "a", mimeType: "image/png" }]);
    expect(result.steering).toEqual(["第一条", "第二条"]);
  });

  test("retireInjected：user 消息按文本认领一条，assistant 与不匹配不动", () => {
    const session = new FakeQueueSession();
    const ledger = new QueueLedger(session as unknown as AgentSession);
    ledger.track({ text: "引导甲" });
    ledger.track({ text: "引导乙" });
    ledger.retireInjected({ role: "assistant", content: [{ type: "text", text: "引导甲" }] });
    expect(ledger.tracked().map((e) => e.text)).toEqual(["引导甲", "引导乙"]);
    ledger.retireInjected({ role: "user", content: [{ type: "text", text: "引导甲" }] });
    expect(ledger.tracked().map((e) => e.text)).toEqual(["引导乙"]);
    ledger.retireInjected({ role: "user", content: [{ type: "text", text: "无关" }] });
    expect(ledger.tracked().map((e) => e.text)).toEqual(["引导乙"]);
  });

  test("重复文本按 FIFO 认第一条", () => {
    const session = new FakeQueueSession();
    const ledger = new QueueLedger(session as unknown as AgentSession);
    ledger.track({ text: "同文" });
    ledger.track({ text: "同文" });
    ledger.retireInjected({ role: "user", content: "同文" });
    expect(ledger.tracked()).toHaveLength(1);
  });
});

describe("_zu/queue/rebuild 与 _zu/interrupt（runtime 接线）", () => {
  test("rebuild 经账本重放并回应引导文本", async () => {
    const session = new FakeQueueSession();
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(
      session as unknown as AgentSession,
      { id: "p1", cwd: "/tmp", out: (line) => emitted.push(line), log: () => {} },
      undefined,
      undefined,
      undefined,
      undefined,
      queueSurfaceFor(session as unknown as AgentSession),
    );
    runtime.handleLetter('{"id":"1","type":"_zu/queue/rebuild","entries":[{"text":"甲"},{"text":"乙"}]}');
    await settle();
    const reply = responses(emitted).find((r) => r.id === "1");
    expect(reply).toMatchObject({ command: "_zu/queue/rebuild", success: true, data: { steering: ["甲", "乙"] } });
    expect(session.steerCalls.map((c) => c.text)).toEqual(["甲", "乙"]);
  });

  test("未装载 queue 扩展时 rebuild 回失败", async () => {
    const session = new FakeQueueSession();
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(session as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    runtime.handleLetter('{"id":"1","type":"_zu/queue/rebuild","entries":[]}');
    await settle();
    const reply = responses(emitted).find((r) => r.id === "1");
    expect(reply).toMatchObject({ success: false });
  });

  test("rebuild 形状不对回失败", async () => {
    const session = new FakeQueueSession();
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(
      session as unknown as AgentSession,
      { id: "p1", cwd: "/tmp", out: (line) => emitted.push(line), log: () => {} },
      undefined,
      undefined,
      undefined,
      undefined,
      queueSurfaceFor(session as unknown as AgentSession),
    );
    runtime.handleLetter('{"id":"1","type":"_zu/queue/rebuild","entries":[{"noText":true}]}');
    await settle();
    expect(responses(emitted).find((r) => r.id === "1")).toMatchObject({ success: false });
  });

  test("interrupt：先 abort 再 prompt，受理时即应答", async () => {
    const session = new FakeQueueSession();
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(session as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    runtime.handleLetter('{"id":"1","type":"_zu/interrupt","message":"停下听我的"}');
    await settle();
    expect(session.abortCount).toBe(1);
    // 还没受理：不应答
    expect(responses(emitted).find((r) => r.id === "1")).toBeUndefined();
    session.accept("started");
    await settle();
    expect(responses(emitted).find((r) => r.id === "1")).toMatchObject({
      command: "_zu/interrupt",
      success: true,
      data: { disposition: "started" },
    });
    session.settle();
  });

  test("interrupt 空消息回失败，不 abort", async () => {
    const session = new FakeQueueSession();
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(session as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    runtime.handleLetter('{"id":"1","type":"_zu/interrupt","message":"  "}');
    await settle();
    expect(session.abortCount).toBe(0);
    expect(responses(emitted).find((r) => r.id === "1")).toMatchObject({ success: false });
  });
});

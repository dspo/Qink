import { describe, expect, test } from "bun:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { PiSessionRuntime } from "../runtime";
import { QueueLedger, queueSurfaceFor, type QueueSteerEntry } from "./queue";

/** 假会话：记录 steer/followUp/clearQueue 调用，prompt 挂起由测试受理。 */
class FakeQueueSession {
  steerCalls: Array<{ text: string; images?: unknown }> = [];
  followUpCalls: Array<{ text: string; images?: unknown }> = [];
  clearCount = 0;
  abortCount = 0;
  promptCalls: string[] = [];
  private steering: string[] = [];
  private followUps: string[] = [];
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
  followUp(text: string, images?: unknown): Promise<"queued"> {
    this.followUpCalls.push({ text, ...(images ? { images } : {}) });
    this.followUps.push(text);
    return Promise.resolve("queued");
  }
  clearQueue(): { steering: string[]; followUp: string[] } {
    this.clearCount += 1;
    const steering = [...this.steering];
    const followUp = [...this.followUps];
    this.steering = [];
    this.followUps = [];
    return { steering, followUp };
  }
  getSteeringMessages(): readonly string[] {
    return this.steering;
  }
  getFollowUpMessages(): readonly string[] {
    return this.followUps;
  }
  abort(): Promise<void> {
    this.abortCount += 1;
    return Promise.resolve();
  }
  prompt(text: string, options: { preflightResult?: (d: "started" | "queued" | "handled") => void }): Promise<void> {
    this.promptCalls.push(text);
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

  test("interrupt：先 abort 再 prompt；settle + restore 后才应答（issue_8）", async () => {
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
    expect(session.promptCalls).toEqual(["停下听我的"]);
    // 还没受理：不应答
    expect(responses(emitted).find((r) => r.id === "1")).toBeUndefined();
    session.accept("started");
    await settle();
    // 受理了但轮未 settle：仍不应答（restore 先于应答）
    expect(responses(emitted).find((r) => r.id === "1")).toBeUndefined();
    session.settle();
    await settle();
    expect(responses(emitted).find((r) => r.id === "1")).toMatchObject({
      command: "_zu/interrupt",
      success: true,
      data: { disposition: "started", steering: [] },
    });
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

// ── issue_8：打断的队列隔离（park–prompt–restore）与双道账本 ──────────────

const IMG = [{ type: "image", data: "QUJD", mimeType: "image/png" }] as const;

function runtimeWithQueue(session: FakeQueueSession): {
  runtime: PiSessionRuntime;
  emitted: string[];
  ledger: ReturnType<typeof queueSurfaceFor>["ledger"];
} {
  const emitted: string[] = [];
  const surface = queueSurfaceFor(session as unknown as AgentSession);
  const runtime = PiSessionRuntime.fromSession(
    session as unknown as AgentSession,
    { id: "p1", cwd: "/tmp", out: (line) => emitted.push(line), log: () => {} },
    undefined,
    undefined,
    undefined,
    undefined,
    surface,
  );
  return { runtime, emitted, ledger: surface.ledger };
}

function letter(runtime: PiSessionRuntime, payload: Record<string, unknown>): void {
  runtime.handleLetter(JSON.stringify(payload));
}

describe("打断的队列隔离（issue_8）", () => {
  test("park 后打断轮消费不到引导；settle 后 restore 保序保图片；应答带终表", async () => {
    const session = new FakeQueueSession();
    const { runtime, emitted, ledger } = runtimeWithQueue(session);
    letter(runtime, { id: "s1", type: "steer", message: "甲", images: IMG });
    letter(runtime, { id: "s2", type: "steer", message: "乙" });
    await settle();
    expect(ledger.tracked().map((e) => e.text)).toEqual(["甲", "乙"]);
    letter(runtime, { id: "i1", type: "_zu/interrupt", message: "停下听我的" });
    await settle();
    // park：后端两道已清，prompt 只带打断这一条
    expect(session.getSteeringMessages()).toEqual([]);
    expect(session.promptCalls).toEqual(["停下听我的"]);
    expect(ledger.tracked()).toEqual([]);
    session.accept("started");
    await settle();
    // 打断轮在途：后端队列保持空，restore 还没发生
    expect(session.getSteeringMessages()).toEqual([]);
    expect(responses(emitted).find((r) => r.id === "i1")).toBeUndefined();
    session.settle();
    await settle();
    // restore：保序保图片（重放是 steerCalls 的后两条）
    expect(session.getSteeringMessages()).toEqual(["甲", "乙"]);
    const replays = session.steerCalls.slice(2);
    expect(replays.map((c) => c.text)).toEqual(["甲", "乙"]);
    expect(replays[0].images).toEqual(IMG);
    expect(responses(emitted).find((r) => r.id === "i1")).toMatchObject({
      success: true,
      data: { disposition: "started", steering: ["甲", "乙"] },
    });
  });

  test("打断期间新入队的引导保序：停靠条目在前、新条目在后", async () => {
    const session = new FakeQueueSession();
    const { runtime, emitted } = runtimeWithQueue(session);
    letter(runtime, { id: "s1", type: "steer", message: "甲" });
    letter(runtime, { id: "s2", type: "steer", message: "乙" });
    await settle();
    letter(runtime, { id: "i1", type: "_zu/interrupt", message: "停下" });
    await settle();
    session.accept("started");
    // 打断轮在途时新引导入队（它属于打断轮，不被停靠）
    letter(runtime, { id: "s3", type: "steer", message: "丙" });
    await settle();
    expect(session.getSteeringMessages()).toEqual(["丙"]);
    session.settle();
    await settle();
    expect(session.getSteeringMessages()).toEqual(["甲", "乙", "丙"]);
    expect(responses(emitted).find((r) => r.id === "i1")).toMatchObject({
      data: { steering: ["甲", "乙", "丙"] },
    });
  });

  test("followUp 账本对称：打断停靠/放回排队道，保序保图片", async () => {
    const session = new FakeQueueSession();
    const { runtime, emitted, ledger } = runtimeWithQueue(session);
    letter(runtime, { id: "s1", type: "steer", message: "引导甲" });
    letter(runtime, { id: "f1", type: "follow_up", message: "排队丙", images: IMG });
    letter(runtime, { id: "f2", type: "follow_up", message: "排队丁" });
    await settle();
    expect(ledger.trackedFollowUps().map((e) => e.text)).toEqual(["排队丙", "排队丁"]);
    letter(runtime, { id: "i1", type: "_zu/interrupt", message: "停下" });
    await settle();
    expect(session.getSteeringMessages()).toEqual([]);
    expect(session.getFollowUpMessages()).toEqual([]);
    session.accept("started");
    session.settle();
    await settle();
    expect(session.getSteeringMessages()).toEqual(["引导甲"]);
    expect(session.getFollowUpMessages()).toEqual(["排队丙", "排队丁"]);
    const replays = session.followUpCalls.slice(2);
    expect(replays.map((c) => c.text)).toEqual(["排队丙", "排队丁"]);
    expect(replays[0].images).toEqual(IMG);
    expect(responses(emitted).find((r) => r.id === "i1")).toMatchObject({
      data: { steering: ["引导甲"] },
    });
  });

  test("打断在途时 rebuild：停靠条目认领更新（删除生效），其余重建后端", async () => {
    const session = new FakeQueueSession();
    const { runtime, emitted, ledger } = runtimeWithQueue(session);
    letter(runtime, { id: "s1", type: "steer", message: "甲" });
    letter(runtime, { id: "s2", type: "steer", message: "乙" });
    await settle();
    letter(runtime, { id: "i1", type: "_zu/interrupt", message: "停下" });
    await settle();
    session.accept("started");
    letter(runtime, { id: "s3", type: "steer", message: "丙" });
    await settle();
    // 页面删掉停靠的乙：rebuild 列表 = [甲（停靠）, 丙（新）]
    letter(runtime, { id: "r1", type: "_zu/queue/rebuild", entries: [{ text: "甲" }, { text: "丙" }] });
    await settle();
    expect(responses(emitted).find((r) => r.id === "r1")).toMatchObject({
      success: true,
      data: { steering: ["甲", "丙"] },
    });
    // 后端只有新条目；乙从停靠区消失
    expect(session.getSteeringMessages()).toEqual(["丙"]);
    session.settle();
    await settle();
    expect(session.getSteeringMessages()).toEqual(["甲", "丙"]);
    expect(ledger.tracked().map((e) => e.text)).toEqual(["甲", "丙"]);
  });

  test("嵌套打断：停靠合并，旧 token 的 restore 空转，最新一次统一放回", async () => {
    const session = new FakeQueueSession();
    const { runtime, emitted } = runtimeWithQueue(session);
    letter(runtime, { id: "s1", type: "steer", message: "甲" });
    await settle();
    letter(runtime, { id: "i1", type: "_zu/interrupt", message: "第一次停" });
    await settle();
    session.accept("started");
    letter(runtime, { id: "s2", type: "steer", message: "乙" });
    await settle();
    letter(runtime, { id: "i2", type: "_zu/interrupt", message: "再停" });
    await settle();
    // 第二次 park 合并：甲（已停靠）+ 乙（后端）都进停靠区，后端清
    expect(session.getSteeringMessages()).toEqual([]);
    expect(session.promptCalls).toEqual(["第一次停", "再停"]);
    session.accept("started");
    // 旧打断先落定（被嵌套 abort）：restore 空转，不放回
    session.settle();
    await settle();
    expect(session.getSteeringMessages()).toEqual([]);
    expect(responses(emitted).find((r) => r.id === "i1")).toMatchObject({
      success: true,
      data: { steering: [] },
    });
    // 新打断落定：统一放回，保序
    session.settle();
    await settle();
    expect(session.getSteeringMessages()).toEqual(["甲", "乙"]);
    expect(responses(emitted).find((r) => r.id === "i2")).toMatchObject({
      data: { steering: ["甲", "乙"] },
    });
  });

  test("关掉 queue 扩展：打断退化为文本镜像停靠（图片丢失，话不丢）", async () => {
    const session = new FakeQueueSession();
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(session as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    letter(runtime, { id: "s1", type: "steer", message: "甲", images: IMG });
    letter(runtime, { id: "f1", type: "follow_up", message: "丙" });
    await settle();
    letter(runtime, { id: "i1", type: "_zu/interrupt", message: "停下" });
    await settle();
    expect(session.getSteeringMessages()).toEqual([]);
    expect(session.getFollowUpMessages()).toEqual([]);
    session.accept("started");
    session.settle();
    await settle();
    expect(session.getSteeringMessages()).toEqual(["甲"]);
    expect(session.getFollowUpMessages()).toEqual(["丙"]);
    // 文本镜像只有文本：重放不带图片（知情降级）
    expect(session.steerCalls.at(-1)!.images).toBeUndefined();
    expect(responses(emitted).find((r) => r.id === "i1")).toMatchObject({
      data: { steering: ["甲"] },
    });
  });

  test("打断失败（受理前抛错）也 restore：停靠的话不丢", async () => {
    const session = new FakeQueueSession();
    const { runtime, emitted } = runtimeWithQueue(session);
    letter(runtime, { id: "s1", type: "steer", message: "甲" });
    await settle();
    // prompt 直接抛错（未受理）
    session.prompt = () => Promise.reject(new Error("no model"));
    letter(runtime, { id: "i1", type: "_zu/interrupt", message: "停下" });
    await settle();
    expect(session.getSteeringMessages()).toEqual(["甲"]);
    expect(responses(emitted).find((r) => r.id === "i1")).toMatchObject({
      success: false,
      error: "no model",
    });
  });
});

describe("双道账本（issue_8）", () => {
  test("retireInjected：先认领引导道、再认领排队道（与 SDK 同口径）", () => {
    const session = new FakeQueueSession();
    const ledger = new QueueLedger(session as unknown as AgentSession);
    ledger.track({ text: "同文" });
    ledger.trackFollowUp({ text: "同文" });
    ledger.trackFollowUp({ text: "独排队" });
    ledger.retireInjected({ role: "user", content: "同文" });
    expect(ledger.tracked()).toHaveLength(0);
    expect(ledger.trackedFollowUps().map((e) => e.text)).toEqual(["同文", "独排队"]);
    ledger.retireInjected({ role: "user", content: "同文" });
    expect(ledger.trackedFollowUps().map((e) => e.text)).toEqual(["独排队"]);
  });

  test("rebuild 保留排队道：clearQueue 连清两道，重放时带回", async () => {
    const session = new FakeQueueSession();
    const ledger = new QueueLedger(session as unknown as AgentSession);
    await session.steer("甲");
    ledger.track({ text: "甲" });
    await session.followUp("丙", IMG);
    ledger.trackFollowUp({ text: "丙", images: [...IMG] });
    const result = await ledger.rebuild([{ text: "乙" }]);
    expect(result.steering).toEqual(["乙"]);
    expect(session.getFollowUpMessages()).toEqual(["丙"]);
    expect(session.followUpCalls.at(-1)!.images).toEqual(IMG);
    expect(ledger.trackedFollowUps().map((e) => e.text)).toEqual(["丙"]);
  });

  test("park 兜底：文本镜像里账本没记的散条补进停靠区（不丢话）", async () => {
    const session = new FakeQueueSession();
    const ledger = new QueueLedger(session as unknown as AgentSession);
    await session.steer("已记");
    ledger.track({ text: "已记" });
    await session.steer("散条"); // 受理与 track 之间的微任务窗：账本没记
    const token = await ledger.park();
    expect(session.getSteeringMessages()).toEqual([]);
    await ledger.restore(token);
    expect(session.getSteeringMessages()).toEqual(["已记", "散条"]);
  });
});

// ── issue_8 review 收口：受理前窗口串行、降级保序、restore 失败回填 ──────────

describe("评审收口（issue_8 review）", () => {
  test("意见1：受理前窗口嵌套打断——第二条排队等第一条受理，隔离不破坏、两条话都不丢", async () => {
    const session = new FakeQueueSession();
    const { runtime, emitted } = runtimeWithQueue(session);
    letter(runtime, { id: "s1", type: "steer", message: "甲" });
    await settle();
    // 第一条打断卡在 abort 窗口（长工具 abort 未落定）：prompt 尚未受理
    let releaseAbort!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseAbort = resolve;
    });
    const realAbort = session.abort.bind(session);
    session.abort = () => {
      void realAbort();
      return gate;
    };
    letter(runtime, { id: "i1", type: "_zu/interrupt", message: "第一次停" });
    await settle();
    // 第二条在第一条 abort/park 期间到达：不得并发推进
    letter(runtime, { id: "i2", type: "_zu/interrupt", message: "再停" });
    await settle();
    expect(session.promptCalls).toEqual([]);
    expect(session.getSteeringMessages()).toEqual(["甲"]);
    releaseAbort();
    await settle();
    // 第一条受理段推进：park 清后端、prompt 只带第一条；第二条仍排队（第一条未受理）
    expect(session.promptCalls).toEqual(["第一次停"]);
    expect(session.getSteeringMessages()).toEqual([]);
    session.accept("started");
    await settle();
    // 第一条受理 → 第二条受理段：abort → park 合并 → prompt 第二条
    expect(session.promptCalls).toEqual(["第一次停", "再停"]);
    session.accept("started");
    await settle();
    // 第一条被嵌套 abort 落定：restore 空转（token 接管），停靠队列不进第二条在途轮
    session.settle();
    await settle();
    expect(session.getSteeringMessages()).toEqual([]);
    expect(responses(emitted).find((r) => r.id === "i1")).toMatchObject({
      success: true,
      data: { steering: [] },
    });
    // 第二条落定：统一放回，甲回到后端；两条打断消息都发出去了
    session.settle();
    await settle();
    expect(session.getSteeringMessages()).toEqual(["甲"]);
    expect(responses(emitted).find((r) => r.id === "i2")).toMatchObject({
      success: true,
      data: { steering: ["甲"] },
    });
    expect(session.promptCalls).toEqual(["第一次停", "再停"]);
  });

  test("意见4：关 queue 扩展——放回时停靠在前、打断期间新条目在后（对齐账本）", async () => {
    const session = new FakeQueueSession();
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(session as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    letter(runtime, { id: "s1", type: "steer", message: "甲" });
    letter(runtime, { id: "f1", type: "follow_up", message: "丙" });
    await settle();
    letter(runtime, { id: "i1", type: "_zu/interrupt", message: "停下" });
    await settle();
    session.accept("started");
    // 打断期间新入队的条目属于打断轮之后的后端队列
    letter(runtime, { id: "s2", type: "steer", message: "乙" });
    letter(runtime, { id: "f2", type: "follow_up", message: "丁" });
    await settle();
    session.settle();
    await settle();
    expect(session.getSteeringMessages()).toEqual(["甲", "乙"]);
    expect(session.getFollowUpMessages()).toEqual(["丙", "丁"]);
    expect(responses(emitted).find((r) => r.id === "i1")).toMatchObject({
      data: { steering: ["甲", "乙"] },
    });
  });

  test("关 queue 扩展：嵌套打断合并接管，旧 restore 空转（与账本同款纪律）", async () => {
    const session = new FakeQueueSession();
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(session as unknown as AgentSession, {
      id: "p1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    letter(runtime, { id: "s1", type: "steer", message: "甲" });
    await settle();
    letter(runtime, { id: "i1", type: "_zu/interrupt", message: "第一次停" });
    await settle();
    session.accept("started");
    letter(runtime, { id: "s2", type: "steer", message: "乙" });
    await settle();
    letter(runtime, { id: "i2", type: "_zu/interrupt", message: "再停" });
    await settle();
    expect(session.getSteeringMessages()).toEqual([]);
    session.accept("started");
    session.settle(); // 旧打断被嵌套 abort 落定：restore 空转
    await settle();
    expect(session.getSteeringMessages()).toEqual([]);
    expect(responses(emitted).find((r) => r.id === "i1")).toMatchObject({
      success: true,
      data: { steering: [] },
    });
    session.settle();
    await settle();
    expect(session.getSteeringMessages()).toEqual(["甲", "乙"]);
    expect(responses(emitted).find((r) => r.id === "i2")).toMatchObject({
      data: { steering: ["甲", "乙"] },
    });
  });

  test("意见5：restore 重放中途抛错——未重放尾部回填停靠，话不丢", async () => {
    const session = new FakeQueueSession();
    const ledger = new QueueLedger(session as unknown as AgentSession);
    for (const text of ["甲", "乙", "丙"]) {
      await session.steer(text);
      ledger.track({ text });
    }
    const token = await ledger.park();
    // 重放第 2 条（乙）时抛错
    const realSteer = session.steer.bind(session);
    let calls = 0;
    session.steer = (text: string, images?: unknown) => {
      calls += 1;
      if (calls === 2) return Promise.reject(new Error("boom"));
      return realSteer(text, images);
    };
    await expect(ledger.restore(token)).rejects.toThrow("boom");
    // 甲已重放成功（后端与账本持有）；乙丙回填停靠，不从两侧同时消失
    expect(session.getSteeringMessages()).toEqual(["甲"]);
    expect(ledger.tracked().map((e) => e.text)).toEqual(["甲"]);
    // 后续 park+restore 接管回填的停靠区：三条话都在（不静默丢）
    session.steer = realSteer;
    const token2 = await ledger.park();
    await ledger.restore(token2);
    expect([...session.getSteeringMessages()].sort()).toEqual(["丙", "乙", "甲"].sort());
    expect(ledger.tracked()).toHaveLength(3);
  });

  test("意见5：restore 在排队道重放中途抛错——引导已放回、排队尾部回填", async () => {
    const session = new FakeQueueSession();
    const ledger = new QueueLedger(session as unknown as AgentSession);
    await session.steer("引导甲");
    ledger.track({ text: "引导甲" });
    for (const text of ["排队丙", "排队丁"]) {
      await session.followUp(text);
      ledger.trackFollowUp({ text });
    }
    const token = await ledger.park();
    const realFollowUp = session.followUp.bind(session);
    let calls = 0;
    session.followUp = (text: string, images?: unknown) => {
      calls += 1;
      if (calls === 2) return Promise.reject(new Error("boom"));
      return realFollowUp(text, images);
    };
    await expect(ledger.restore(token)).rejects.toThrow("boom");
    expect(session.getSteeringMessages()).toEqual(["引导甲"]);
    expect(session.getFollowUpMessages()).toEqual(["排队丙"]);
    session.followUp = realFollowUp;
    const token2 = await ledger.park();
    await ledger.restore(token2);
    expect([...session.getFollowUpMessages()].sort()).toEqual(["排队丙", "排队丁"].sort());
  });
});

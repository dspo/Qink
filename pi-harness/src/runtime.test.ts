import { describe, expect, test } from "bun:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { PiSessionRuntime } from "./runtime";

/** 假 session：prompt() 一直挂起，由测试显式受理/放行/拒绝 */
class FakePromptSession {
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

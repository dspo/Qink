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
  });
});
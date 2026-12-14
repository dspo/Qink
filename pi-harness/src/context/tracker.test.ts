/**
 * 追踪器：request ↔ draft-preview 切换、换模型/compact 作废、revision 同轮
 * 合并加一、预演只读无副作用。附 sections 回放/解析的往返测试。
 */

import { describe, expect, test } from "bun:test";
import type { AgentSession, SessionEntry, ToolInfo } from "@earendil-works/pi-coding-agent";
import type { ContextCompositionData } from "@steer/pi-contracts";
import { ContextCompositionTracker, parseSections, replaySections } from "./tracker";
import type { ContextMessage } from "./classify";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function msg(value: unknown): ContextMessage {
  return value as ContextMessage;
}

function user(text: string): ContextMessage {
  return msg({ role: "user", content: text, timestamp: 0 });
}

function systemMessage(sections: Record<string, string | null>, content = ""): ContextMessage {
  return msg({ role: "system", content, sections, timestamp: 0 });
}

function assistantWithUsage(fields: { input: number; cacheRead: number; cacheWrite: number; output: number }): ContextMessage {
  return msg({
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude",
    usage: { ...fields, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: 0,
  });
}

function builtinTool(name: string, description: string): ToolInfo {
  return {
    name,
    description,
    parameters: {} as ToolInfo["parameters"],
    exposure: "direct",
    sourceInfo: { path: `builtin:${name}`, source: "builtin", scope: "temporary", origin: "top-level" },
  } as ToolInfo;
}

/** 假会话：只暴露追踪器读的面，并计数读调用（预演无副作用的证人） */
class FakeSession {
  model: { provider: string; id: string; contextWindow: number } | undefined = {
    provider: "anthropic",
    id: "claude",
    contextWindow: 1000,
  };
  private prompt = "You are a coding assistant.\n\n<tools>\n- read: Read a file\n</tools>";
  tools: ToolInfo[] = [builtinTool("read", "Read a file")];
  private conversation: ContextMessage[] = [user("u".repeat(40))];
  entries: SessionEntry[] = [];
  reads = { getAllTools: 0, getEntries: 0, systemPrompt: 0, messages: 0 };

  get systemPrompt(): string {
    this.reads.systemPrompt += 1;
    return this.prompt;
  }

  set systemPrompt(value: string) {
    this.prompt = value;
  }

  get messages(): ContextMessage[] {
    this.reads.messages += 1;
    return this.conversation;
  }

  set messages(value: ContextMessage[]) {
    this.conversation = value;
  }

  getAllTools(): ToolInfo[] {
    this.reads.getAllTools += 1;
    return this.tools;
  }

  get sessionManager(): { getEntries: () => SessionEntry[] } {
    return {
      getEntries: () => {
        this.reads.getEntries += 1;
        return this.entries;
      },
    };
  }

  asSession(): AgentSession {
    return this as unknown as AgentSession;
  }
}

const MODEL = { providerId: "anthropic", modelId: "claude", contextWindow: 1000 };

function capture(tracker: ContextCompositionTracker, overrides?: { model?: typeof MODEL }): void {
  tracker.captureRequest(
    [systemMessage({ preamble: "p".repeat(40) }), user("u".repeat(80))],
    [builtinTool("read", "d".repeat(40))],
    overrides?.model ?? MODEL,
  );
}

describe("ContextCompositionTracker phases", () => {
  test("快照有效且模型相同 → request；usage 到达补 provider 对照数", () => {
    const tracker = new ContextCompositionTracker();
    const session = new FakeSession();
    capture(tracker);
    const before = tracker.get(session.asSession());
    expect(before.enabled).toBe(true);
    expect(before.phase).toBe("request");
    expect(before.tokenMethod).toBe("estimated");
    expect(before.model).toEqual(MODEL);
    expect(before.providerInputTokens).toBeNull();
    expect(before.providerContextTokens).toBeNull();
    // 快照口径：preamble 10 + user 20 + 工具 schema（{} 2 chars + 40 desc → 11）
    expect(before.estimatedTokens).toBe(10 + 20 + 11);
    expect(before.freeTokens).toBe(1000 - before.estimatedTokens);

    tracker.recordUsage(assistantWithUsage({ input: 10, cacheRead: 80, cacheWrite: 5, output: 7 }));
    const after = tracker.get(session.asSession());
    expect(after.phase).toBe("request");
    // prompt 侧总输入 = input + cacheRead + cacheWrite；上下文占用 = 分量之和
    expect(after.providerInputTokens).toBe(95);
    expect(after.providerContextTokens).toBe(102);
  });

  test("所查模型与快照不同 → draft-preview（用会话当前状态，窗口未知 null）", () => {
    const tracker = new ContextCompositionTracker();
    const session = new FakeSession();
    capture(tracker);
    const data = tracker.get(session.asSession(), { providerId: "openai", modelId: "gpt" });
    expect(data.phase).toBe("draft-preview");
    expect(data.model).toEqual({ providerId: "openai", modelId: "gpt", contextWindow: null });
    expect(data.providerInputTokens).toBeNull();
    expect(data.providerContextTokens).toBeNull();
    expect(data.freeTokens).toBeNull();
    // 预演口径来自会话当前状态：systemPrompt 解析 + getAllTools + messages
    expect(session.reads.getAllTools).toBeGreaterThan(0);
    expect(data.estimatedTokens).toBeGreaterThan(0);
  });

  test("快照模型与所查模型相同但会话已换模型 → 仍回 request", () => {
    const tracker = new ContextCompositionTracker();
    const session = new FakeSession();
    capture(tracker);
    session.model = { provider: "openai", id: "gpt", contextWindow: 2000 };
    const data = tracker.get(session.asSession(), { providerId: "anthropic", modelId: "claude" });
    expect(data.phase).toBe("request");
  });

  test("invalidate（compact/换模型/MCP）作废快照 → draft-preview", () => {
    const tracker = new ContextCompositionTracker();
    const session = new FakeSession();
    capture(tracker);
    tracker.invalidate();
    const data = tracker.get(session.asSession());
    expect(data.phase).toBe("draft-preview");
    expect(data.model).toEqual(MODEL);
    expect(data.freeTokens).toBe(1000 - data.estimatedTokens);
  });

  test("无快照 → draft-preview；无模型 → 空标识与 null 窗口", () => {
    const tracker = new ContextCompositionTracker();
    const session = new FakeSession();
    expect(tracker.get(session.asSession()).phase).toBe("draft-preview");
    session.model = undefined;
    const data = tracker.get(session.asSession());
    expect(data.model).toEqual({ providerId: "", modelId: "", contextWindow: null });
    expect(data.freeTokens).toBeNull();
  });

  test("freeTokens 不为负", () => {
    const tracker = new ContextCompositionTracker();
    const session = new FakeSession();
    capture(tracker, { model: { ...MODEL, contextWindow: 1 } });
    expect(tracker.get(session.asSession()).freeTokens).toBe(0);
  });
});

describe("ContextCompositionTracker revision", () => {
  test("同轮多次变更合并加一，跨轮单调递增", async () => {
    const tracker = new ContextCompositionTracker();
    expect(tracker.currentRevision).toBe(0);
    capture(tracker);
    tracker.invalidate();
    capture(tracker);
    tracker.recordUsage(assistantWithUsage({ input: 1, cacheRead: 0, cacheWrite: 0, output: 1 }));
    await tick();
    expect(tracker.currentRevision).toBe(1);
    tracker.invalidate();
    tracker.invalidate();
    await tick();
    expect(tracker.currentRevision).toBe(2);
    const session = new FakeSession();
    expect(tracker.get(session.asSession()).revision).toBe(2);
  });

  test("无变更不加修订号", async () => {
    const tracker = new ContextCompositionTracker();
    const session = new FakeSession();
    tracker.get(session.asSession());
    tracker.get(session.asSession());
    await tick();
    expect(tracker.currentRevision).toBe(0);
  });
});

describe("draft-preview 无副作用", () => {
  test("预演只读会话状态，不改消息/工具/条目", () => {
    // 固定时钟：读数带 measuredAt，两次读跨过毫秒边界时「两次一致」会偶发失败
    const tracker = new ContextCompositionTracker({ now: () => 1_700_000_000_000 });
    const session = new FakeSession();
    const messagesRef = session.messages;
    const messagesJson = JSON.stringify(session.messages);
    const toolsRef = session.tools;
    const entriesRef = session.entries;
    session.reads = { getAllTools: 0, getEntries: 0, systemPrompt: 0, messages: 0 };
    const first = tracker.get(session.asSession());
    const second = tracker.get(session.asSession());
    const readsAfterGet = { ...session.reads };
    expect(second).toEqual(first);
    expect(session.messages).toBe(messagesRef);
    expect(JSON.stringify(session.messages)).toBe(messagesJson);
    expect(session.tools).toBe(toolsRef);
    expect(session.entries).toBe(entriesRef);
    expect(readsAfterGet).toEqual({ getAllTools: 2, getEntries: 2, systemPrompt: 2, messages: 2 });
  });

  test("captureRequest 不改输入数组", () => {
    const tracker = new ContextCompositionTracker();
    const messages = [systemMessage({ preamble: "p" }), user("u")];
    const tools = [builtinTool("read", "d")];
    const messagesJson = JSON.stringify(messages);
    tracker.captureRequest(messages, tools, MODEL);
    expect(JSON.stringify(messages)).toBe(messagesJson);
    expect(messages.length).toBe(2);
    expect(tools.length).toBe(1);
  });
});

describe("头条测量（contextUsage，与 phase 解耦）", () => {
  test("读面不齐（无 getContextUsage/投影面）→ 诚实未知态，不拿分解估算冒充", () => {
    const tracker = new ContextCompositionTracker();
    const session = new FakeSession();
    capture(tracker);
    const data = tracker.get(session.asSession());
    expect(data.phase).toBe("request");
    expect(data.estimatedTokens).toBeGreaterThan(0);
    expect(data.contextUsage).toEqual({ tokens: null, contextWindow: 1000, percent: null, usageTokens: 0 });
  });

  test("测量面齐全 → 透传单一测量源；request/draft-preview 两态都带同一会话当前态", () => {
    class MeasuredSession extends FakeSession {
      getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } {
        return { tokens: 123, contextWindow: 1000, percent: 12.3 };
      }
      override get sessionManager(): {
        getEntries: () => SessionEntry[];
        buildSessionProjection: () => unknown;
        getBranch: () => SessionEntry[];
      } {
        return {
          getEntries: () => this.entries,
          buildSessionProjection: () => ({ entries: [], messages: [], thinkingLevel: "off", model: null }),
          getBranch: () => [],
        };
      }
    }
    const tracker = new ContextCompositionTracker();
    const session = new MeasuredSession();
    capture(tracker);
    // 投影无消息 → 无有效 usage，native 纯估算透传（usageTokens=0）
    const request = tracker.get(session.asSession());
    expect(request.contextUsage).toEqual({ tokens: 123, contextWindow: 1000, percent: 12.3, usageTokens: 0 });
    tracker.invalidate();
    const preview = tracker.get(session.asSession());
    expect(preview.phase).toBe("draft-preview");
    expect(preview.contextUsage).toEqual(request.contextUsage);
  });
});

describe("sections 回放与解析", () => {
  test("replaySections：首条声明 + 后续补丁 + null 移除", () => {
    const sections = replaySections([
      systemMessage({ preamble: "base", rules: "r1" }),
      user("u"),
      systemMessage({ rules: "r2", "zu-dispatch": "d" }),
      systemMessage({ rules: null }),
    ]);
    expect(sections).toEqual({ preamble: "base", rules: null, "zu-dispatch": "d" });
  });

  test("replaySections：forced prompt（无节）content 记为 preamble", () => {
    const sections = replaySections([msg({ role: "system", content: "forced prompt", timestamp: 0 })]);
    expect(sections).toEqual({ preamble: "forced prompt" });
  });

  test("parseSections：pi 渲染规则往返（preamble 无标签，其余独行标签包裹）", () => {
    const prompt = "You are a coding assistant.\n\n<tools>\n- read: Read a file\n</tools>\n\n<zu-dispatch>\nrule text\n</zu-dispatch>";
    const sections = parseSections(prompt);
    expect(sections).toEqual({
      preamble: "You are a coding assistant.",
      tools: "<tools>\n- read: Read a file\n</tools>",
      "zu-dispatch": "<zu-dispatch>\nrule text\n</zu-dispatch>",
    });
    // 往返：解析出的节值与回放口径同形（含标签），估算一致
    const tracker = new ContextCompositionTracker();
    const session = new FakeSession();
    session.systemPrompt = prompt;
    const data: ContextCompositionData = tracker.get(session.asSession());
    const toolPrompt = data.categories.find((category) => category.id === "tool_prompt");
    expect(toolPrompt!.chars).toBe("<tools>\n- read: Read a file\n</tools>".length);
  });

  test("parseSections：空 prompt 与未闭合标签的降级", () => {
    expect(parseSections("")).toEqual({});
    expect(parseSections("plain text only")).toEqual({ preamble: "plain text only" });
    // 未闭合标签不识别为节，文本归 preamble（启发式降级，不抛）
    expect(parseSections("<tools>\nno closing")).toEqual({ preamble: "<tools>\nno closing" });
  });
});
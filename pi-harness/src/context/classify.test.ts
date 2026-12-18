/**
 * 分类纯函数：细类别落点、粗投影（tokens 与 chars 双口径）、deferred/codemode
 * 只计名描、0 值类别省略、items top-50 降序与名截断。消息 tokens 与 SDK
 * estimateTokens 恒等（chars/4 同口径）。
 */

import { describe, expect, test } from "bun:test";
import { estimateTokens, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { classify, messageChars, type ContextMessage } from "./classify";

/** 工具夹具：来源经 sourceInfo.path / namespace，exposure 显式给定 */
function tool(
  name: string,
  opts: {
    exposure?: ToolInfo["exposure"];
    source?: "builtin" | "extension" | "mcp";
    description?: string;
    parameters?: Record<string, unknown>;
    promptGuidelines?: string[];
  } = {},
): ToolInfo {
  const source = opts.source ?? "extension";
  return {
    name,
    description: opts.description ?? "",
    parameters: (opts.parameters ?? {}) as ToolInfo["parameters"],
    ...(opts.promptGuidelines ? { promptGuidelines: opts.promptGuidelines } : {}),
    exposure: opts.exposure ?? "direct",
    ...(source === "mcp" ? { namespace: { name: `mcp__${name}` } } : {}),
    sourceInfo: {
      path: source === "builtin" ? `builtin:${name}` : source === "mcp" ? `builtin:mcp` : `/ext/${name}.ts`,
      source: source === "builtin" ? "builtin" : "test",
      scope: "temporary",
      origin: "top-level",
    },
  } as ToolInfo;
}

/** 消息夹具：形状照 pi-ai 类型，估算只读计数字段 */
function msg(value: unknown): ContextMessage {
  return value as ContextMessage;
}

function user(text: string): ContextMessage {
  return msg({ role: "user", content: text, timestamp: 0 });
}

function assistant(text: string): ContextMessage {
  return msg({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "m",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    stopReason: "stop",
    timestamp: 0,
  });
}

function toolResult(toolName: string, text: string): ContextMessage {
  return msg({ role: "toolResult", toolCallId: "c1", toolName, content: [{ type: "text", text }], isError: false, timestamp: 0 });
}

function fineOf(result: ReturnType<typeof classify>, id: string) {
  return result.categories.find((category) => category.id === id);
}

function coarseOf(result: ReturnType<typeof classify>, id: string) {
  return result.coarse.find((category) => category.id === id);
}

describe("classify sections", () => {
  test("命名节落点与粗投影（tokens/chars 双口径）", () => {
    const text = (ch: string) => ch.repeat(40); // 40 chars → 10 tokens
    const result = classify({
      sections: {
        preamble: text("a"),
        rules: text("b"),
        docs: text("c"),
        addendum: text("d"),
        model: text("m"),
        tools: text("t"),
        skills: text("s"),
        project_context: text("p"),
        cwd: text("w"),
        "zu-dispatch": text("z"),
      },
      tools: [],
      messages: [],
    });
    expect(fineOf(result, "system_prompt")).toMatchObject({ tokens: 50, chars: 200 });
    expect(fineOf(result, "tool_prompt")).toMatchObject({ tokens: 10, chars: 40 });
    expect(fineOf(result, "skills")).toMatchObject({ tokens: 10, chars: 40 });
    expect(fineOf(result, "instructions")).toMatchObject({ tokens: 10, chars: 40 });
    expect(fineOf(result, "reminders")).toMatchObject({ tokens: 20, chars: 80 });
    expect(coarseOf(result, "system_prompt")).toEqual({ id: "system_prompt", tokens: 50, chars: 200 });
    expect(coarseOf(result, "system_tools")).toEqual({ id: "system_tools", tokens: 10, chars: 40 });
    expect(coarseOf(result, "skills")).toEqual({ id: "skills", tokens: 10, chars: 40 });
    expect(coarseOf(result, "other")).toEqual({ id: "other", tokens: 30, chars: 120 });
    expect(result.estimatedTokens).toBe(100);
    // 0 值类别省略：没有消息与工具，messages/mcp_tools 不在
    expect(coarseOf(result, "messages")).toBeUndefined();
    expect(coarseOf(result, "mcp_tools")).toBeUndefined();
    // items 按节名
    expect(fineOf(result, "reminders")!.items).toEqual([
      { name: "cwd", tokens: 10 },
      { name: "zu-dispatch", tokens: 10 },
    ]);
  });

  test("null 节（已移除）与空节不计", () => {
    const result = classify({ sections: { preamble: null, rules: "", cwd: "/tmp" }, tools: [], messages: [] });
    expect(result.categories.map((category) => category.id)).toEqual(["reminders"]);
  });

  test("空输入：全部省略", () => {
    const result = classify({ tools: [], messages: [] });
    expect(result.categories).toEqual([]);
    expect(result.coarse).toEqual([]);
    expect(result.estimatedTokens).toBe(0);
  });
});

describe("classify tools", () => {
  test("direct 按来源落 schema 类别，计全部 schema 文本", () => {
    const parameters = { type: "object", properties: { path: { type: "string" } } };
    const builtin = tool("read", { source: "builtin", description: "Read a file", parameters, promptGuidelines: ["use read"] });
    const extension = tool("todo_write", { description: "Write todos", parameters });
    const mcp = tool("docs_search", { source: "mcp", description: "Search docs", parameters });
    const result = classify({ tools: [builtin, extension, mcp], messages: [] });
    const schemaChars = JSON.stringify(parameters).length;
    expect(fineOf(result, "system_tool_schemas")!.chars).toBe(schemaChars + "Read a file".length + "use read".length);
    expect(fineOf(result, "extension_tool_schemas")!.chars).toBe(schemaChars + "Write todos".length);
    expect(fineOf(result, "mcp_tool_schemas")!.chars).toBe(schemaChars + "Search docs".length);
    expect(coarseOf(result, "system_tools")!.tokens).toBe(
      fineOf(result, "system_tool_schemas")!.tokens + fineOf(result, "extension_tool_schemas")!.tokens,
    );
    expect(coarseOf(result, "mcp_tools")!.tokens).toBe(fineOf(result, "mcp_tool_schemas")!.tokens);
  });

  test("model-only 也声明给模型（SDK ToolExposure 契约），计全部 schema", () => {
    const result = classify({ tools: [tool("ask_user_question", { exposure: "model-only", description: "x".repeat(40) })], messages: [] });
    expect(fineOf(result, "extension_tool_schemas")!.chars).toBe(JSON.stringify({}).length + 40);
  });

  test("deferred/codemode 只计名描，粗投影按来源归 system/mcp", () => {
    const bigSchema = { blob: "x".repeat(4000) };
    const deferredBuiltin = tool("bash", { source: "builtin", exposure: "deferred", description: "d".repeat(40), parameters: bigSchema });
    const codemodeMcp = tool("sheets_read", { source: "mcp", exposure: "codemode", description: "m".repeat(40), parameters: bigSchema });
    const result = classify({ tools: [deferredBuiltin, codemodeMcp], messages: [] });
    const deferred = fineOf(result, "deferred_tool_schemas")!;
    // 只计 name + description，schema 不参与
    expect(deferred.chars).toBe("bash".length + 40 + "sheets_read".length + 40);
    expect(deferred.tokens).toBe(Math.ceil(deferred.chars / 4));
    expect(fineOf(result, "system_tool_schemas")).toBeUndefined();
    expect(fineOf(result, "mcp_tool_schemas")).toBeUndefined();
    // 粗投影分流：builtin deferred → system_tools；mcp codemode → mcp_tools
    expect(coarseOf(result, "system_tools")!.chars).toBe("bash".length + 40);
    expect(coarseOf(result, "mcp_tools")!.chars).toBe("sheets_read".length + 40);
  });

  test("hidden 不可达，不计", () => {
    const result = classify({ tools: [tool("secret", { exposure: "hidden", description: "x".repeat(100) })], messages: [] });
    expect(result.categories).toEqual([]);
  });

  test("items top-50 降序、名 ≤200 字符", () => {
    const longName = "n".repeat(300);
    const tools = [
      tool(longName, { description: "x".repeat(4000) }),
      ...Array.from({ length: 60 }, (_, i) => tool(`t${i}`, { description: "x".repeat((i + 1) * 4) })),
    ];
    const result = classify({ tools, messages: [] });
    const items = fineOf(result, "extension_tool_schemas")!.items!;
    expect(items.length).toBe(50);
    expect(items[0]!.name).toBe("n".repeat(200));
    for (let i = 1; i < items.length; i++) expect(items[i - 1]!.tokens).toBeGreaterThanOrEqual(items[i]!.tokens);
    // 类别总量仍是全部 61 个工具的和，不因 top-50 截断
    expect(fineOf(result, "extension_tool_schemas")!.tokens).toBeGreaterThan(items.reduce((sum, item) => sum + item.tokens, 0));
  });
});

describe("classify messages", () => {
  test("消息逐条与 estimateTokens 恒等；toolResult 条目细到工具名", () => {
    const messages = [user("u".repeat(41)), assistant("a".repeat(80)), toolResult("read", "r".repeat(120))];
    const result = classify({ tools: [], messages });
    const expected = messages.reduce((sum, message) => sum + estimateTokens(message), 0);
    expect(fineOf(result, "messages")!.tokens).toBe(expected);
    for (const message of messages) expect(estimateTokens(message)).toBe(Math.ceil(messageChars(message) / 4));
    expect(fineOf(result, "messages")!.items).toEqual([
      { name: "toolResult:read", tokens: 30 },
      { name: "assistant", tokens: 20 },
      { name: "user", tokens: 11 },
    ]);
    expect(coarseOf(result, "messages")!.tokens).toBe(expected);
  });

  test("!! 的 bashExecution 不计入上下文估算（excludeFromContext 与 SDK estimateTokens 同口径）", () => {
    const visible = msg({ role: "bashExecution", command: "printf hi", output: "hi".repeat(20), timestamp: 0 });
    const excluded = msg({
      role: "bashExecution",
      command: "printf secret",
      output: "secret".repeat(20),
      excludeFromContext: true,
      timestamp: 0,
    });
    const result = classify({ tools: [], messages: [visible, excluded] });
    expect(messageChars(excluded)).toBe(0);
    expect(estimateTokens(excluded)).toBe(0);
    expect(fineOf(result, "messages")!.chars).toBe(messageChars(visible));
    expect(fineOf(result, "messages")!.tokens).toBe(estimateTokens(visible));
  });

  test("compactionSummary 消息与显式摘要归 compact_summary，粗投影进 messages", () => {
    const messages = [msg({ role: "compactionSummary", summary: "s".repeat(40), tokensBefore: 100, timestamp: 0 }), user("u".repeat(40))];
    const result = classify({ tools: [], messages, compactionSummaries: ["x".repeat(80)] });
    expect(fineOf(result, "compact_summary")).toMatchObject({ tokens: 30, chars: 120 });
    expect(fineOf(result, "messages")!.tokens).toBe(10);
    expect(coarseOf(result, "messages")!.tokens).toBe(40);
    expect(coarseOf(result, "messages")!.chars).toBe(160);
  });

  test("首条 system 由 sections 表达不重复计；其后 system content 归 reminders", () => {
    const messages = [
      msg({ role: "system", content: "", sections: { preamble: "p".repeat(40) }, timestamp: 0 }),
      user("u".repeat(40)),
      msg({ role: "system", content: "extra instruction", timestamp: 0 }),
    ];
    const result = classify({ sections: { preamble: "p".repeat(40) }, tools: [], messages });
    expect(fineOf(result, "system_prompt")!.tokens).toBe(10);
    expect(fineOf(result, "reminders")!.chars).toBe("extra instruction".length);
    expect(fineOf(result, "messages")!.tokens).toBe(10);
  });

  test("粗投影 chars = 归属细类别 chars 之和（含 deferred 分流）", () => {
    const result = classify({
      sections: { preamble: "p".repeat(40), tools: "t".repeat(40), project_context: "i".repeat(40), cwd: "/tmp" },
      tools: [
        tool("read", { source: "builtin", description: "d".repeat(40) }),
        tool("bash", { source: "builtin", exposure: "deferred", description: "d".repeat(40) }),
        tool("docs_search", { source: "mcp", description: "d".repeat(40) }),
        tool("sheets_read", { source: "mcp", exposure: "codemode", description: "d".repeat(40) }),
      ],
      messages: [user("u".repeat(40))],
    });
    const charsOf = (id: string) => fineOf(result, id)?.chars ?? 0;
    expect(coarseOf(result, "system_tools")!.chars).toBe(
      charsOf("tool_prompt") + charsOf("system_tool_schemas") + "bash".length + 40,
    );
    expect(coarseOf(result, "mcp_tools")!.chars).toBe(charsOf("mcp_tool_schemas") + "sheets_read".length + 40);
    expect(coarseOf(result, "other")!.chars).toBe(charsOf("instructions") + charsOf("reminders"));
    expect(coarseOf(result, "messages")!.chars).toBe(charsOf("messages") + charsOf("compact_summary"));
    // 总量守恒：粗投影 tokens 之和 = estimatedTokens
    expect(result.coarse.reduce((sum, category) => sum + category.tokens, 0)).toBe(result.estimatedTokens);
  });
});
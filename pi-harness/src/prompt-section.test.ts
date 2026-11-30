/**
 * 字节稳定的 prompt 节机制的单测。假 ExtensionAPI，不碰 pi，不碰会话：
 * 处理器的契约就是全部。
 */

import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DISPATCH_RULE, promptSectionExtension } from "./prompt-section";

// ---------------------------------------------------------------- 夹具

/** 假 ExtensionAPI：按事件名记录 `on` 注册。 */
function fakePi() {
  const registered = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const pi = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      const list = registered.get(event) ?? [];
      list.push(handler);
      registered.set(event, list);
      return () => {
        const rest = (registered.get(event) ?? []).filter((h) => h !== handler);
        registered.set(event, rest);
      };
    },
  };
  return { pi: pi as unknown as ExtensionAPI, registered };
}

/** 最小 before_agent_start 事件：只含处理器允许碰的字段。 */
function event(sections: Record<string, string> = {}): Record<string, unknown> {
  return { systemPromptOptions: { sections } };
}

// ------------------------------------------------------------------ 测试

describe("promptSectionExtension", () => {
  test("只注册一个 before_agent_start 处理器，别处不注册", () => {
    const { pi, registered } = fakePi();
    promptSectionExtension("zu-dispatch", DISPATCH_RULE)(pi);
    expect([...registered.keys()]).toEqual(["before_agent_start"]);
    expect(registered.get("before_agent_start")).toHaveLength(1);
  });

  test("规则写进命名节，返回 undefined", () => {
    const { pi, registered } = fakePi();
    promptSectionExtension("zu-dispatch", DISPATCH_RULE)(pi);
    const handler = registered.get("before_agent_start")![0];
    const sections: Record<string, string> = {};
    const result = (handler as (e: unknown) => unknown)(event(sections));
    expect(sections["zu-dispatch"]).toBe(DISPATCH_RULE);
    expect(result).toBeUndefined();
  });

  test("字节稳定：连续两次写入完全相同的字符串", () => {
    const { pi, registered } = fakePi();
    promptSectionExtension("zu-dispatch", DISPATCH_RULE)(pi);
    const handler = registered.get("before_agent_start")![0] as (e: unknown) => unknown;
    const first: Record<string, string> = {};
    handler(event(first));
    const second: Record<string, string> = {};
    handler(event(second));
    // 同一性，不是相等：两次运行之间没有任何插值。
    expect(second["zu-dispatch"]).toBe(first["zu-dispatch"]);
  });

  test("只在有 sections 的事件上写，绝不赋 systemPrompt", () => {
    const { pi, registered } = fakePi();
    promptSectionExtension("zu-dispatch", DISPATCH_RULE)(pi);
    const handler = registered.get("before_agent_start")![0] as (e: unknown) => unknown;
    // 事件故意没有 `systemPrompt` 键；如果处理器替换了整份 prompt，就必须
    // 造一个出来。
    const minimal = event({ existing: "keep" });
    handler(minimal);
    expect("systemPrompt" in minimal).toBe(false);
    expect((minimal.systemPromptOptions as { sections: Record<string, string> }).sections).toEqual({
      existing: "keep",
      "zu-dispatch": DISPATCH_RULE,
    });
  });

  test("同名重注册：后写者赢，只记一次日志，不抛", () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const { pi, registered } = fakePi();
    promptSectionExtension("zu-dispatch", "old text", log)(pi);
    promptSectionExtension("zu-dispatch", "new text", log)(pi);
    const handlers = registered.get("before_agent_start")!;
    expect(handlers).toHaveLength(2);
    const sections: Record<string, string> = {};
    (handlers[0] as (e: unknown) => unknown)(event(sections));
    (handlers[1] as (e: unknown) => unknown)(event(sections));
    expect(sections["zu-dispatch"]).toBe("new text");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("zu-dispatch");
  });

  test("相同内容重注册（重载）静默覆盖", () => {
    const lines: string[] = [];
    const { pi, registered } = fakePi();
    promptSectionExtension("zu-dispatch", DISPATCH_RULE, (l) => lines.push(l))(pi);
    promptSectionExtension("zu-dispatch", DISPATCH_RULE, (l) => lines.push(l))(pi);
    const sections: Record<string, string> = {};
    for (const handler of registered.get("before_agent_start")!) {
      (handler as (e: unknown) => unknown)(event(sections));
    }
    expect(sections["zu-dispatch"]).toBe(DISPATCH_RULE);
    expect(lines).toHaveLength(0);
  });

  test("事件没有可用的 sections 映射时无害", () => {
    const { pi, registered } = fakePi();
    promptSectionExtension("zu-dispatch", DISPATCH_RULE)(pi);
    const handler = registered.get("before_agent_start")![0] as (e: unknown) => unknown;
    expect(handler(event())).toBeUndefined();
    expect(handler({})).toBeUndefined();
    expect(handler({ systemPromptOptions: {} })).toBeUndefined();
    expect(handler({ systemPromptOptions: { sections: null } })).toBeUndefined();
    expect(handler({ systemPromptOptions: { sections: "nope" } })).toBeUndefined();
  });

  test("节名是参数：机制是通用的（后续消费者复用）", () => {
    const { pi, registered } = fakePi();
    promptSectionExtension("zu-artifacts", "artifacts rule")(pi);
    const handler = registered.get("before_agent_start")![0] as (e: unknown) => unknown;
    const sections: Record<string, string> = {};
    handler(event(sections));
    expect(sections["zu-artifacts"]).toBe("artifacts rule");
    expect(sections["zu-dispatch"]).toBeUndefined();
  });
});

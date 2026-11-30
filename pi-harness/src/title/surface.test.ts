import { describe, expect, it } from "bun:test";
import { TITLE_ENTRY_TYPE } from "./core";
import { SessionTitleSurface, type SessionTitleOptions } from "./surface";
import type { TitleComplete } from "./sidecar";

function harness(overrides: Partial<SessionTitleOptions> = {}) {
  const appended: { customType: string; data: unknown }[] = [];
  const mirrored: string[] = [];
  const logs: string[] = [];
  const options: SessionTitleOptions = {
    entries: [],
    append: (customType, data) => appended.push({ customType, data }),
    mirrorName: (name) => mirrored.push(name),
    log: (line) => logs.push(line),
    ...overrides,
  };
  return { surface: new SessionTitleSurface(options), appended, mirrored, logs };
}

/** 可控的完成函数：手动结算，模拟在途请求。 */
function deferredComplete() {
  let settle!: (text: string) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<{ content: { type: string; text?: string }[] }>((resolve, reject) => {
    settle = (text) => resolve({ content: [{ type: "text", text }] });
    fail = reject;
  });
  const complete: TitleComplete = () => promise;
  return { complete, settle, fail };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("SessionTitleSurface", () => {
  it("restores authority from entries", () => {
    const { surface } = harness({
      entries: [{ type: "custom", customType: TITLE_ENTRY_TYPE, data: { v: 1, title: "旧标题", source: "custom" } }],
    });
    expect(surface.state).toEqual({ title: "旧标题", source: "custom" });
  });

  it("first prompt writes first_input truncation and mirrors the name", () => {
    const { surface, appended, mirrored } = harness();
    surface.onPrompt(`  ${"长".repeat(100)}  `);
    expect(surface.state).toEqual({ title: `${"长".repeat(57)}...`, source: "first_input" });
    expect(appended).toEqual([
      { customType: TITLE_ENTRY_TYPE, data: { v: 1, title: `${"长".repeat(57)}...`, source: "first_input" } },
    ]);
    expect(mirrored).toEqual([`${"长".repeat(57)}...`]);
  });

  it("blank first prompt writes nothing", () => {
    const { surface, appended } = harness();
    surface.onPrompt("   ");
    expect(surface.state).toBeNull();
    expect(appended).toHaveLength(0);
  });

  it("later prompts never rewrite the title", () => {
    const { surface, appended } = harness();
    surface.onPrompt("first question");
    surface.onPrompt("a completely different topic");
    expect(appended).toHaveLength(1);
    expect(surface.state?.title).toBe("first question");
  });

  it("sidecar writes generated over first_input", async () => {
    const { complete, settle } = deferredComplete();
    const { surface, appended } = harness({ complete });
    surface.onPrompt("修复登录超时");
    settle('{"title":"登录超时修复"}');
    await flush();
    expect(surface.state).toEqual({ title: "登录超时修复", source: "generated" });
    expect(appended.map((entry) => (entry.data as { source: string }).source)).toEqual(["first_input", "generated"]);
  });

  it("rename during flight supersedes the sidecar write-back", async () => {
    const { complete, settle } = deferredComplete();
    const { surface, logs } = harness({ complete });
    surface.onPrompt("original topic");
    expect(surface.rename("用户改名")).toBe(true);
    settle('{"title":"Generated Title"}');
    await flush();
    expect(surface.state).toEqual({ title: "用户改名", source: "custom" });
    expect(logs.some((line) => line.includes("superseded"))).toBe(true);
  });

  it("sidecar failure keeps first_input and never retries", async () => {
    const { complete, fail } = deferredComplete();
    const { surface, appended } = harness({ complete });
    surface.onPrompt("topic");
    fail(new Error("provider down"));
    await flush();
    expect(surface.state).toEqual({ title: "topic", source: "first_input" });
    surface.onPrompt("another topic");
    expect(appended).toHaveLength(1);
  });

  it("custom rename short-circuits generation permanently", async () => {
    const { complete, settle } = deferredComplete();
    const { surface } = harness({
      complete,
      entries: [{ type: "custom", customType: TITLE_ENTRY_TYPE, data: { v: 1, title: "已命名", source: "custom" } }],
    });
    surface.onPrompt("new topic");
    settle('{"title":"Generated"}');
    await flush();
    expect(surface.state).toEqual({ title: "已命名", source: "custom" });
  });

  it("rename rejects blank names and collapses whitespace", () => {
    const { surface } = harness();
    expect(surface.rename("   ")).toBe(false);
    expect(surface.rename("  我的   会话 ")).toBe(true);
    expect(surface.state).toEqual({ title: "我的 会话", source: "custom" });
  });

  it("dispose drops the in-flight write-back", async () => {
    const { complete, settle } = deferredComplete();
    const { surface, appended } = harness({ complete });
    surface.onPrompt("topic");
    surface.dispose();
    settle('{"title":"Late"}');
    await flush();
    expect(appended).toHaveLength(1);
    expect(surface.state?.source).toBe("first_input");
  });

  it("without a complete function there is no sidecar", async () => {
    const { surface, appended } = harness();
    surface.onPrompt("topic");
    await flush();
    expect(appended).toHaveLength(1);
    expect(surface.state?.source).toBe("first_input");
  });
});

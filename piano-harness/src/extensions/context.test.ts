/**
 * 上下文扩展测试：cwd/platform/date/agents_md 四个 section。
 * AGENTS.md 发现用真实临时目录（含 .git 标记）+ NodeExecutionEnv 走完整
 * 请求路径（faux provider，无网络），断言 pi.system 条目里的 section 文本。
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Harness, MemoryStorage, SystemEntry, createRegistry, type Conversation } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, test } from "bun:test";
import { ancestorDirs, createPianoContextExtension, todayLine } from "./context";

const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** 开一个带上下文扩展的最小 harness，跑一轮 faux 请求，返回 pi.system 全文。 */
async function systemTextFor(cwd: string, options?: Parameters<typeof createPianoContextExtension>[0]): Promise<string> {
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage("ok")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(createPianoContextExtension(options));
  const harness = await Harness.open(new MemoryStorage(), {
    models,
    registry,
    env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? cwd }),
  }, context);
  try {
    const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" }, cwd } });
    await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
    return await systemText(root);
  } finally {
    await harness.close(context);
  }
}

async function systemText(conversation: Conversation): Promise<string> {
  const page = await conversation.entries({}, 50, undefined, context);
  const texts: string[] = [];
  for (const entry of page.items) {
    if (!SystemEntry.is(entry)) continue;
    for (const message of entry.model ?? []) {
      // section 正文在 message.sections（key → 渲染文本，含 <key> 包裹）；content 本身为空
      const sections = (message as { sections?: Record<string, string> }).sections;
      if (sections !== undefined) texts.push(...Object.values(sections));
      for (const block of message.content) {
        if (typeof block === "string") texts.push(block);
        else if (block.type === "text" && block.text.length > 0) texts.push(block.text);
      }
    }
  }
  return texts.join("\n---\n");
}

describe("ancestorDirs", () => {
  test("深在前、含自身、止于文件系统根", () => {
    expect(ancestorDirs("/a/b/c")).toEqual(["/a/b/c", "/a/b", "/a", "/"]);
    expect(ancestorDirs("/")).toEqual(["/"]);
    expect(ancestorDirs("/repo")).toEqual(["/repo", "/"]);
  });
});

describe("context 扩展的 section", () => {
  test("cwd/platform/date 三节照常渲染", async () => {
    const workspace = await tempDir("piano-ctx-plain-");
    const text = await systemTextFor(workspace, { now: () => new Date(2026, 11, 24) });
    expect(text).toContain(`<cwd>\n${workspace}\n</cwd>`);
    expect(text).toContain(`<platform>\n${process.platform}`);
    expect(text).toContain("<date>\nToday is 2026-12-24.\n</date>");
  });

  test("嵌套两层 AGENTS.md：根先叶后", async () => {
    const workspace = await tempDir("piano-ctx-nest-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    await mkdir(join(workspace, "sub", "deeper"), { recursive: true });
    await writeFile(join(workspace, "AGENTS.md"), "root rules\n", "utf8");
    await writeFile(join(workspace, "sub", "AGENTS.md"), "sub rules\n", "utf8");
    await writeFile(join(workspace, "sub", "deeper", "AGENTS.md"), "deeper rules\n", "utf8");
    const text = await systemTextFor(join(workspace, "sub", "deeper"));
    const rootIndex = text.indexOf("From " + join(workspace, "AGENTS.md") + ":");
    const subIndex = text.indexOf("From " + join(workspace, "sub", "AGENTS.md") + ":");
    const deeperIndex = text.indexOf("From " + join(workspace, "sub", "deeper", "AGENTS.md") + ":");
    expect(rootIndex).toBeGreaterThan(0);
    expect(subIndex).toBeGreaterThan(rootIndex);
    expect(deeperIndex).toBeGreaterThan(subIndex);
    expect(text).toContain("root rules");
    expect(text).toContain("sub rules");
    expect(text).toContain("deeper rules");
    // .git 在 workspace：不再向上找
    expect(text).not.toContain(`From ${join(tmpdir(), "AGENTS.md")}`);
  });

  test("cwd 在 work-tree 外：走到文件系统根也收集", async () => {
    const outside = await tempDir("piano-ctx-outside-");
    await writeFile(join(outside, "AGENTS.md"), "outside rules\n", "utf8");
    const text = await systemTextFor(outside);
    expect(text).toContain("outside rules");
  });

  test("超限 AGENTS.md 截断并带显式标记", async () => {
    const workspace = await tempDir("piano-ctx-big-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    await writeFile(
      join(workspace, "AGENTS.md"),
      `HEAD ${"x".repeat(40 * 1024)} TAILMARK\n`,
      "utf8",
    );
    const text = await systemTextFor(workspace);
    expect(text).toContain("AGENTS.md truncated: exceeds the 32 KiB limit");
    expect(text).toContain("HEAD ");
    // 正文在 32 KiB 处截断：40KiB 处的尾巴不该出现
    expect(text.includes("TAILMARK")).toBe(false);
    expect(text.length).toBeLessThan(60 * 1024);
  });

  test("没有任何 AGENTS.md：无 agents_md section", async () => {
    const workspace = await tempDir("piano-ctx-empty-");
    const text = await systemTextFor(workspace);
    expect(text).not.toContain("<agents_md>");
    expect(text).toContain("<cwd>"); // 其余 section 仍在
  });
});

describe("todayLine", () => {
  test("本地日期 YYYY-MM-DD，无时间", () => {
    expect(todayLine(new Date(2026, 0, 2))).toBe("2026-01-02");
    expect(todayLine(new Date(2026, 11, 31))).toBe("2026-12-31");
  });
});

/**
 * runtime 级实证（真 SDK，照 runtime-todos.test.ts 的 attach 模式）：
 *
 * - visualize 工具随注册表装载、details 形状就位、可被 disabledExtensions
 *   单独关掉；
 * - `zu-dispatch` 与 `zu-artifacts` 两节提示经真实 before_agent_start 到位；
 * - artifacts 引导经真实 ExtensionRunner 的 tool_call 通道**只引导不拦**：
 *   temp 新文件与 `.pi/artifacts/` 写入都放行，后者惰性建出自忽略树。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { artifactsDir, ARTIFACTS_RULE } from "./extensions/artifacts";
import { DISPATCH_RULE } from "./prompt-section";
import { PiSessionRuntime } from "./runtime";
import { ZU_SETTINGS_FILE, zuStateDir } from "./settings";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

/**
 * 基座放在仓库之下：不在任何 temp 根之内，否则工作区本身会被守卫当成
 * 「临时」。agentDir 与 cwd 都从它派生。
 */
function sandbox(): { agentDir: string; cwd: string } {
  const base = mkdtempSync(join(import.meta.dir, ".tmp-runtime-va-"));
  roots.push(base);
  const agentDir = join(base, "agent");
  const cwd = join(base, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { agentDir, cwd };
}

async function attach(id: string, cwd: string, agentDir: string, emitted: string[]): Promise<PiSessionRuntime> {
  return PiSessionRuntime.attach({
    id,
    cwd,
    agentDir,
    out: (line) => emitted.push(line),
    log: () => {},
    trusted: true,
  });
}

function sessionOf(runtime: PiSessionRuntime): AgentSession {
  return (runtime as unknown as { session: AgentSession }).session;
}

type LooseExecute = (id: string, params: unknown, signal?: undefined, onUpdate?: undefined, ctx?: unknown) => Promise<{
  content?: Array<{ type: string; text: string }>;
  details?: Record<string, unknown>;
  isError?: boolean;
}>;

/** 经真实 before_agent_start 收齐的命名节。 */
async function promptSections(session: AgentSession, cwd: string): Promise<Record<string, string>> {
  const combined = await session.extensionRunner.emitBeforeAgentStart({ messageType: "user", prompt: "probe" }, { cwd });
  return combined.systemPromptOptions.sections;
}

describe("真 SDK：visualize 与 artifacts 守卫", () => {
  test("visualize 随会话装载：details 形状、回退文本与两节提示就位", async () => {
    const { agentDir, cwd } = sandbox();
    writeFileSync(join(cwd, "report.md"), "# hi\n");
    const runtime = await attach("vis-sdk-1", cwd, agentDir, []);
    const session = sessionOf(runtime);

    const execute = session.getToolDefinition("visualize")?.execute as LooseExecute | undefined;
    expect(execute).toBeDefined();
    const result = (await execute!("tv-1", { type: "file", path: "report.md", caption: "draft" }, undefined, undefined, {
      cwd,
    })) as { content: Array<{ text: string }>; details: Record<string, unknown>; isError?: boolean };
    expect(result.content[0]!.text).toBe("Preview: report.md — draft");
    // details 是前端 visualize 卡片的契约：有界引用，不带文件内容。
    expect(result.details).toEqual({ kind: "file", path: "report.md", caption: "draft" });
    expect(result.isError).toBeUndefined();

    const sections = await promptSections(session, cwd);
    expect(sections["zu-dispatch"]).toBe(DISPATCH_RULE);
    expect(sections["zu-artifacts"]).toBe(ARTIFACTS_RULE);
    runtime.dispose();
  });

  test("disabledExtensions 关掉 visualize；常开的提示节与别的扩展不受牵连", async () => {
    const { agentDir, cwd } = sandbox();
    const stateDir = zuStateDir(agentDir);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, ZU_SETTINGS_FILE), JSON.stringify({ disabledExtensions: ["visualize"] }));

    const runtime = await attach("vis-sdk-off", cwd, agentDir, []);
    const session = sessionOf(runtime);
    expect(session.getToolDefinition("visualize")).toBeUndefined();
    expect(session.getToolDefinition("todo_list")).toBeDefined(); // 别的注册表条目照常
    const sections = await promptSections(session, cwd);
    expect(sections["zu-artifacts"]).toBe(ARTIFACTS_RULE); // 守卫与提示节不进注册表
    runtime.dispose();
  });

  test("artifacts 引导经 tool_call 放行 temp 新文件（绝不拦）；.pi/artifacts 写入懒建自忽略树", async () => {
    const { agentDir, cwd } = sandbox();
    const tempRoot = join(roots[0]!, "tmproot");
    mkdirSync(tempRoot, { recursive: true });
    const emitted: string[] = [];
    const runtime = await attach("vis-guard-1", cwd, agentDir, emitted);
    const runner = sessionOf(runtime).extensionRunner;

    // temp 下的新文件：**引导处理器放行**（return undefined，绝不 block）——
    // User 需要写临时文件。
    const target = join(tempRoot, "report.md");
    const tempWrite = runner.emitToolCall({
      type: "tool_call",
      toolCallId: "tc-1",
      toolName: "write",
      input: { path: target, content: "x" },
    } as ToolCallEvent);
    expect(await tempWrite).toBeUndefined();

    // `.pi/artifacts/` 下的写入：放行，并惰性建出 `*\n` 自忽略文件（根部不写）。
    const passing = runner.emitToolCall({
      type: "tool_call",
      toolCallId: "tc-2",
      toolName: "write",
      input: { path: join(artifactsDir(cwd), "report.md"), content: "# report" },
    } as ToolCallEvent);
    expect(await passing).toBeUndefined();
    expect(readFileSync(join(artifactsDir(cwd), ".gitignore"), "utf8")).toBe("*\n");
    // `.pi/` 同时是用户的 SDK 配置目录：根部绝不写 blanket gitignore。
    expect(existsSync(join(cwd, ".pi", ".gitignore"))).toBe(false);
    runtime.dispose();
  });
});

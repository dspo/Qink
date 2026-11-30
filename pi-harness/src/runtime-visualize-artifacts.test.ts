/**
 * runtime 级实证（真 SDK，照 runtime-todos.test.ts 的 attach 模式）：
 *
 * - visualize 工具随注册表装载、details 形状就位、可被 disabledExtensions
 *   单独关掉；
 * - `zu-dispatch` 与 `zu-artifacts` 两节提示经真实 before_agent_start 到位；
 * - artifacts 守卫经真实 ExtensionRunner 的 tool_call 通道拦截 temp 新文件
 *   （审批门先问、允许之后守卫拦），放行的 `.zu/artifacts/` 写入惰性建出
 *   自忽略树。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { artifactsDir, ARTIFACTS_RULE } from "./extensions/artifacts";
import { APPROVAL_ALLOW_ONCE } from "./extensions/permission-gate";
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

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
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

/** 应答最新一条未决的 select 请求（审批卡）。 */
function answerLatestSelect(emitted: string[], runtime: PiSessionRuntime): void {
  const line = emitted
    .filter((candidate) => candidate.includes('"method":"select"'))
    .at(-1);
  if (!line) throw new Error("no select request on the wire");
  const request = JSON.parse(line) as { id: string };
  runtime.handleLetter(JSON.stringify({ type: "extension_ui_response", id: request.id, value: APPROVAL_ALLOW_ONCE }));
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

  test("artifacts 守卫经 tool_call 拦 temp 新文件；放行 .zu/artifacts 并懒建自忽略树", async () => {
    const { agentDir, cwd } = sandbox();
    // 夹具 temp 根也放在仓库基座之下（afterEach 回收），测试期间经 TMPDIR
    // 注入——守卫读的是真实进程 env。
    const tempRoot = join(roots[0]!, "tmproot");
    mkdirSync(tempRoot, { recursive: true });
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = tempRoot;
    try {
      const emitted: string[] = [];
      const runtime = await attach("vis-guard-1", cwd, agentDir, emitted);
      const runner = sessionOf(runtime).extensionRunner;

      // temp 下的新文件：审批门先问，允许之后守卫拦下，原因点名工作区去处。
      const target = join(tempRoot, "report.md");
      const blocked = runner.emitToolCall({
        type: "tool_call",
        toolCallId: "tc-1",
        toolName: "write",
        input: { path: target, content: "x" },
      } as ToolCallEvent);
      await waitFor(() => emitted.some((line) => line.includes('"method":"select"')), "first select");
      answerLatestSelect(emitted, runtime);
      const blockResult = (await blocked) as { block: boolean; reason: string } | undefined;
      expect(blockResult?.block).toBe(true);
      expect(blockResult?.reason).toContain(target);
      expect(blockResult?.reason).toContain(".zu/artifacts");

      // `.zu/artifacts/` 下的写入：允许之后放行（守卫的 return undefined），
      // 并惰性建出两份 `*\n` 的自忽略文件。
      const passing = runner.emitToolCall({
        type: "tool_call",
        toolCallId: "tc-2",
        toolName: "write",
        input: { path: join(artifactsDir(cwd), "report.md"), content: "# report" },
      } as ToolCallEvent);
      await waitFor(() => emitted.filter((line) => line.includes('"method":"select"')).length >= 2, "second select");
      answerLatestSelect(emitted, runtime);
      expect(await passing).toBeUndefined();
      expect(readFileSync(join(cwd, ".zu", ".gitignore"), "utf8")).toBe("*\n");
      expect(readFileSync(join(artifactsDir(cwd), ".gitignore"), "utf8")).toBe("*\n");
      runtime.dispose();
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });
});

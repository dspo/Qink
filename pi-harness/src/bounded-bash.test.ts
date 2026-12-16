/**
 * 有界前台 bash 的工具契约：
 * - 自动转后台模式（主会话）：预算内退出按普通 bash 结果返回（输出/流式/退出码）；
 *   到预算不杀进程，promote 成正式后台任务并返回 bg-N/输出文件/continue 文案；
 *   首 token sleep 不转后台（硬超时）；前台长 sleep 直接拒绝；abort 杀进程树；
 *   timeout 参数按秒生效并封顶。
 * - 硬超时模式（子代理 / headless，无 manager）：默认预算注入 + 到点杀进程 + 超时错误。
 * - 导出常量与 prompt 文案（默认 120s / 上限 600s / sleep 25s）与实现一致。
 *
 * 全部用真实轻量命令（printf / sleep），状态根在临时目录，用例结束硬杀进程。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { BackgroundTaskManager } from "./bgtasks";
import {
  DEFAULT_BASH_TIMEOUT_MS,
  MAX_BASH_TIMEOUT_MS,
  MIN_FOREGROUND_SLEEP_SECONDS,
  boundedBashExtension,
  foregroundSleepSeconds,
  startsWithSleep,
  type BashShellSettings,
  type BoundedBashOptions,
} from "./bounded-bash";

const roots: string[] = [];
const managers: BackgroundTaskManager[] = [];

afterEach(() => {
  while (managers.length > 0) {
    const manager = managers.pop()!;
    try {
      manager.killAllSync();
    } catch {
      // 尽力而为
    }
  }
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function workspace(prefix = "zu-bounded-bash-"): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function makeManager(root: string, sessionId = "s1"): BackgroundTaskManager {
  const manager = new BackgroundTaskManager({ sessionId, stateDir: root, log: () => {} });
  managers.push(manager);
  return manager;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: unknown;
  isError?: boolean;
}

interface CapturedTool {
  name: string;
  description?: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters?: unknown;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (partial: unknown) => void,
    ctx?: ExtensionToolContext,
  ) => Promise<ToolResult>;
}

/** 假 pi：只接 registerTool，拿到覆盖后的 bash 工具定义。 */
function captureTool(options: BoundedBashOptions): CapturedTool {
  let captured: CapturedTool | undefined;
  const pi = {
    registerTool(tool: CapturedTool) {
      captured = tool;
    },
  } as unknown as ExtensionAPI;
  boundedBashExtension(options)(pi);
  if (!captured) throw new Error("boundedBashExtension 没有注册 bash 工具");
  return captured;
}

function ctxOf(cwd: string): ExtensionToolContext {
  return {
    cwd,
    sessionManager: { getSessionId: () => "s1", getSessionFile: () => undefined },
    model: undefined,
    thinkingLevel: undefined,
  } as unknown as ExtensionToolContext;
}

/** 照 pi agent loop 的错误包装：execute 抛错 → isError 结果（保留 message 文本）。 */
async function runTool(
  tool: CapturedTool,
  params: Record<string, unknown>,
  options: { cwd?: string; signal?: AbortSignal; onUpdate?: (partial: unknown) => void } = {},
): Promise<ToolResult> {
  try {
    return await tool.execute("tc-1", params, options.signal, options.onUpdate, ctxOf(options.cwd ?? process.cwd()));
  } catch (error) {
    return {
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      isError: true,
    };
  }
}

function textOf(result: ToolResult): string {
  return result.content.map((block) => block.text ?? "").join("");
}

function taskOf(result: ToolResult): { taskId: string; status: string; outputFile: string; exitCode: number | null } | undefined {
  const details = result.details as { task?: Record<string, unknown> } | undefined;
  const task = details?.task;
  if (!task || typeof task.taskId !== "string" || typeof task.status !== "string") return undefined;
  return task as { taskId: string; status: string; outputFile: string; exitCode: number | null };
}

describe("sleep 判定（与 ZCode / Claude Code 同口径）", () => {
  test("首 token sleep 判定与长 sleep 解析", () => {
    expect(startsWithSleep("sleep 5")).toBe(true);
    expect(startsWithSleep("  sleep 30")).toBe(true);
    expect(startsWithSleep("echo x; sleep 5")).toBe(false);
    expect(startsWithSleep("sleeper 5")).toBe(false);
    expect(foregroundSleepSeconds("sleep 30")).toBe(30);
    expect(foregroundSleepSeconds("sleep 1.5m")).toBe(90);
    expect(foregroundSleepSeconds("sleep 2h")).toBe(7200);
    expect(foregroundSleepSeconds("sleep $N")).toBeUndefined();
    expect(foregroundSleepSeconds("echo sleep 30")).toBeUndefined();
  });
});

describe("工具元数据与默认策略", () => {
  test("常量钉住 120s / 600s / 25s；自动模式文案写明转后台，硬超时模式写明杀掉", () => {
    expect(DEFAULT_BASH_TIMEOUT_MS).toBe(120_000);
    expect(MAX_BASH_TIMEOUT_MS).toBe(600_000);
    expect(MIN_FOREGROUND_SLEEP_SECONDS).toBe(25);
    const root = workspace();
    const manager = makeManager(root);
    const auto = captureTool({ cwd: root, manager });
    expect(auto.name).toBe("bash");
    expect(auto.description).toContain("120s");
    expect(auto.description).toContain("600s");
    expect(auto.description).toContain("moved to the background");
    expect(auto.promptGuidelines?.join(" ")).toContain("moved to the background");
    expect(auto.promptSnippet).toBe("Execute bash commands (ls, grep, find, etc.)");
    const timeout = captureTool({ cwd: root });
    expect(timeout.description).toContain("killed");
    expect(timeout.description).not.toContain("moved to the background");
    expect(timeout.promptGuidelines?.join(" ")).toContain("killed");
  });
});

describe("自动转后台模式（主会话）", () => {
  test("预算内退出：返回正常 bash 结果（输出/退出码），不留任务、不留日志文件", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const shell: BashShellSettings = {};
    const tool = captureTool({ cwd: root, manager, shell, policy: { defaultTimeoutMs: 3000, maxTimeoutMs: 5000 } });
    const result = await runTool(tool, { command: "printf quick-out" }, { cwd: root });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("quick-out");
    expect(taskOf(result)).toBeUndefined();
    expect(manager.list()).toEqual([]);
    const dir = join(root, "tasks", "s1");
    expect(existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".log")) : []).toEqual([]);
  });

  test("非零退出按普通 bash 失败结果返回（isError + status line）", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const tool = captureTool({ cwd: root, manager, policy: { defaultTimeoutMs: 3000, maxTimeoutMs: 5000 } });
    const result = await runTool(tool, { command: "printf bad; exit 3" }, { cwd: root });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("bad");
    expect(textOf(result)).toContain("Command exited with code 3");
    expect(manager.list()).toEqual([]);
  });

  test("到预算仍在跑：不杀进程，返回 bg-N/输出文件，转成正式后台任务；输出从起跑起完整落盘且流式更新曾到达", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const tool = captureTool({
      cwd: root,
      manager,
      policy: { defaultTimeoutMs: 250, maxTimeoutMs: 1000 },
    });
    const partials: string[] = [];
    const result = await runTool(
      tool,
      { command: "printf first; sleep 0.6; printf last" },
      {
        cwd: root,
        onUpdate: (partial) => {
          const content = (partial as { content?: Array<{ text?: string }> })?.content ?? [];
          partials.push(content.map((block) => block.text ?? "").join(""));
        },
      },
    );
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("did not complete within its 0.25s timeout");
    expect(textOf(result)).toContain("moved to the background");
    const task = taskOf(result);
    expect(task).toMatchObject({ taskId: "bg-1", status: "running" });
    expect(textOf(result)).toContain(task!.outputFile);
    expect(textOf(result)).toContain("task_output");
    expect(manager.list().map((t) => t.taskId)).toEqual(["bg-1"]);
    // 流式更新在预算内到达过（≥100ms 节流窗口，预算 250ms）
    expect(partials.join("")).toContain("first");
    const outputFile = task!.outputFile;
    await waitFor(() => manager.task("bg-1")?.status === "exited", "promoted task to exit");
    const settled = manager.task("bg-1")!;
    expect(settled.exitCode).toBe(0);
    const output = readFileSync(outputFile, "utf8");
    expect(output).toContain("first");
    expect(output).toContain("last");
  });

  test("timeout 参数按秒生效并封顶：请求 9999s 按 maxTimeoutMs=300ms 转后台，文案写 0.3s", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const tool = captureTool({
      cwd: root,
      manager,
      policy: { defaultTimeoutMs: 10_000, maxTimeoutMs: 300 },
    });
    const started = Date.now();
    const result = await runTool(tool, { command: "printf hi; sleep 2", timeout: 9999 }, { cwd: root });
    const elapsed = Date.now() - started;
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("0.3s timeout");
    expect(textOf(result)).toContain("moved to the background");
    expect(taskOf(result)).toMatchObject({ taskId: "bg-1", status: "running" });
    expect(elapsed).toBeLessThan(2000);
  });

  test("首 token 是 sleep：到预算硬超时杀掉（不转后台），返回超时错误", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const tool = captureTool({
      cwd: root,
      manager,
      policy: { defaultTimeoutMs: 150, maxTimeoutMs: 500 },
    });
    const result = await runTool(tool, { command: "sleep 5" }, { cwd: root });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Command timed out after 0.15 seconds");
    expect(taskOf(result)).toBeUndefined();
    expect(manager.list()).toEqual([]);
  });

  test("前台长 sleep（≥25s）启动前直接拒绝：不落进程、不建任务", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const tool = captureTool({ cwd: root, manager });
    const started = Date.now();
    const result = await runTool(tool, { command: "sleep 30" }, { cwd: root });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Foreground sleep of 30s or more is blocked");
    expect(manager.list()).toEqual([]);
    expect(existsSync(join(root, "tasks", "s1")) ? readdirSync(join(root, "tasks", "s1")) : []).toEqual([]);
  });

  test("abort：前台等待期间杀进程树，返回 Command aborted，任务不留痕", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const tool = captureTool({
      cwd: root,
      manager,
      policy: { defaultTimeoutMs: 5000, maxTimeoutMs: 10_000 },
    });
    const controller = new AbortController();
    const pending = runTool(tool, { command: "sleep 5" }, { cwd: root, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Command aborted");
    expect(manager.list()).toEqual([]);
  });

  test("非法 timeout 值：返回 isError 文本，不起进程", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const tool = captureTool({ cwd: root, manager });
    const result = await runTool(tool, { command: "printf x", timeout: -1 }, { cwd: root });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Invalid timeout");
    expect(manager.list()).toEqual([]);
  });
});

describe("硬超时模式（子代理 / zu dispatch，无 manager）", () => {
  test("预算内正常返回；到点杀进程并返回 timeout 错误；非零退出照常 isError", async () => {
    const root = workspace();
    const tool = captureTool({
      cwd: root,
      policy: { defaultTimeoutMs: 150, maxTimeoutMs: 500 },
    });
    const quick = await runTool(tool, { command: "printf ok" }, { cwd: root });
    expect(quick.isError).toBeUndefined();
    expect(textOf(quick)).toContain("ok");

    const long = await runTool(tool, { command: "sleep 5" }, { cwd: root });
    expect(long.isError).toBe(true);
    expect(textOf(long)).toContain("Command timed out after 0.15 seconds");

    const failed = await runTool(tool, { command: "exit 3" }, { cwd: root });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain("Command exited with code 3");
  });

  test("显式 timeout 参数生效（请求 0.05s，sleep 5 在 0.05s 被杀）", async () => {
    const root = workspace();
    const tool = captureTool({
      cwd: root,
      policy: { defaultTimeoutMs: 5000, maxTimeoutMs: 10_000 },
    });
    const result = await runTool(tool, { command: "sleep 5", timeout: 0.05 }, { cwd: root });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Command timed out after 0.05 seconds");
  });
});
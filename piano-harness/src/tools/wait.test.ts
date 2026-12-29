/**
 * wait 工具：无作业立即返回、后台作业收场回报（终态 + 捕获输出）、第一个收场即回
 * （其余作业仍在跑）、超时 Still running、未知 token 报错点名、收场作业的「上次以来」
 * 列报、建任务失败时退回 onJobSettled。bash 工具同场共用作作业来源。原生库不可用时
 * 整组跳过。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { loadNatives, type Natives } from "../natives";
import { registerShellJobTasks } from "./shell-job-task";
import { PianoToolState } from "./state";
import { TEST_CONTEXT, fakeToolApi, type FakeToolApi } from "./testing";
import { createBashTool } from "./bash";
import { createWaitTool } from "./wait";

const natives: Natives | undefined = await loadNatives();
const it = natives === undefined ? test.skip : test;
if (natives === undefined) console.warn("pi-natives 不可用（wait 测试需要原生库）——整组跳过");

const dirs: string[] = [];
const states: PianoToolState[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  const closing = states.splice(0).map((state) => state.close().catch(() => undefined));
  for (const close of closing) void close;
});

/** env + toolState（注册进 shell-job-task）+ bash/wait 工具 + 带任务桩的 fake api。 */
function setup(): { dir: string; env: ExecutionEnv; toolState: PianoToolState; bash: ReturnType<typeof createBashTool>; wait: ReturnType<typeof createWaitTool>; fake: FakeToolApi } {
  const dir = mkdtempSync(join(tmpdir(), "piano-wait-"));
  dirs.push(dir);
  const env = new NodeExecutionEnv({ cwd: dir });
  const toolState = new PianoToolState(natives!);
  states.push(toolState);
  registerShellJobTasks(toolState);
  const bash = createBashTool({ toolState, natives: natives! });
  const wait = createWaitTool({ toolState });
  const fake = fakeToolApi({ env });
  stubTaskApi(fake, toolState, dir);
  return { dir, env, toolState, bash, wait, fake };
}

type WaitResult = {
  readonly output?: ReadonlyArray<{ type: string; text: string }>;
  readonly isError?: boolean;
  details?: { waited: number[]; settled: number[]; stillRunning: number[] };
};

const waitText = (result: WaitResult): string => result.output?.map((item) => item.text).join("\n") ?? "";

describe("wait 工具", () => {
  it("无作业：立即返回 No background jobs running.", async () => {
    const { wait, fake } = setup();
    const result = (await wait.execute({}, fake.api, TEST_CONTEXT)) as WaitResult;
    expect(result.isError).toBeUndefined();
    expect(waitText(result)).toBe("No background jobs running.");
    expect(result.details).toEqual({ waited: [], settled: [], stillRunning: [] });
  });

  it("后台作业收场：回报终态 + 捕获输出（任务停靠路径）", async () => {
    const { bash, wait, fake } = setup();
    await bash.execute({ command: "(sleep 0.2; echo bg-done) & echo started" }, fake.api, TEST_CONTEXT);
    const started = performance.now();
    const result = (await wait.execute({ timeout: 5 }, fake.api, TEST_CONTEXT)) as WaitResult;
    expect(performance.now() - started).toBeLessThan(4000);
    const text = waitText(result);
    expect(text).toMatch(/^#1 \( sleep 0\.2; echo bg-done \): exited with status 0\nOutput:\nbg-done$/);
    expect(result.details).toEqual({ waited: [1], settled: [1], stillRunning: [] });
  });

  it("第一个收场即回：其余作业仍在跑（stillRunning）", async () => {
    const { bash, wait, fake } = setup();
    await bash.execute({ command: "(sleep 0.2; echo quick) & (sleep 2; echo slow) & echo go" }, fake.api, TEST_CONTEXT);
    const result = (await wait.execute({ timeout: 5 }, fake.api, TEST_CONTEXT)) as WaitResult;
    expect(result.details?.settled).toHaveLength(1);
    expect(result.details?.stillRunning).toHaveLength(1);
    expect(waitText(result)).toContain("exited with status 0");
    expect(waitText(result)).toContain("quick");
  });

  it("超时：Still running 报告（isError: false）", async () => {
    const { bash, wait, fake } = setup();
    await bash.execute({ command: "(sleep 5) & echo started" }, fake.api, TEST_CONTEXT);
    const started = performance.now();
    const result = (await wait.execute({ timeout: 0.3 }, fake.api, TEST_CONTEXT)) as WaitResult;
    expect(performance.now() - started).toBeLessThan(2000);
    expect(result.isError).toBeUndefined();
    expect(waitText(result)).toBe("Still running: #1");
    expect(result.details).toEqual({ waited: [1], settled: [], stillRunning: [1] });
  });

  it("未知 token → 报错点名", async () => {
    const { wait, fake } = setup();
    await expect(wait.execute({ jobs: [42] }, fake.api, TEST_CONTEXT)).rejects.toThrow(/No background job #42/);
  });

  it("已收场作业：立即返回并列上次以来的状态（只列一次）", async () => {
    const { bash, wait, fake } = setup();
    await bash.execute({ command: "(sleep 0.2; echo done-out) & echo started" }, fake.api, TEST_CONTEXT);
    await new Promise((resolve) => setTimeout(resolve, 500)); // 等它自己收场
    const first = (await wait.execute({}, fake.api, TEST_CONTEXT)) as WaitResult;
    expect(waitText(first)).toContain("No background jobs running.");
    expect(waitText(first)).toContain("#1 ( sleep 0.2; echo done-out ): exited with status 0");
    const second = (await wait.execute({}, fake.api, TEST_CONTEXT)) as WaitResult;
    expect(waitText(second)).toBe("No background jobs running.");
  });

  it("建任务失败：退回 onJobSettled 订阅，照样回报终态与输出", async () => {
    const { bash, wait, fake } = setup();
    (fake.api as unknown as { createTask: () => Promise<number> }).createTask = async () => {
      throw new Error("no tasks today");
    };
    await bash.execute({ command: "(sleep 0.2; echo fallback-out) & echo started" }, fake.api, TEST_CONTEXT);
    const result = (await wait.execute({ timeout: 5 }, fake.api, TEST_CONTEXT)) as WaitResult;
    expect(waitText(result)).toMatch(/#1 \( sleep 0\.2; echo fallback-out \): exited with status 0\nOutput:\nfallback-out/);
    expect(fake.diagnostics.map((diagnostic) => diagnostic.code)).toContain("job_task");
  });

  it("指定 token 等待：只等点名的那几个", async () => {
    const { bash, wait, fake } = setup();
    await bash.execute({ command: "(sleep 0.2; echo a) & (sleep 2; echo b) & echo go" }, fake.api, TEST_CONTEXT);
    const result = (await wait.execute({ jobs: [1], timeout: 5 }, fake.api, TEST_CONTEXT)) as WaitResult;
    expect(result.details).toEqual({ waited: [1], settled: [1], stillRunning: [] });
    expect(waitText(result)).toContain("a");
  });
});

/** 给 fake api 补 createTask/waitForTask 桩：key 幂等发号，waitForTask 轮询作业表。 */
function stubTaskApi(fake: FakeToolApi, toolState: PianoToolState, dir: string): void {
  const tools = toolState.for(fake.api.conversationId, dir); // 与 bash/wait 用的同一会话状态
  const ids = new Map<string, number>();
  let next = 1;
  const stub = fake.api as unknown as {
    createTask: (task: unknown, input: { token: number }, options: { key: string }, context: unknown) => Promise<number>;
    waitForTask: (id: number, context: unknown) => Promise<unknown>;
  };
  stub.createTask = async (_task, _input, options) => {
    const existing = ids.get(options.key);
    if (existing !== undefined) return existing;
    const id = next++;
    ids.set(options.key, id);
    return id;
  };
  stub.waitForTask = async (id) => {
    for (let tick = 0; tick < 2000; tick++) {
      for (const job of tools.jobs.values()) {
        if (job.taskId === id && job.exit !== undefined) {
          return { state: { status: "terminal", outcome: { status: "completed", result: { token: job.token, command: job.command, exit: job.exit, output: "" } } } };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("waitForTask stub timed out");
  };
}

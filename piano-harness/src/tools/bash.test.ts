/**
 * bash 工具：持久会话（export/cd 跨调用）、显式 cwd、超时（抛错）、后台作业通知与
 * 登记、大输出落盘（fullOutputPath + 文件）、非零 exit 的错误结果、程序调用方的
 * 落盘读取、非本地 env 的回落路径。原生库不可用时整组跳过。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { loadNatives, type Natives } from "../natives";
import { createBashTool } from "./bash";
import { PianoToolState } from "./state";
import { TEST_CONTEXT, fakeToolApi, type FakeToolApi } from "./testing";

const natives: Natives | undefined = await loadNatives();
const it = natives === undefined ? test.skip : test;
if (natives === undefined) console.warn("pi-natives 不可用（bash 测试需要原生库）——整组跳过");

const dirs: string[] = [];
const states: PianoToolState[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  const closing = states.splice(0).map((state) => state.close().catch(() => undefined));
  for (const close of closing) void close;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "piano-bash-"));
  dirs.push(dir);
  return dir;
}

/** 同一 env 上的新 fake（留尾从零计；conversationId 不变 ⇒ 同一会话状态）。 */
function fakeApiFor(env: ExecutionEnv): FakeToolApi {
  return fakeToolApi({ env });
}

/** 新 env + 新 toolState + 工具 + fake api（默认 caller: model）。 */
function setup(caller: "model" | "tools" = "model"): { dir: string; env: ExecutionEnv; toolState: PianoToolState; bash: ReturnType<typeof createBashTool>; fake: FakeToolApi } {
  const dir = tempDir();
  const env = new NodeExecutionEnv({ cwd: dir });
  const toolState = new PianoToolState(natives!);
  states.push(toolState);
  const bash = createBashTool({ toolState, natives: natives! });
  const fake = fakeToolApi({ env, caller });
  return { dir, env, toolState, bash, fake };
}

type BashResult = {
  readonly output?: ReadonlyArray<{ type: string; text: string }>;
  readonly structuredOutput: { output: string; truncated: boolean; fullOutputPath?: string; exitCode: number };
  readonly isError?: boolean;
  readonly diagnostics?: ReadonlyArray<{ severity: string; code?: string; message: string }>;
};

describe("bash 工具", () => {
  it("echo + exit 0：输出流式入 api.output，结构化输出带留尾文本与 exitCode", async () => {
    const { bash, fake } = setup();
    const result = (await bash.execute({ command: "echo hello" }, fake.api, TEST_CONTEXT)) as BashResult;
    expect(result.isError).toBeUndefined();
    expect(fake.outputText()).toBe("hello\n");
    expect(result.structuredOutput).toEqual({ output: "hello\n", truncated: false, exitCode: 0 });
    expect(result.output).toBeUndefined(); // 无作业时省略 output，Harness 用留尾文本
    expect(result.diagnostics).toBeUndefined();
  });

  it("非零 exit → isError + exit_code 诊断，结构化输出带退出码", async () => {
    const { bash, fake } = setup();
    const result = (await bash.execute({ command: "exit 3" }, fake.api, TEST_CONTEXT)) as BashResult;
    expect(result.isError).toBe(true);
    expect(result.structuredOutput.exitCode).toBe(3);
    expect(result.diagnostics).toEqual([{ severity: "error", code: "exit_code", message: "Command exited with code 3" }]);
  });

  it("会话持久：export 与 cd 跨调用保持，details.movedCwd/cwd 报告", async () => {
    const { dir, bash, fake } = setup();
    const first = (await bash.execute({ command: "export PIANO_TEST=hello; mkdir -p sub; cd sub" }, fake.api, TEST_CONTEXT)) as BashResult & { details?: { movedCwd?: boolean; cwd?: string } };
    expect(first.isError).toBeUndefined();
    expect(first.details?.movedCwd).toBe(true);
    expect(first.details?.cwd).toBe(join(dir, "sub"));
    const second = (await bash.execute({ command: "echo $PIANO_TEST; pwd" }, fake.api, TEST_CONTEXT)) as BashResult;
    expect(second.structuredOutput.output).toBe(`hello\n${join(dir, "sub")}\n`);
  });

  it("显式 cwd：本次调用从该目录起（目录须已存在）", async () => {
    const { dir, bash, fake } = setup();
    const sub = join(dir, "elsewhere");
    mkdirSync(sub);
    const result = (await bash.execute({ command: "pwd", cwd: sub }, fake.api, TEST_CONTEXT)) as BashResult & { details?: { movedCwd?: boolean; cwd?: string } };
    expect(result.structuredOutput.output).toBe(`${sub}\n`);
    // details.cwd 只在命令移动了会话 cwd（有 cd）时报告；起于显式 cwd 不算移动。
    expect(result.details?.movedCwd).toBeUndefined();
  });

  it("超时 → 抛错（错误结果仍带已产出的输出）", async () => {
    const { bash, fake } = setup();
    await expect(bash.execute({ command: "echo early; sleep 5", timeout: 0.3 }, fake.api, TEST_CONTEXT)).rejects.toThrow(/timed out after 0\.3 seconds/);
  });

  it("timeout: 0 = 无 deadline；负数/非有限数拒绝", async () => {
    const { bash, fake } = setup();
    const ok = (await bash.execute({ command: "echo quick", timeout: 0 }, fake.api, TEST_CONTEXT)) as BashResult;
    expect(ok.structuredOutput.exitCode).toBe(0);
    await expect(bash.execute({ command: "echo x", timeout: -1 }, fake.api, TEST_CONTEXT)).rejects.toThrow(/Invalid timeout/);
    await expect(bash.execute({ command: "echo x", timeout: Number.POSITIVE_INFINITY }, fake.api, TEST_CONTEXT)).rejects.toThrow(/Invalid timeout/);
  });

  it("后台作业：结果带 Background job #N 通知，作业入会话表并建任务", async () => {
    const { dir, toolState, bash, fake } = setup();
    stubTaskApi(fake, toolState, dir);
    const result = (await bash.execute({ command: "(sleep 1; echo bg) & echo started" }, fake.api, TEST_CONTEXT)) as BashResult & { output?: ReadonlyArray<{ type: string; text: string }> };
    expect(result.structuredOutput.exitCode).toBe(0);
    expect(fake.outputText()).toBe("started\n");
    expect(result.output).toHaveLength(2);
    expect(result.output?.[1]?.text).toMatch(/^Background job #1 started: \( sleep 1; echo bg \)\. Use wait to get its outcome; its output is captured\.$/);
    const jobs = [...toolState.for(fake.api.conversationId, dir).jobs.values()];
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.token).toBe(1);
    expect(jobs[0]!.command).toBe("( sleep 1; echo bg )");
    expect(jobs[0]!.exit).toBeUndefined();
    expect(jobs[0]!.taskId).toBeDefined();
    const details = (result as unknown as { details?: { jobs?: Array<{ token: number; command: string }> } }).details;
    expect(details?.jobs).toEqual([{ token: 1, command: "( sleep 1; echo bg )" }]);
  });

  it("大输出落盘：越过行数上限 → fullOutputPath + 诊断，文件含完整输出", async () => {
    const { bash, fake } = setup();
    const result = (await bash.execute({ command: "for i in $(seq 1 5000); do echo line-$i; done" }, fake.api, TEST_CONTEXT)) as BashResult;
    expect(result.structuredOutput.truncated).toBe(false); // fake 的留尾不截断；截断由 Harness 记
    const spill = result.structuredOutput.fullOutputPath;
    expect(spill).toBeDefined();
    expect(readFileSync(spill!, "utf8")).toContain("line-1\n");
    expect(readFileSync(spill!, "utf8")).toContain("line-5000");
    expect(fake.diagnostics.map((diagnostic) => diagnostic.code)).toContain("full_output");
  });

  it("程序调用方（caller: tools）留尾截断时读落盘文件（≤1 MiB 全文）", async () => {
    const { bash, fake } = setup("tools");
    fake.api.retainedOutput = () => ({ text: "line-5000\n", truncated: true });
    // 真实 Harness 给程序调用方配留尾窗口（bash 的 outputLimits）；fake 缺省 undefined。
    const windowed = fake.api as unknown as { outputWindow: unknown };
    windowed.outputWindow = { maxBytes: 50 * 1024, maxLines: 2000, minIntervalMs: 0, bytesPerSecond: Number.POSITIVE_INFINITY };
    const result = (await bash.execute({ command: "for i in $(seq 1 5000); do echo line-$i; done" }, fake.api, TEST_CONTEXT)) as BashResult;
    expect(result.structuredOutput.truncated).toBe(false);
    expect(result.structuredOutput.output).toContain("line-1\n");
    expect(result.structuredOutput.output).toContain("line-5000");
  });

  it("非本地 env：回落 env.exec，同一结果契约", async () => {
    const { dir, env } = setup();
    const remote = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === "id") return "node:remote";
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ExecutionEnv;
    const toolState = new PianoToolState(natives!);
    states.push(toolState);
    const bash = createBashTool({ toolState, natives: natives! });
    const fake = fakeToolApi({ env: remote });
    const ok = (await bash.execute({ command: "echo fallback-out" }, fake.api, TEST_CONTEXT)) as BashResult;
    expect(ok.structuredOutput.exitCode).toBe(0);
    expect(fake.outputText()).toContain("fallback-out");
    const failed = (await bash.execute({ command: "exit 2" }, fake.api, TEST_CONTEXT)) as BashResult;
    expect(failed.isError).toBe(true);
    expect(failed.structuredOutput.exitCode).toBe(2);
    expect(existsSync(dir)).toBe(true);
  });

  it("cwd 缺省只在首调用传：之后 shell 会话自己记住 cwd", async () => {
    const { dir, env, bash } = setup();
    await bash.execute({ command: "mkdir -p sub; cd sub; pwd" }, fakeApiFor(env).api, TEST_CONTEXT);
    // 第二次调用换一个新 fake（留尾从零计）：输出仍是 sub ⇒ 会话 cwd 没有被重置回 env.cwd。
    const second = (await bash.execute({ command: "pwd" }, fakeApiFor(env).api, TEST_CONTEXT)) as BashResult;
    expect(second.structuredOutput.output).toBe(`${join(dir, "sub")}\n`);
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

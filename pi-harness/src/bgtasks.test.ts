/**
 * 后台 bash 的管理器与三工具：立即返回、递增 taskId、输出逐步落盘（stdout
 * 与 stderr 都进）、起跑即退带回退出码、信号退出 → killed、模型侧游标与
 * wait 的三种返回条件、单次字节上限、task_stop 的进程树语义与幂等、输出
 * 上限的排空与丢弃、并发上限、索引落盘与重载（running → killed、任务号接
 * 续）、保留条数的清理、started/exited 事件与完成通知（triggerTurn:false）、
 * 输出文件先于进程建立、exit 之后的排空宽限、Windows 分支（注入假的
 * platform/spawn/kill 钉住 taskkill /F /T 与按平台闸的 spawn 选项）。
 *
 * 全部用轻量真实命令（printf / sleep / sh -c），不起网络；每个用例结束时
 * 把管理器持有的进程硬杀干净，不留孤儿拖住 bun test。不碰真实的 ~/.pi、
 * ~/.steer（状态根在临时目录）。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { spawn as realSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHELL_COMMAND_ENV_VAR, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  BackgroundTaskManager,
  DEFAULT_DRAIN_GRACE_MS,
  DEFAULT_KILL_GRACE_MS,
  MAX_WAIT_SECONDS,
  backgroundTasksExtension,
  completionTextOf,
  type BackgroundTaskNoteSink,
  type ProcessOps,
} from "./bgtasks";

const roots: string[] = [];
const managers: BackgroundTaskManager[] = [];

afterEach(() => {
  // 硬杀每个用例起过的进程：管道不挂着，bun test 能退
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

function workspace(prefix = "zu-bgtasks-"): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function makeManager(
  root: string,
  sessionId = "s1",
  overrides: Partial<ConstructorParameters<typeof BackgroundTaskManager>[0]> = {},
): BackgroundTaskManager {
  const manager = new BackgroundTaskManager({
    sessionId,
    stateDir: root,
    log: () => {},
    ...overrides,
  });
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

/** 等一个任务到终态。 */
async function waitTerminal(manager: BackgroundTaskManager, taskId: string, label = taskId): Promise<void> {
  await waitFor(() => manager.task(taskId)?.status !== "running", `${label} to terminate`);
}

/** 假 ExtensionAPI：收集 registerTool 的工具与 appendEntry/sendMessage 的调用。 */
function fakeExtensionPi(
  entries: Array<{ customType: string; data: unknown }>,
  messages: Array<{ message: unknown; options: unknown }>,
) {
  const tools = new Map<
    string,
    {
      description?: string;
      promptSnippet?: string;
      promptGuidelines?: string[];
      execute: (
        toolCallId: string,
        params: Record<string, unknown>,
      ) => Promise<{ content: Array<{ text: string }>; details?: unknown; isError?: boolean }>;
    }
  >();
  const pi = {
    on: () => () => {},
    registerTool: (tool: { name: string }) => {
      tools.set(tool.name, tool as never);
    },
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ customType, data });
    },
    sendMessage: (message: unknown, options: unknown) => {
      messages.push({ message, options });
      return true;
    },
  };
  return { pi: pi as unknown as ExtensionAPI, tools };
}

/** 装好三工具；条目与消息经假 pi 记录（工厂把 sink 绑到 pi 的写入口上）。 */
function bindTools(manager: BackgroundTaskManager, cwd: string) {
  const entries: Array<{ customType: string; data: unknown }> = [];
  const messages: Array<{ message: unknown; options: unknown }> = [];
  const sink: BackgroundTaskNoteSink = { appendEntry: null, sendMessage: null };
  const { pi, tools } = fakeExtensionPi(entries, messages);
  backgroundTasksExtension(manager, sink, cwd)(pi);
  return { tools, entries, messages, sink };
}

/** 进程还活着吗（信号 0 只探测）。 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 假的子进程：够管理器挂监听（stdout/stderr 的 data、exit/close/error）用。 */
class FakeChild extends EventEmitter {
  pid = 4242;
  stdin = null;
  stdout: EventEmitter & { read: () => null } = Object.assign(new EventEmitter(), { read: () => null });
  stderr: EventEmitter & { read: () => null } = Object.assign(new EventEmitter(), { read: () => null });
  kill(): boolean {
    return false;
  }
}

/**
 * 假的进程操作：记下 spawn 与 kill 的调用，不起任何真进程。没有 Windows
 * 机器，win32 分支靠它钉住——断言走 taskkill /F /T、不向负 pid 发信号、
 * spawn 选项按平台闸。
 */
function fakeProcessOps(platform: NodeJS.Platform) {
  const spawns: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = [];
  const kills: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
  const ops: ProcessOps = {
    platform,
    spawn: (command, args, options) => {
      spawns.push({ command, args, options });
      return new FakeChild() as unknown as ChildProcess;
    },
    kill: (pid, signal) => {
      kills.push({ pid, signal });
    },
  };
  return {
    ops,
    spawns,
    kills,
    taskkills: () => spawns.filter((call) => call.command.endsWith("taskkill.exe")),
  };
}

describe("工具契约：后台任务的等待语义与实现一致", () => {
  test("完成通知不唤醒空闲会话；有界等待的指引住在 task_output 指南里", () => {
    const root = workspace();
    const manager = makeManager(root);
    const { tools } = bindTools(manager, root);
    // 事实：完成通知是 triggerTurn:false——不能对模型承诺「结束回合等通知到达」。
    const description = tools.get("background_bash")!.description ?? "";
    expect(description).toContain("does not wake an idle session");
    expect(description).toContain("task_output");
    const guidelines = tools.get("task_output")!.promptGuidelines ?? [];
    for (const line of guidelines) expect(line).toContain("task_output");
    const joined = guidelines.join(" ");
    expect(joined).toContain("do not wake an idle session");
    expect(joined).toContain("bounded wait");
    // 60 秒写死在文案里会与 MAX_WAIT_SECONDS 漂移：文案数字与常量绑定。
    expect(joined).toContain(`up to ${MAX_WAIT_SECONDS} seconds`);
    expect(tools.get("task_output")!.description ?? "").toContain(`max ${MAX_WAIT_SECONDS}`);
  });
});

describe("BackgroundTaskManager.start", () => {
  test("立即返回、taskId 每会话递增、输出文件落盘且 stdout/stderr 都进", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const one = manager.start("printf out-a; printf err-b 1>&2; sleep 5");
    const two = manager.start("printf x");
    expect(one.taskId).toBe("bg-1");
    expect(two.taskId).toBe("bg-2");
    expect(one.status).toBe("running");
    expect(existsSync(one.outputFile)).toBe(true);
    expect(one.outputFile).toContain(join("tasks", "s1", "bg-1.log"));
    await waitFor(() => readFileSync(one.outputFile, "utf8").includes("out-a"), "stdout chunk");
    await waitFor(() => readFileSync(one.outputFile, "utf8").includes("err-b"), "stderr chunk");
    // 两个流都在写：bytes 覆盖 stdout + stderr
    expect(manager.task("bg-1")!.bytes).toBeGreaterThan("out-a".length + "err-b".length - 1);
  });

  test("会话隔离：不同会话各自从 bg-1 编号、目录分开", () => {
    const root = workspace();
    const a = makeManager(root, "s-a");
    const b = makeManager(root, "s-b");
    expect(a.start("true").taskId).toBe("bg-1");
    expect(b.start("true").taskId).toBe("bg-1");
    expect(a.list()[0]!.outputFile).toContain(join("tasks", "s-a"));
  });

  test("起跑即退的命令在观察窗口内带退出码与已有输出（工具应答）", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const { tools } = bindTools(manager, root);
    const result = await tools.get("background_bash")!.execute("tc-1", { command: "printf early-out; exit 3" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain("exited (code 3)");
    expect(result.content[0]!.text).toContain("early-out");
    const details = result.details as { task: { status: string; exitCode: number } };
    expect(details.task.status).toBe("exited");
    expect(details.task.exitCode).toBe(3);
  });

  test("命令被 shell 报告找不到（exit 127）也是 exited 而不是工具错误", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const { tools } = bindTools(manager, root);
    const result = await tools.get("background_bash")!.execute("tc-1", { command: "definitely-not-a-command-xyz" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain("code 127");
  });

  test("running 时工具应答带 id、命令、输出文件与继续提示", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const { tools } = bindTools(manager, root);
    const result = await tools.get("background_bash")!.execute("tc-1", { command: "sleep 5" });
    expect(result.content[0]!.text).toContain("running");
    expect(result.content[0]!.text).toContain("bg-1");
    expect(result.content[0]!.text).toContain("sleep 5");
    expect(result.content[0]!.text).toContain("task_output");
    expect((result.details as { task: { status: string } }).task.status).toBe("running");
  });

  test("信号退出的命令：status killed、exitCode null", async () => {
    const root = workspace();
    const manager = makeManager(root);
    manager.start("kill -TERM $$");
    await waitTerminal(manager, "bg-1");
    const task = manager.task("bg-1")!;
    expect(task.status).toBe("killed");
    expect(task.exitCode).toBeNull();
    expect(task.endedAt).toBeDefined();
  });
});

describe("task_output 的游标与 wait", () => {
  test("两次读不重复、不丢；终态后的读带退出码", async () => {
    const root = workspace();
    const manager = makeManager(root);
    manager.start("printf first-part; sleep 1; printf second-part");
    const outputFile = manager.task("bg-1")!.outputFile;
    await waitFor(() => readFileSync(outputFile, "utf8").includes("first-part"), "first chunk");
    const one = await manager.readModelOutput("bg-1");
    expect(one?.text).toBe("first-part");
    expect(one?.task.status).toBe("running");
    const two = await manager.readModelOutput("bg-1", { waitSeconds: 5 });
    expect(two?.text).toBe("second-part");
    // 新输出与 exit 只差几毫秒：带一点 wait 等到终态（第三次读不重复给字）
    const three = await manager.readModelOutput("bg-1", { waitSeconds: 3 });
    expect(three?.text).toBe("");
    expect(three?.terminal).toBe(true);
    expect(three?.task.exitCode).toBe(0);
  });

  test("wait 的三种返回条件：新输出 / 任务结束 / 到点", async () => {
    const root = workspace();
    const manager = makeManager(root);
    // 新输出先到：远早于 wait 到点
    manager.start("sleep 0.4; printf late-output; sleep 5");
    const before = Date.now();
    const wokeOnOutput = await manager.readModelOutput("bg-1", { waitSeconds: 10 });
    expect(wokeOnOutput?.text).toContain("late-output");
    expect(Date.now() - before).toBeLessThan(5000);
    // 任务结束先到：没有新输出也在 exit 时返回
    manager.start("sleep 0.3");
    const exitWaitStart = Date.now();
    const wokeOnExit = await manager.readModelOutput("bg-2", { waitSeconds: 10 });
    expect(wokeOnExit?.terminal).toBe(true);
    expect(wokeOnExit?.text).toBe("");
    expect(Date.now() - exitWaitStart).toBeLessThan(5000);
    // 到点返回：任务还在跑、没有新输出
    const timeoutStart = Date.now();
    const timedOut = await manager.readModelOutput("bg-1", { waitSeconds: 0.3 });
    expect(timedOut?.terminal).toBe(false);
    expect(timedOut?.text).toBe("");
    expect(Date.now() - timeoutStart).toBeGreaterThanOrEqual(250);
    expect(Date.now() - timeoutStart).toBeLessThan(3000);
  });

  test("单次字节上限：超出的留给下一次读", async () => {
    const root = workspace();
    const manager = makeManager(root);
    manager.start("head -c 1000 /dev/zero | tr '\\0' x");
    await waitTerminal(manager, "bg-1");
    const one = await manager.readModelOutput("bg-1", { maxBytes: 300 });
    expect(one?.text.length).toBe(300);
    expect(one?.chunkTruncated).toBe(true);
    const two = await manager.readModelOutput("bg-1", { maxBytes: 300 });
    expect(two?.text.length).toBe(300);
    const three = await manager.readModelOutput("bg-1", { maxBytes: 65536 });
    expect(three?.text.length).toBe(400);
    expect(three?.chunkTruncated).toBe(false);
  });

  test("未知 taskId：管理器给 null，工具给 isError 文本", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const { tools } = bindTools(manager, root);
    expect(await manager.readModelOutput("bg-99")).toBeNull();
    const result = await tools.get("task_output")!.execute("tc-1", { taskId: "bg-99" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("unknown task: bg-99");
  });
});

describe("task_stop", () => {
  test("SIGTERM 能停的进程：status killed、exitCode null", async () => {
    const root = workspace();
    const manager = makeManager(root);
    manager.start("sleep 30");
    const stopped = manager.stop("bg-1");
    expect(stopped?.status).toBe("running");
    await waitTerminal(manager, "bg-1");
    expect(manager.task("bg-1")!.status).toBe("killed");
    expect(manager.task("bg-1")!.exitCode).toBeNull();
  });

  test("忽略 SIGTERM 的进程在宽限后被 SIGKILL 兜底", async () => {
    const root = workspace();
    const manager = makeManager(root, "s1", { killGraceMs: 150 });
    // getShellConfig 的 shell 本身（bash）就是组首领：自己吞掉 TERM、没有
    // 可被 TERM 顺带杀掉的子进程——只有 KILL 能收掉
    manager.start('trap "" TERM; while :; do :; done');
    // 等 bash 跑稳（trap 已装上）再停：启动窗口内的 TERM 走默认处置，会把它
    // 直接杀掉，测不到宽限升级
    await new Promise((resolve) => setTimeout(resolve, 300));
    manager.stop("bg-1");
    const startedAt = Date.now();
    await waitTerminal(manager, "bg-1");
    // TERM 杀不死它：终态晚于宽限（150ms），也远小于默认宽限的量级
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(140);
    expect(Date.now() - startedAt).toBeLessThan(DEFAULT_KILL_GRACE_MS + 2000);
    expect(manager.task("bg-1")!.status).toBe("killed");
    expect(manager.task("bg-1")!.exitCode).toBeNull();
  });

  test("进程组语义：命令自己再起的子进程一并被杀", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const childPidFile = join(root, "childpid.txt");
    manager.start(`sh -c 'sleep 30 & echo $! > "${childPidFile}"; wait'`);
    await waitFor(() => existsSync(childPidFile), "child pid file");
    const childPid = Number(readFileSync(childPidFile, "utf8").trim());
    expect(Number.isFinite(childPid) && childPid > 0).toBe(true);
    manager.stop("bg-1");
    await waitTerminal(manager, "bg-1");
    await waitFor(() => {
      try {
        process.kill(childPid, 0);
        return false;
      } catch {
        return true;
      }
    }, "background sleep child to die");
  });

  test("对已结束任务幂等：原样返回终态，不算停成", async () => {
    const root = workspace();
    const manager = makeManager(root);
    manager.start("true");
    await waitTerminal(manager, "bg-1");
    const result = manager.stop("bg-1");
    expect(result?.status).toBe("exited");
    expect(manager.task("bg-1")!.status).toBe("exited");
  });

  test("未知 taskId：管理器给 undefined，工具给 isError 文本", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const { tools } = bindTools(manager, root);
    expect(manager.stop("bg-42")).toBeUndefined();
    const result = await tools.get("task_stop")!.execute("tc-1", { taskId: "bg-42" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("unknown task: bg-42");
  });
});

describe("输出上限", () => {
  test("超限后继续排空不阻塞：bytes 封顶、droppedBytes 计丢弃、任务照常退出", async () => {
    const root = workspace();
    const manager = makeManager(root, "s1", { maxOutputBytes: 64 });
    manager.start("head -c 500 /dev/zero | tr '\\0' a");
    await waitTerminal(manager, "bg-1");
    const task = manager.task("bg-1")!;
    expect(task.status).toBe("exited");
    expect(task.bytes).toBe(64);
    expect(task.droppedBytes).toBe(436);
  });

  test("页面的 readChunk 对超限任务标 truncated；输出内容只有保留的前缀", async () => {
    const root = workspace();
    const manager = makeManager(root, "s1", { maxOutputBytes: 64 });
    manager.start('head -c 500 /dev/zero | tr "\\0" a; echo TAIL-MARK');
    await waitTerminal(manager, "bg-1");
    const chunk = manager.readChunk("bg-1", 0)!;
    expect(chunk.truncated).toBe(true);
    const bytes = Buffer.from(chunk.chunk, "base64").toString("utf8");
    expect(bytes).not.toContain("TAIL-MARK");
  });
});

describe("并发上限", () => {
  test("超限的第 N 个 start 抛错；停掉一个后可以再起", async () => {
    const root = workspace();
    const manager = makeManager(root, "s1", { maxRunning: 2 });
    manager.start("sleep 30");
    manager.start("sleep 30");
    expect(() => manager.start("sleep 30")).toThrow(/at most 2 tasks/);
    manager.stop("bg-1");
    await waitTerminal(manager, "bg-1");
    const third = manager.start("sleep 30");
    expect(third.taskId).toBe("bg-3");
  });

  test("工具把超限转成 isError 文本", async () => {
    const root = workspace();
    const manager = makeManager(root, "s1", { maxRunning: 1 });
    const { tools } = bindTools(manager, root);
    manager.start("sleep 30");
    const result = await tools.get("background_bash")!.execute("tc-1", { command: "sleep 30" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("limit reached");
  });
});

describe("存储与重载", () => {
  test("索引落盘：新管理器读到终态；running 改判 killed；任务号接续", async () => {
    const root = workspace();
    const one = makeManager(root);
    one.start("true");
    await waitTerminal(one, "bg-1");
    const two = new BackgroundTaskManager({ sessionId: "s1", stateDir: root, log: () => {} });
    expect(two.task("bg-1")?.status).toBe("exited");
    expect(two.task("bg-1")?.exitCode).toBe(0);
    // 上个进程遗留的 running：改判 killed
    one.start("sleep 30");
    const reloaded = new BackgroundTaskManager({ sessionId: "s1", stateDir: root, log: () => {} });
    const killed = reloaded.task("bg-2")!;
    expect(killed.status).toBe("killed");
    expect(killed.exitCode).toBeNull();
    expect(killed.endedAt).toBeDefined();
    // 任务号接着磁盘最大号往后编
    expect(reloaded.start("true").taskId).toBe("bg-3");
    // 改判要落盘：盘上不再是 running 形状
    const onDisk = JSON.parse(readFileSync(join(root, "tasks", "s1", "tasks.json"), "utf8")) as {
      tasks: Array<{ taskId: string; status: string }>;
    };
    expect(onDisk.tasks.find((task) => task.taskId === "bg-2")?.status).toBe("killed");
  });

  test("改判立刻落盘：新管理器构造之后、任何 start 之前，索引里已是 killed", () => {
    const root = workspace();
    const one = makeManager(root);
    one.start("sleep 30");
    const index = join(root, "tasks", "s1", "tasks.json");
    expect(JSON.parse(readFileSync(index, "utf8"))).toMatchObject({ tasks: [{ taskId: "bg-1", status: "running" }] });
    // 只构造，不起任务：盘上的 running 行在这一刻就被修正
    new BackgroundTaskManager({ sessionId: "s1", stateDir: root, log: () => {} });
    expect(JSON.parse(readFileSync(index, "utf8"))).toMatchObject({ tasks: [{ taskId: "bg-1", status: "killed" }] });
  });

  test("保留最近 N 条：更早的记录与日志一起清", async () => {
    const root = workspace();
    const manager = makeManager(root, "s1", { retention: 3 });
    for (let i = 0; i < 5; i++) {
      manager.start("true");
    }
    await waitFor(
      () => manager.task("bg-5")?.status === "exited" && manager.list().length === 3,
      "retention trim",
    );
    const ids = manager.list().map((task) => task.taskId);
    expect(ids).toEqual(["bg-5", "bg-4", "bg-3"]);
    expect(existsSync(join(root, "tasks", "s1", "bg-1.log"))).toBe(false);
    expect(existsSync(join(root, "tasks", "s1", "bg-2.log"))).toBe(false);
    expect(existsSync(join(root, "tasks", "s1", "bg-3.log"))).toBe(true);
  });
});

describe("页面的 readChunk（_zu/tasks/read 的数据源）", () => {
  test("offset/nextOffset/空读/字节保真（含 \\r 与被切断的多字节字符）", async () => {
    const root = workspace();
    const manager = makeManager(root);
    manager.start('printf "你好\\r\\nworld"');
    await waitTerminal(manager, "bg-1");
    const file = readFileSync(manager.task("bg-1")!.outputFile);
    const all = manager.readChunk("bg-1", 0)!;
    expect(all.nextOffset).toBe(file.length);
    expect(Buffer.from(all.chunk, "base64").equals(file)).toBe(true);
    expect(all.size).toBe(file.length);
    // 从第一个字节之后读：切在「你」的多字节序列中间也不坏——字节原样
    const sliced = manager.readChunk("bg-1", 1)!;
    expect(Buffer.from(sliced.chunk, "base64").equals(file.subarray(1))).toBe(true);
    expect(sliced.nextOffset).toBe(file.length);
    // \r 原样保留
    expect(Buffer.from(all.chunk, "base64").toString("latin1")).toContain("\r\n");
    // 分块读
    const head = manager.readChunk("bg-1", 0, 3)!;
    expect(head.nextOffset).toBe(3);
    // offset 超过 size：空 chunk、nextOffset 原样
    const beyond = manager.readChunk("bg-1", file.length + 10)!;
    expect(beyond.chunk).toBe("");
    expect(beyond.nextOffset).toBe(file.length + 10);
    // 未知 taskId → null；offset 非法（负数/小数）→ null
    expect(manager.readChunk("bg-99", 0)).toBeNull();
    expect(manager.readChunk("bg-1", -1)).toBeNull();
    expect(manager.readChunk("bg-1", 1.5)).toBeNull();
  });
});

describe("事件与完成通知", () => {
  test("started/exited 各一条 zu.task 条目；exited 附带 triggerTurn:false 的完成通知", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const { entries, messages } = bindTools(manager, root);
    manager.start("printf notice; exit 0");
    await waitTerminal(manager, "bg-1");
    await waitFor(() => entries.length >= 2, "both entries");
    expect(entries[0]!.customType).toBe("zu.task");
    expect((entries[0]!.data as { phase: string; task: { taskId: string } }).phase).toBe("started");
    expect((entries[1]!.data as { phase: string }).phase).toBe("exited");
    await waitFor(() => messages.length >= 1, "completion message");
    const message = messages[0]!.message as {
      customType: string;
      display: boolean;
      details: { task: { taskId: string } };
      content: Array<{ text: string }>;
    };
    expect(message.customType).toBe("zu.task.completion");
    expect(message.display).toBe(true);
    expect(message.details.task.taskId).toBe("bg-1");
    expect(message.content[0]!.text).toContain("bg-1");
    expect(messages[0]!.options).toEqual({ triggerTurn: false });
    expect((entries[1]!.data as { task: { status: string } }).task.status).toBe("exited");
  });

  test("完成通知文本给人读：任务号、退出码与命令都在，超长命令截断", () => {
    const root = workspace();
    const long = "x".repeat(120);
    const text = completionTextOf({
      taskId: "bg-3",
      sessionId: "s1",
      command: long,
      cwd: root,
      status: "exited",
      exitCode: 0,
      startedAt: 0,
      outputFile: join(root, "bg-3.log"),
      bytes: 0,
      droppedBytes: 0,
    });
    expect(text).toContain("bg-3");
    expect(text).toContain("exit 0");
    expect(text).toContain("xxxx");
    expect(text.length).toBeLessThan(long.length + 40);
    expect(completionTextOf({ ...killedTask(root), status: "killed", exitCode: null })).toContain("已停止");
  });

  test("绑定缺席（runtime 休眠）时事件排队，重绑定即冲刷不丢", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const first = bindTools(manager, root);
    manager.start("true");
    await waitTerminal(manager, "bg-1");
    expect(first.entries.length).toBe(2);
    // 模拟 runtime 释放：解绑之后的事件只能排队
    manager.unbindDelivery();
    manager.start("true");
    await waitTerminal(manager, "bg-2");
    expect(first.entries.length).toBe(2);
    expect(first.messages.length).toBe(1);
    // 重附着：新工厂绑定同一个管理器，攒下的事件按序冲刷
    const second = bindTools(manager, root);
    await waitFor(() => second.entries.length >= 2, "flushed entries");
    expect((second.entries[0]!.data as { phase: string }).phase).toBe("started");
    expect((second.entries[1]!.data as { phase: string }).phase).toBe("exited");
    expect((second.entries[1]!.data as { task: { taskId: string } }).task.taskId).toBe("bg-2");
    expect(second.messages.length).toBe(1);
  });
});

describe("Windows 分支（注入假的进程操作；没有 Windows 机器，靠它钉住）", () => {
  test("shell 不 detached、恒 windowsHide（与 SDK 前台 bash 同款）；stop 走 taskkill /F /T /PID，不向负 pid 发信号", async () => {
    const root = workspace();
    const fake = fakeProcessOps("win32");
    const manager = makeManager(root, "s1", { processOps: fake.ops, killGraceMs: 20 });
    manager.start("sleep 30");
    expect(fake.spawns).toHaveLength(1);
    // detached 的子进程在 Windows 上会开自己的控制台窗口：关掉；窗口一律隐藏
    expect(fake.spawns[0]!.options.detached).toBe(false);
    expect(fake.spawns[0]!.options.windowsHide).toBe(true);
    manager.stop("bg-1");
    // TERM 与宽限后的 KILL 各一次 taskkill
    await waitFor(() => fake.taskkills().length >= 2, "taskkill for TERM and KILL");
    for (const call of fake.taskkills()) {
      // /T = 整棵树（命令自己再起的子进程一并），/F = 强制
      expect(call.args).toEqual(["/F", "/T", "/PID", "4242"]);
      expect(call.options.windowsHide).toBe(true);
      expect(call.options.stdio).toBe("ignore");
    }
    // Windows 没有 POSIX 进程组：从不走 process.kill(-pid)（那里必然抛错）
    expect(fake.kills).toEqual([]);
  });

  test("commandTransport=env（SDK 1.8+ Windows Git Bash）：命令进 SHELL_COMMAND_ENV_VAR，不拼 args、stdin 忽略", () => {
    const root = workspace();
    const fake = fakeProcessOps("win32");
    const manager = makeManager(root, "s1", {
      processOps: fake.ops,
      shellConfig: () => ({
        shell: "C:\\Program Files\\Git\\bin\\bash.exe",
        args: ["-c", ": \"${PI_BASH_COMMAND?}\"; eval -- \"unset PI_BASH_COMMAND; $PI_BASH_COMMAND\""],
        commandTransport: "env",
      }),
    });
    manager.startForeground("echo hello", { env: { FOO: "bar" } });
    expect(fake.spawns).toHaveLength(1);
    expect(fake.spawns[0]!.command).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
    expect(fake.spawns[0]!.args).toEqual([
      "-c",
      ": \"${PI_BASH_COMMAND?}\"; eval -- \"unset PI_BASH_COMMAND; $PI_BASH_COMMAND\"",
    ]);
    expect(fake.spawns[0]!.options.env?.FOO).toBe("bar");
    expect(fake.spawns[0]!.options.env?.[SHELL_COMMAND_ENV_VAR]).toBe("echo hello");
    expect(fake.spawns[0]!.options.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(fake.spawns[0]!.options.detached).toBe(false);
    expect(fake.spawns[0]!.options.windowsHide).toBe(true);
  });

  test("killAll 与 killAllSync（进程退出清理）同样走 taskkill /F /T", async () => {
    const root = workspace();
    const fake = fakeProcessOps("win32");
    const manager = makeManager(root, "s1", { processOps: fake.ops, killGraceMs: 20 });
    manager.start("sleep 30");
    await manager.killAll();
    expect(fake.taskkills()).toHaveLength(2);
    manager.start("sleep 30");
    manager.killAllSync();
    expect(fake.taskkills()).toHaveLength(3);
    expect(fake.taskkills().every((call) => call.args.includes("/T") && call.args.includes("/F"))).toBe(true);
    expect(fake.kills).toEqual([]);
  });

  test("对照：非 win32 上 shell detached、stop 向进程组发信号（负 pid），不调 taskkill", async () => {
    const root = workspace();
    const fake = fakeProcessOps("darwin");
    const manager = makeManager(root, "s1", { processOps: fake.ops, killGraceMs: 20 });
    manager.start("sleep 30");
    expect(fake.spawns[0]!.options.detached).toBe(true);
    expect(fake.spawns[0]!.options.windowsHide).toBe(true);
    manager.stop("bg-1");
    await waitFor(() => fake.kills.length >= 2, "TERM then KILL");
    expect(fake.kills[0]).toEqual({ pid: -4242, signal: "SIGTERM" });
    expect(fake.kills[1]).toEqual({ pid: -4242, signal: "SIGKILL" });
    expect(fake.taskkills()).toEqual([]);
  });
});

describe("输出文件先于进程建立", () => {
  test("输出文件建不出来：start 抛错且没有起任何进程", async () => {
    const root = workspace();
    let spawned = 0;
    // 只数真实 spawn 的次数，其余照生产值
    const counting: ProcessOps = {
      platform: process.platform,
      spawn: (command, args, options) => {
        spawned += 1;
        return realSpawn(command, [...args], options);
      },
      kill: (pid, signal) => process.kill(pid, signal as NodeJS.Signals),
    };
    const manager = makeManager(root, "s1", { processOps: counting });
    // 占住输出文件的位置：目录占着 bg-1.log，openSync 必然失败（EISDIR）
    const squat = join(root, "tasks", "s1", "bg-1.log");
    mkdirSync(squat, { recursive: true });
    expect(() => manager.start("sleep 30")).toThrow();
    expect(spawned).toBe(0);
    expect(manager.hasRunningTasks()).toBe(false);
    expect(manager.list()).toEqual([]);
    // 任务号没被这次失败吃掉
    rmdirSync(squat);
    expect(manager.start("true").taskId).toBe("bg-1");
  });
});

describe("exit 之后的排空宽限", () => {
  test("shell 已退、子进程仍握着管道：宽限到点按 exitCode 落定、完成通知发出、名额释放；残留进程组留给进程退出清理", async () => {
    const root = workspace();
    const manager = makeManager(root, "s1", { drainGraceMs: 1500, maxRunning: 1 });
    const { messages } = bindTools(manager, root);
    const pidFile = join(root, "childpid.txt");
    manager.start(`sh -c 'sleep 30 & echo $! > "${pidFile}"; echo started; exit 0'`);
    await waitFor(() => existsSync(pidFile), "child pid file");
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    // shell 已经退出，但 sleep 还握着 stdout 的写端：close 没来，宽限之内仍是 running
    expect(manager.task("bg-1")!.status).toBe("running");
    await waitTerminal(manager, "bg-1", "drain grace to settle the task");
    const settled = manager.task("bg-1")!;
    // 按 shell 自己的退出码落定（不是 killed）
    expect(settled.status).toBe("exited");
    expect(settled.exitCode).toBe(0);
    expect(settled.endedAt).toBeDefined();
    expect(readFileSync(settled.outputFile, "utf8")).toContain("started");
    expect(manager.hasRunningTasks()).toBe(false);
    // 名额释放：上限 1，能再起一个
    expect(manager.start("true").taskId).toBe("bg-2");
    // 完成通知照发
    await waitFor(() => messages.length >= 1, "completion message");
    const notice = (messages[0]!.message as { content: Array<{ text: string }> }).content[0]!.text;
    expect(notice).toContain("bg-1");
    expect(notice).toContain("exit 0");
    // 残留的 sleep 没有在落定时被杀，也不再归属任何在飞的任务；进程退出清理把它收掉
    expect(isAlive(childPid)).toBe(true);
    await manager.killAll();
    await waitFor(() => !isAlive(childPid), "lingering child reaped by killAll");
  });

  test("宽限之内 close 到来：照常落定，不必等宽限", async () => {
    const root = workspace();
    const manager = makeManager(root, "s1", { drainGraceMs: 10_000 });
    const startedAt = Date.now();
    // 子进程 0.2 秒后松手：close 紧随其后
    manager.start("sh -c 'sleep 0.2 & echo started'");
    await waitTerminal(manager, "bg-1");
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(manager.task("bg-1")).toMatchObject({ status: "exited", exitCode: 0 });
  });

  test("缺省宽限 8 秒是导出的常量", () => {
    expect(DEFAULT_DRAIN_GRACE_MS).toBe(8000);
  });
});

describe("task_stop 的文本按状态分支", () => {
  test("在跑的才说 stop signal sent；已结束的如实说 already ended", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const { tools } = bindTools(manager, root);
    manager.start("sleep 30");
    const running = await tools.get("task_stop")!.execute("tc-1", { taskId: "bg-1" });
    expect(running.content[0]!.text).toContain("stop signal sent");
    await waitTerminal(manager, "bg-1");
    const killed = await tools.get("task_stop")!.execute("tc-2", { taskId: "bg-1" });
    expect(killed.content[0]!.text).toBe("bg-1 · killed — already ended; nothing to stop");
    manager.start("true");
    await waitTerminal(manager, "bg-2");
    const exited = await tools.get("task_stop")!.execute("tc-3", { taskId: "bg-2" });
    expect(exited.content[0]!.text).toBe("bg-2 · exited (code 0) — already ended; nothing to stop");
  });
});

describe("起跑观察窗口取管理器的 earlyExitMs", () => {
  test("注入 700ms：0.3 秒后才退的命令也带回退出码与输出（缺省 100ms 会回 running）", async () => {
    const root = workspace();
    const manager = makeManager(root, "s1", { earlyExitMs: 700 });
    const { tools } = bindTools(manager, root);
    const result = await tools.get("background_bash")!.execute("tc-1", { command: "sleep 0.3; printf late-early; exit 4" });
    expect(result.content[0]!.text).toContain("exited (code 4)");
    expect(result.content[0]!.text).toContain("late-early");
  });
});

/** completionTextOf 的 killed 形状夹具。 */
function killedTask(root: string) {
  return {
    taskId: "bg-9",
    sessionId: "s1",
    command: "bun run dev",
    cwd: root,
    status: "exited" as const,
    exitCode: 0 as number | null,
    startedAt: 0,
    outputFile: join(root, "bg-9.log"),
    bytes: 0,
    droppedBytes: 0,
  };
}

describe("未公告前台任务（bounded bash 的后端生命周期）", () => {
  test("startForeground：不进清单/索引/事件，输出经 onOutput 流式回调；预算内退出后 release 清掉记录与文件", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const { entries, messages } = bindTools(manager, root);
    const chunks: string[] = [];
    const record = manager.startForeground("printf fg-live; sleep 0.15; printf done", {
      onOutput: (chunk) => chunks.push(chunk.toString("utf8")),
    });
    expect(record.taskId).toBe("fg-1");
    expect(manager.list()).toEqual([]);
    expect(manager.task("fg-1")).toBeUndefined();
    expect(manager.hasRunningTasks()).toBe(false);
    // 未公告的 id 对模型控制面不可见
    expect(await manager.readModelOutput("fg-1")).toBeNull();
    expect(manager.readChunk("fg-1", 0)).toBeNull();
    expect(manager.stop("fg-1")).toBeUndefined();
    expect(existsSync(record.outputFile)).toBe(true);
    const outcome = await manager.waitForeground("fg-1", 5000);
    expect(outcome.status).toBe("terminal");
    expect(outcome.task.status).toBe("exited");
    expect(outcome.task.exitCode).toBe(0);
    expect(chunks.join("")).toContain("fg-live");
    expect(chunks.join("")).toContain("done");
    // 未公告任务落定即删临时输出文件；记录等 release 再清
    expect(existsSync(record.outputFile)).toBe(false);
    manager.releaseForeground("fg-1");
    expect(manager.list()).toEqual([]);
    expect(entries).toEqual([]);
    expect(messages).toEqual([]);
  });

  test("到预算仍在跑：promote 转为正式后台任务（进清单/落索引/发 started），进程不杀、输出文件完整承接之后退出", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const { entries, messages } = bindTools(manager, root);
    const record = manager.startForeground("printf before; sleep 0.35; printf after");
    expect(record.taskId).toBe("fg-1");
    const outcome = await manager.waitForeground("fg-1", 100);
    expect(outcome.status).toBe("timeout");
    expect(outcome.task.status).toBe("running");
    const promoted = manager.promote("fg-1");
    expect(promoted).toMatchObject({ taskId: "bg-1", status: "running" });
    expect(manager.list().map((t) => t.taskId)).toEqual(["bg-1"]);
    expect(manager.hasRunningTasks()).toBe(true);
    expect(manager.task("bg-1")?.status).toBe("running");
    expect(entries.filter((e) => e.customType === "zu.task")).toHaveLength(1);
    expect((entries[0]!.data as { phase: string }).phase).toBe("started");
    // 索引已落盘：bg-1 在 tasks.json 里
    expect(readFileSync(join(root, "tasks", "s1", "tasks.json"), "utf8")).toContain("bg-1");
    // 模型现在能读到 promote 之前的输出（文件从起跑就在写）
    const firstRead = await manager.readModelOutput("bg-1");
    expect(firstRead?.text).toContain("before");
    await waitTerminal(manager, "bg-1");
    const settled = manager.task("bg-1")!;
    expect(settled.status).toBe("exited");
    expect(settled.exitCode).toBe(0);
    expect(readFileSync(settled.outputFile, "utf8")).toContain("before");
    expect(readFileSync(settled.outputFile, "utf8")).toContain("after");
    await waitFor(() => messages.length >= 1, "promoted task completion message");
    expect((messages[0]!.message as { content: Array<{ text: string }> }).content[0]!.text).toContain("bg-1");
  });

  test("killForeground：立即 SIGKILL 进程树，waitForegroundTerminal 收到 killed；release 清掉记录", async () => {
    const root = workspace();
    const manager = makeManager(root);
    const { entries } = bindTools(manager, root);
    const record = manager.startForeground("sleep 30");
    manager.killForeground(record.taskId);
    const terminal = await manager.waitForegroundTerminal(record.taskId);
    expect(terminal?.status).toBe("killed");
    expect(terminal?.exitCode).toBeNull();
    manager.releaseForeground(record.taskId);
    expect(manager.list()).toEqual([]);
    expect(entries).toEqual([]);
  });

  test("并发上限只数正式后台任务：前台未公告任务不占名额，后台到上限后再 start 才抛错", () => {
    const root = workspace();
    const manager = makeManager(root, "s1", { maxRunning: 1 });
    const foreground = manager.startForeground("sleep 0.3");
    expect(foreground.taskId).toBe("fg-1");
    const background = manager.start("sleep 0.3");
    expect(background.taskId).toBe("bg-1");
    expect(() => manager.start("true")).toThrow(/background task limit reached/);
    manager.releaseForeground(foreground.taskId);
  });
});

/**
 * runtime / mux 一级的后台任务接线：`_zu/tasks/list|read|stop` 命令形状
 * （offset/nextOffset/空读/未知 id/base64 字节保真）、「后台任务不计入忙」
 * （Q36 的子代理语义不受影响：sleepable/liveState/status 都不看任务）、
 * runtime.dispose 后任务仍在跑（投递口解绑、任务与注册表实例不丢），以及
 * mux.disposeAll 与 killAllSync（进程退出路径）的全杀语义。
 *
 * 前半段用假 session（照 runtime.test.ts 的模式）+ 注入管理器；真实链路一
 * 条（临时 agent 目录，不碰真实 ~/.pi）：真 attach 装三工具，经注册表拿同
 * 一个管理器起任务、dispose runtime、任务继续、进程退出路径收尾。全部用
 * 轻量真实命令，用例结束把进程硬杀干净。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { TasksListData, TasksReadData, TasksStopData } from "@steer/pi-contracts";
import { Mux, type SessionRuntime } from "./mux";
import { PiSessionRuntime, type TasksSurface } from "./runtime";
import {
  BackgroundTaskManager,
  backgroundTaskManagerFor,
  clearBackgroundTasksForTests,
  disposeAllBackgroundTasks,
} from "./bgtasks";
import { zuStateDir } from "./settings";

const roots: string[] = [];
const managers: BackgroundTaskManager[] = [];

afterEach(() => {
  // 注册表里的（经 backgroundTaskManagerFor 建的）与直接建的都要收干净
  clearBackgroundTasksForTests();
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

function workspace(prefix = "zu-runtime-bgtasks-"): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function tracked(manager: BackgroundTaskManager): BackgroundTaskManager {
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

/** 最小假 session：空闲可切、释放计数、订阅不产出事件。 */
class FakeSession {
  idle = true;
  disposed = 0;
  private listener: ((event: unknown) => void) | null = null;

  subscribe(listener: (event: unknown) => void): () => void {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }

  emit(event: unknown): void {
    this.listener?.(event);
  }

  dispose(): void {
    this.disposed += 1;
  }

  get isIdle(): boolean {
    return this.idle;
  }
}

function optionsOf(id: string, emitted: string[], agentDir: string) {
  return { id, cwd: "/tmp", agentDir, out: (line: string) => emitted.push(line), log: () => {} };
}

/** 取 runtime 对一条命令的应答（等它出现并解析）。 */
function replyOf(line: string): { success: boolean; data?: unknown; error?: string } {
  const parsed = JSON.parse(line) as { success: boolean; data?: unknown; error?: string };
  return { success: parsed.success, data: parsed.data, error: parsed.error };
}

async function replyFor(emitted: string[], type: string, id: string): Promise<{ success: boolean; data?: unknown; error?: string }> {
  await waitFor(
    () => emitted.some((line) => line.includes(`"command":"${type}"`) && line.includes(`"id":"${id}"`)),
    `${type} reply`,
  );
  return replyOf(
    emitted.find((line) => line.includes(`"command":"${type}"`) && line.includes(`"id":"${id}"`))!,
  );
}

describe("_zu/tasks/* 命令形状", () => {
  test("list：tasks 数组最近在前；read：offset/nextOffset/base64 字节保真", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    const emitted: string[] = [];
    const manager = tracked(new BackgroundTaskManager({ sessionId: "s1", stateDir: root, log: () => {} }));
    const runtime = PiSessionRuntime.fromSession(
      new FakeSession() as unknown as AgentSession,
      optionsOf("s1", emitted, agentDir),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { manager } satisfies TasksSurface,
    );
    // 起一个带 \r 与多字节字符的任务并等它结束
    manager.start('printf "你好\\r\\nworld"');
    await waitFor(() => manager.task("bg-1")?.status === "exited", "bg-1 to exit");
    const file = readFileSync(manager.task("bg-1")!.outputFile);

    runtime.handleLetter('{"id":"r1","type":"_zu/tasks/list"}');
    const listed = (await replyFor(emitted, "_zu/tasks/list", "r1")).data as TasksListData;
    expect(listed.tasks).toHaveLength(1);
    expect(listed.tasks[0]).toMatchObject({ taskId: "bg-1", status: "exited", sessionId: "s1" });

    runtime.handleLetter('{"id":"r2","type":"_zu/tasks/read","taskId":"bg-1","offset":0}');
    const read = (await replyFor(emitted, "_zu/tasks/read", "r2")).data as TasksReadData;
    expect(read.taskId).toBe("bg-1");
    expect(read.status).toBe("exited");
    expect(read.size).toBe(file.length);
    expect(read.nextOffset).toBe(file.length);
    expect(read.exitCode).toBe(0);
    expect(read.truncated).toBe(false);
    expect(Buffer.from(read.chunk, "base64").equals(file)).toBe(true);

    // 分块：nextOffset 接力；再读为空
    runtime.handleLetter('{"id":"r3","type":"_zu/tasks/read","taskId":"bg-1","offset":0,"maxBytes":3}');
    const head = (await replyFor(emitted, "_zu/tasks/read", "r3")).data as TasksReadData;
    expect(head.nextOffset).toBe(3);
    runtime.handleLetter(`{"id":"r4","type":"_zu/tasks/read","taskId":"bg-1","offset":${file.length + 10}}`);
    const beyond = (await replyFor(emitted, "_zu/tasks/read", "r4")).data as TasksReadData;
    expect(beyond.chunk).toBe("");
    expect(beyond.nextOffset).toBe(file.length + 10);
    runtime.dispose();
  });

  test("read 对被切断的多字节字符保持字节保真；\\r 原样", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    const emitted: string[] = [];
    const manager = tracked(new BackgroundTaskManager({ sessionId: "s1", stateDir: root, log: () => {} }));
    const runtime = PiSessionRuntime.fromSession(
      new FakeSession() as unknown as AgentSession,
      optionsOf("s1", emitted, agentDir),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { manager } satisfies TasksSurface,
    );
    manager.start('printf "你好\\r\\nworld"');
    await waitFor(() => manager.task("bg-1")?.status === "exited", "bg-1 to exit");
    const file = readFileSync(manager.task("bg-1")!.outputFile);
    runtime.handleLetter('{"id":"m1","type":"_zu/tasks/read","taskId":"bg-1","offset":1}');
    const sliced = (await replyFor(emitted, "_zu/tasks/read", "m1")).data as TasksReadData;
    expect(Buffer.from(sliced.chunk, "base64").equals(file.subarray(1))).toBe(true);
    runtime.dispose();
  });

  test("未知 taskId：read 与 stop 都 success:false；未完成任务可 stop", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    const emitted: string[] = [];
    const manager = tracked(new BackgroundTaskManager({ sessionId: "s1", stateDir: root, log: () => {} }));
    const runtime = PiSessionRuntime.fromSession(
      new FakeSession() as unknown as AgentSession,
      optionsOf("s1", emitted, agentDir),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { manager } satisfies TasksSurface,
    );
    manager.start("sleep 30");

    runtime.handleLetter('{"id":"u1","type":"_zu/tasks/read","taskId":"bg-99","offset":0}');
    const unknownRead = await replyFor(emitted, "_zu/tasks/read", "u1");
    expect(unknownRead.success).toBe(false);
    expect(unknownRead.error).toContain("unknown task: bg-99");

    runtime.handleLetter('{"id":"u2","type":"_zu/tasks/stop","taskId":"bg-99"}');
    const unknownStop = await replyFor(emitted, "_zu/tasks/stop", "u2");
    expect(unknownStop.success).toBe(false);

    runtime.handleLetter('{"id":"s1c","type":"_zu/tasks/stop","taskId":"bg-1"}');
    const stopped = (await replyFor(emitted, "_zu/tasks/stop", "s1c")).data as TasksStopData;
    expect(stopped.task.taskId).toBe("bg-1");
    await waitFor(() => manager.task("bg-1")?.status === "killed", "bg-1 killed");
    // 幂等：对终态任务 stop 原样返回（这里等 killed 落定后再停一次）
    runtime.handleLetter('{"id":"s1d","type":"_zu/tasks/stop","taskId":"bg-1"}');
    const again = (await replyFor(emitted, "_zu/tasks/stop", "s1d")).data as TasksStopData;
    expect(again.task.status).toBe("killed");

    // 形状不对：offset 缺失/负数/小数都拒
    runtime.handleLetter('{"id":"b1","type":"_zu/tasks/read","taskId":"bg-1"}');
    const missingOffset = await replyFor(emitted, "_zu/tasks/read", "b1");
    expect(missingOffset.success).toBe(false);
    runtime.dispose();
  });

  test("tasks 面缺席（测试直构没注入）：三条命令都回失败", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(
      new FakeSession() as unknown as AgentSession,
      optionsOf("s1", emitted, agentDir),
    );
    runtime.handleLetter('{"id":"n1","type":"_zu/tasks/list"}');
    const reply = await replyFor(emitted, "_zu/tasks/list", "n1");
    expect(reply.success).toBe(false);
    expect(reply.error).toContain("tasks unavailable");
    runtime.dispose();
  });
});

describe("后台任务不计入忙（Q36 语义不误伤）", () => {
  test("有任务在跑：sleepable 恒真、liveState/status 的 running 不含任务", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    const emitted: string[] = [];
    const manager = tracked(new BackgroundTaskManager({ sessionId: "s1", stateDir: root, log: () => {} }));
    const runtime = PiSessionRuntime.fromSession(
      new FakeSession() as unknown as AgentSession,
      optionsOf("s1", emitted, agentDir),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { manager } satisfies TasksSurface,
    );
    manager.start("sleep 30");
    expect(manager.hasRunningTasks()).toBe(true);
    // 会话空闲、任务在跑：可以休眠（本能力的目的之一）
    expect(runtime.sleepable).toBe(true);
    expect(runtime.liveState().running).toBe(false);
    expect(runtime.liveState().subagentRunning).toBe(false);
    // FakeSession 没有 isBashRunning：前台 bash 分量缺席（falsy），后台任务没有混进来
    expect(runtime.liveState().bashRunning).toBeFalsy();
    const live = runtime.liveState();
    expect(live.running).toBe(false);
    // 后台任务不进人话（与 sleepable 同口径：它可以带着任务休眠）
    expect(live.summary).toBeUndefined();
    // 对照组：Q36 既有语义仍在——turn 在跑时不休眠
    const session = (runtime as unknown as { session: FakeSession }).session;
    session.idle = false;
    expect(runtime.sleepable).toBe(false);
    expect(runtime.liveState().running).toBe(true);
    expect(runtime.liveState().summary).toBe("正在运行 turn");
    session.idle = true;
    expect(runtime.sleepable).toBe(true);
    runtime.dispose();
    // dispose 之后任务仍在跑（见下一组）
    expect(manager.hasRunningTasks()).toBe(true);
  });
});

describe("runtime 释放与进程退出路径", () => {
  test("runtime.dispose 解绑投递口但任务继续跑；注册表实例跨 dispose 复用", async () => {
    const root = workspace();
    const stateDir = root;
    const agentDir = join(root, "agent");
    mkdirSync(agentDir, { recursive: true });
    const emitted: string[] = [];
    // 经注册表取（与 attach 同一条路），拿到的就是 runtime 绑定的实例
    const manager = tracked(backgroundTaskManagerFor("dispose-s1", stateDir, () => {}));
    const runtime = PiSessionRuntime.fromSession(
      new FakeSession() as unknown as AgentSession,
      optionsOf("dispose-s1", emitted, agentDir),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { manager } satisfies TasksSurface,
    );
    const outputFile = join(root, "keep.log");
    manager.start(`sh -c 'printf tick; sleep 0.4; printf tock; sleep 30'`, root);
    await waitFor(() => existsSync(join(root, "tasks", "dispose-s1", "bg-1.log")), "log file");
    runtime.dispose();
    expect((runtime as unknown as { session: FakeSession }).session.disposed).toBe(1);
    // dispose 不杀任务：输出在释放后继续增长
    expect(manager.hasRunningTasks()).toBe(true);
    await waitFor(
      () => readFileSync(join(root, "tasks", "dispose-s1", "bg-1.log"), "utf8").includes("tock"),
      "output growth after dispose",
    );
    // 同 key 再取：同一个实例（重附着拿到的就是它），任务与记录都在
    const again = backgroundTaskManagerFor("dispose-s1", stateDir, () => {});
    expect(again).toBe(manager);
    expect(again.task("bg-1")?.status).toBe("running");
    // 解绑后的事件排队（不投给已释放的会话）
    await again.killAll();
    expect(again.task("bg-1")?.status).toBe("killed");
  });

  test("mux.disposeAll（进程退出路径）杀掉注册表里的全部任务并同步写索引", async () => {
    const root = workspace();
    const manager = tracked(backgroundTaskManagerFor("mux-s1", root, () => {}));
    manager.start("sleep 30");
    const mux = new Mux({
      factory: (): Promise<SessionRuntime> => Promise.reject(new Error("unused")),
      emit: () => {},
      log: () => {},
      piVersion: "test",
      idleSleepMs: 60_000,
      exitIdleMs: 60_000,
    });
    await mux.disposeAll();
    mux.stopTimer();
    expect(manager.task("bg-1")?.status).toBe("killed");
    // 终态同步落盘（fs.writeFileSync）：盘上不再是 running
    const onDisk = JSON.parse(readFileSync(join(root, "tasks", "mux-s1", "tasks.json"), "utf8")) as {
      tasks: Array<{ taskId: string; status: string }>;
    };
    expect(onDisk.tasks.find((task) => task.taskId === "bg-1")?.status).toBe("killed");
  });

  test("killAllSync（process.on(exit) 的同步兜底）：进程组死透、索引即时落盘", async () => {
    const root = workspace();
    const manager = tracked(new BackgroundTaskManager({ sessionId: "exit-s1", stateDir: root, log: () => {} }));
    const pidFile = join(root, "pid.txt");
    manager.start(`sh -c 'echo $$ > "${pidFile}"; sleep 30'`, root);
    await waitFor(() => existsSync(pidFile), "pid file");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    manager.killAllSync();
    expect(manager.task("bg-1")?.status).toBe("killed");
    const onDisk = JSON.parse(readFileSync(join(root, "tasks", "exit-s1", "tasks.json"), "utf8")) as {
      tasks: Array<{ taskId: string; status: string }>;
    };
    expect(onDisk.tasks.find((task) => task.taskId === "bg-1")?.status).toBe("killed");
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, "process group dead");
  });

  test("disposeAllBackgroundTasks 收全部会话的任务；空注册表是空转", async () => {
    const root = workspace();
    const a = tracked(backgroundTaskManagerFor("multi-a", root, () => {}));
    const b = tracked(backgroundTaskManagerFor("multi-b", root, () => {}));
    a.start("sleep 30");
    b.start("sleep 30");
    await disposeAllBackgroundTasks();
    expect(a.task("bg-1")?.status).toBe("killed");
    expect(b.task("bg-1")?.status).toBe("killed");
    // 再来一次：没有在跑的任务，幂等
    await disposeAllBackgroundTasks();
    expect(a.task("bg-1")?.status).toBe("killed");
  });
});

describe("真 SDK：三工具随会话装载、注册表实例一致", () => {
  test("attach 后主会话有 background_bash/task_output/task_stop，工具经注册表同一管理器", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const stateDir = zuStateDir(agentDir);
    const emitted: string[] = [];
    const runtime = await PiSessionRuntime.attach({
      id: "bgtasks-sdk-1",
      cwd,
      agentDir,
      out: (line) => emitted.push(line),
      log: () => {},
      trusted: true,
    });
    const session = (runtime as unknown as { session: AgentSession }).session;
    for (const name of ["background_bash", "task_output", "task_stop"]) {
      expect(session.getToolDefinition(name)).toBeDefined();
    }
    // 内置 bash 被 bounded bash 覆盖：主会话为自动转后台模式
    const bashDefinition = session.getToolDefinition("bash") as
      | {
          description?: string;
          execute: (toolCallId: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
        }
      | undefined;
    expect(bashDefinition?.description ?? "").toContain("Foreground wait is bounded");
    expect(bashDefinition?.description ?? "").toContain("moved to the background");
    const foreground = await bashDefinition!.execute("tc-fg", { command: "printf from-bash-override" });
    expect(foreground.content[0]!.text).toContain("from-bash-override");
    // 工具经扩展工厂绑定的管理器 = 注册表按 (stateDir, sessionId) 给出的实例
    const manager = backgroundTaskManagerFor("bgtasks-sdk-1", stateDir, () => {});
    const bash = session.getToolDefinition("background_bash") as unknown as {
      execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }> }>;
    };
    const result = await bash.execute("tc-1", { command: "printf from-real-session" });
    expect(result.content[0]!.text).toContain("bg-1");
    expect(manager.task("bg-1")?.status).toBeDefined();
    await waitFor(
      () => manager.task("bg-1")?.status === "exited",
      "bg-1 to exit",
    );
    // 条目与完成通知经绑定的扩展写出：started 一条（exited 随异步链稍后）
    await waitFor(
      () => emitted.some((line) => line.includes("zu.task")),
      "zu.task entries reach the session wire",
    );
    runtime.dispose();
    // runtime 释放不收任务；进程退出路径收（下一组单测同款语义）
    expect(manager.task("bg-1")?.status).toBe("exited");
    expect(await manager.readModelOutput("bg-1")).not.toBeNull();
  });
});

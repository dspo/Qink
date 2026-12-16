/**
 * background_bash 卡的组件测试与任务清单的 store 测试：结果没到/运行中/结束三种
 * 行形态、停止钮走 _zu/tasks/stop、清单随 zu.task 条目更新、预览终端按偏移拉
 * 输出并流式解码、注册表的 always 分派。xterm 在 happy-dom 里跑不了，终端经
 * setTerminalLoader 换成记录写入的替身；截断与跟随的观感留目视验收。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ZuBackgroundTask } from "@steer/pi-contracts";
import { FakeSessionBridge } from "@/bridge/fake";
import { setTerminalLoader, type TerminalModule } from "@/components/ui/terminal";
import { resetStore, sessionTasks, tasksFor } from "@/store/sessions";
import { setLocale } from "@/ui/i18n";
import { toolCardAlways, toolCardFor, toolCardShown, type ToolCardProps } from "@/session/tool-cards";
import { BackgroundCard, resetBackgroundExpansion } from "./background-card";

const globalFlags = globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean };
globalFlags.BASE_UI_ANIMATIONS_DISABLED = true;

const SESSION = "test-session";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const node = (testID: string): HTMLElement | null => document.body.querySelector(`[data-testid=${testID}]`);

function task(overrides: Partial<ZuBackgroundTask> = {}): ZuBackgroundTask {
  return {
    taskId: "bg-1",
    sessionId: SESSION,
    command: "bun run dev",
    cwd: "/tmp/workdir",
    status: "running",
    exitCode: null,
    startedAt: 1000,
    outputFile: "/tmp/state/tasks/s/bg-1.log",
    bytes: 0,
    droppedBytes: 0,
    ...overrides,
  };
}

function cardProps(overrides: Partial<ToolCardProps> = {}): ToolCardProps {
  return {
    name: "background_bash",
    sessionId: SESSION,
    entryId: "tool:1",
    rawInput: { command: "bun run dev" },
    details: { task: task() },
    status: "completed",
    output: "started bg-1: bun run dev",
    isLast: false,
    ...overrides,
  };
}

function sent(bridge: FakeSessionBridge, commandType: string): Array<Record<string, unknown>> {
  return bridge.sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((message) => message.type === commandType);
}

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const command = sent(bridge, commandType).at(-1);
  if (!command) throw new Error(`桥上没有发出过 ${commandType}`);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

/** 推一条 zu.task 条目（phase started / exited），照线上的 entry_appended 形状 */
function pushTaskEntry(bridge: FakeSessionBridge, phase: "started" | "exited", record: ZuBackgroundTask): void {
  bridge.pushLine(
    JSON.stringify({
      type: "entry_appended",
      entry: { type: "custom", id: `task-${record.taskId}-${phase}`, parentId: null, timestamp: "2026-12-11T00:00:01.000Z", customType: "zu.task", data: { v: 1, phase, task: record } },
    }),
  );
}

/** 最小绑定：快照落定即可（清单与读取都要求会话已绑定） */
async function mountBridge(): Promise<FakeSessionBridge> {
  const bridge = new FakeSessionBridge(SESSION);
  const { bindBridge } = await import("@/store/sessions");
  bindBridge(bridge);
  respond(bridge, "get_state", {
    model: undefined, thinkingLevel: undefined, isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all",
    sessionId: SESSION, autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
  });
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await act(async () => { await tick(); });
  return bridge;
}

// ── xterm 替身：记录写入与滚动 ─────────────────────────────────────────────

class FakeTerminal {
  static instances: FakeTerminal[] = [];
  writes: string[] = [];
  scrolled = 0;
  disposed = false;
  options: Record<string, unknown>;
  buffer = { active: { viewportY: 0, baseY: 0 } };
  constructor(options: Record<string, unknown>) {
    this.options = options;
    FakeTerminal.instances.push(this);
  }
  loadAddon(): void {}
  open(): void {}
  write(data: string, callback?: () => void): void {
    this.writes.push(data);
    callback?.();
  }
  onScroll(): void {}
  scrollToBottom(): void {
    this.scrolled += 1;
  }
  dispose(): void {
    this.disposed = true;
  }
}
class FakeFitAddon {
  fit(): void {}
}

const encoder = new TextEncoder();
function base64(text: string): string {
  const bytes = encoder.encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

beforeEach(() => {
  resetStore();
  setLocale("zh-CN");
  resetBackgroundExpansion();
  FakeTerminal.instances = [];
  setTerminalLoader(async (): Promise<TerminalModule> => ({ Terminal: FakeTerminal as never, FitAddon: FakeFitAddon as never }));
});

afterEach(() => {
  cleanup();
  setTerminalLoader(null);
  resetStore();
});

describe("后台命令行（background_bash 卡）", () => {
  test("结果还没到（pending、没有 details）：命令 + 运行中，没有停止钮（任务还不知道）", () => {
    const page = render(<BackgroundCard {...cardProps({ details: undefined, status: "in_progress", output: "" })} />);
    expect(node("bg-command")!.textContent).toBe("$ bun run dev");
    expect(node("bg-status")!.getAttribute("data-status")).toBe("running");
    expect(node("bg-status")!.textContent).toContain("运行中");
    expect(node("bg-stop")).toBeNull();
    expect(page.container.textContent).not.toContain("exit");
  });

  test("运行中：行尾有停止钮，点它发 _zu/tasks/stop；应答后按记录画「已停止」、停止钮退场", async () => {
    const bridge = await mountBridge();
    render(<BackgroundCard {...cardProps()} />);
    // 在跑时不画输出大小（清单里的字节数不随滴答刷新）
    expect(node("bg-size")).toBeNull();
    act(() => fireEvent.click(node("bg-stop")!));
    await act(async () => { await tick(); });
    const stops = sent(bridge, "_zu/tasks/stop");
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ taskId: "bg-1" });
    act(() => respond(bridge, "_zu/tasks/stop", { task: task({ status: "killed", endedAt: 2000 }) }));
    await act(async () => { await tick(); });
    expect(node("bg-status")!.getAttribute("data-status")).toBe("killed");
    expect(node("bg-status")!.textContent).toContain("已停止");
    expect(node("bg-stop")).toBeNull();
  });

  test("结束：exit 0 绿、非零红；输出大小与任务 id 跟着记录走", () => {
    const page = render(<BackgroundCard {...cardProps({ details: { task: task({ status: "exited", exitCode: 0, bytes: 12656, endedAt: 2000 }) } })} />);
    expect(node("bg-exit")!.textContent).toBe("exit 0");
    expect(node("bg-exit")!.className).toContain("text-success");
    expect(node("bg-size")!.textContent).toBe("12.4 KB");
    expect(node("bg-stop")).toBeNull();
    page.unmount();
    render(<BackgroundCard {...cardProps({ details: { task: task({ status: "exited", exitCode: 3 }) } })} />);
    expect(node("bg-exit")!.textContent).toBe("exit 3");
    expect(node("bg-exit")!.className).toContain("text-destructive");
  });

  test("details 形状不合法时不崩：没有任务记录就只剩命令（调用还在飞才画运行中）", () => {
    render(<BackgroundCard {...cardProps({ details: { task: { taskId: 7 } } })} />);
    expect(node("bg-command")!.textContent).toBe("$ bun run dev");
    expect(node("bg-status")).toBeNull();
  });

  test("展开：预览终端按偏移接力拉输出、字节流式解码（多字节字符被切断不坏），结束后追平即停", async () => {
    const bridge = await mountBridge();
    render(<BackgroundCard {...cardProps({ details: { task: task({ status: "exited", exitCode: 0 }) } })} />);
    act(() => fireEvent.click(node("bg-toggle")!));
    await act(async () => { await tick(); });
    expect(node("bg-terminal")).not.toBeNull();
    // 第一拍从 0 读到「你」的前两个字节（多字节字符被切断），第二拍接着读余下的，
    // 第三拍追平（空块）——结束后追平即停
    const whole = Buffer.from("你好\n", "utf8");
    const answered = new Set<number>();
    for (let round = 0; round < 60 && (FakeTerminal.instances[0]?.writes ?? []).join("").length < 4; round += 1) {
      const pendingRead = sent(bridge, "_zu/tasks/read").map((m) => m.offset as number).find((offset) => !answered.has(offset));
      if (pendingRead !== undefined) {
        answered.add(pendingRead);
        const bytes = pendingRead === 0 ? whole.subarray(0, 2) : pendingRead === 2 ? whole.subarray(2) : Buffer.alloc(0);
        respond(bridge, "_zu/tasks/read", {
          taskId: "bg-1", status: "exited", size: whole.length, chunk: bytes.toString("base64"),
          nextOffset: pendingRead + bytes.length, exitCode: 0, truncated: false,
        });
      }
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 8)); });
    }
    const terminal = FakeTerminal.instances[0];
    if (!terminal) {
      // 诊断：终端没建出来时看清是卡在哪一步
      const failed = node("bg-terminal-failed")?.textContent ?? null;
      throw new Error(`终端没有建出来：failed=${failed} reads=${JSON.stringify(sent(bridge, "_zu/tasks/read").map((m) => m.offset))} answered=${[...answered]}`);
    }
    expect(terminal.writes.join("")).toBe("你好\n");
    // 只读：没有键盘输入、不画光标
    expect(terminal.options.disableStdin).toBe(true);
    // 结束的任务追平后不再拉
    const settled = sent(bridge, "_zu/tasks/read").length;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(sent(bridge, "_zu/tasks/read").length).toBe(settled);
    // 预览下面的一行：任务 id 与打开输出文件
    expect(node("bg-task-id")!.textContent).toBe("bg-1");
    expect(node("bg-open-log")).not.toBeNull();
    expect(node("bg-truncated")).toBeNull();
  }, 10_000);

  test("注册表：background_bash 声明 always；bash 只在 details.task 形状合法时条件走卡", () => {
    expect(toolCardAlways("background_bash")).toBe(true);
    expect(toolCardFor("background_bash")).toBe(BackgroundCard);
    expect(toolCardFor("bash")).toBe(BackgroundCard);
    expect(toolCardAlways("bash")).toBe(false);
    // 自动转后台的 bash 结果 → 走后台卡
    expect(toolCardShown("bash", cardProps({ name: "bash", details: { task: task() } }))).toBe(true);
    // 普通前台 bash 结果（只有截断事实）或还没 details → 落回通用工具行
    expect(toolCardShown("bash", cardProps({ name: "bash", details: { truncation: { truncated: true } } }))).toBe(false);
    expect(toolCardShown("bash", cardProps({ name: "bash", details: undefined }))).toBe(false);
  });

  test("自动转后台的 bash 结果：同一张卡按 bash 命令与 tasks 记录渲染（运行中/停止钮）", () => {
    render(<BackgroundCard {...cardProps({ name: "bash", details: { task: task() } })} />);
    expect(node("bg-command")!.textContent).toBe("$ bun run dev");
    expect(node("bg-status")!.getAttribute("data-status")).toBe("running");
    expect(node("bg-stop")).not.toBeNull();
  });
});

describe("任务清单（store）", () => {
  test("zu.task 条目到达即就地更新清单，并重拉 _zu/tasks/list 对账", async () => {
    const bridge = await mountBridge();
    // 会话装载时先 list 一次（这里还没有任务）
    act(() => respond(bridge, "_zu/tasks/list", { tasks: [] }));
    await act(async () => { await tick(); });
    expect(tasksFor(SESSION)?.tasks).toEqual([]);
    act(() => pushTaskEntry(bridge, "started", task()));
    await act(async () => { await tick(); });
    // 条目自带记录：清单在重拉的应答之前就已经有这条运行
    expect(tasksFor(SESSION)?.tasks.map((t) => [t.taskId, t.status])).toEqual([["bg-1", "running"]]);
    expect(sent(bridge, "_zu/tasks/list")).toHaveLength(2);
    act(() => respond(bridge, "_zu/tasks/list", { tasks: [task({ status: "exited", exitCode: 0 }), task({ taskId: "bg-2", startedAt: 2000 })] }));
    await act(async () => { await tick(); });
    // 最近的在前（按起跑时间）
    expect(tasksFor(SESSION)?.tasks.map((t) => t.taskId)).toEqual(["bg-2", "bg-1"]);
  });

  test("形状不对的条目记录被丢弃（只重拉）；readTaskOutput 回原始块，失败回 null", async () => {
    const bridge = await mountBridge();
    act(() => respond(bridge, "_zu/tasks/list", { tasks: [] }));
    await act(async () => { await tick(); });
    act(() => pushTaskEntry(bridge, "started", { nope: true } as unknown as ZuBackgroundTask));
    await act(async () => { await tick(); });
    // 坏记录被丢弃：清单没有被它污染，只多了一次重拉
    expect(tasksFor(SESSION)?.tasks).toEqual([]);
    expect(sent(bridge, "_zu/tasks/list")).toHaveLength(2);
    act(() => respond(bridge, "_zu/tasks/list", { tasks: [] }));
    await act(async () => { await tick(); });

    const { readTaskOutput } = await import("@/store/sessions");
    let pending!: Promise<unknown>;
    act(() => {
      pending = readTaskOutput(SESSION, "bg-1", 5, 1024);
    });
    await act(async () => { await tick(); });
    expect(sent(bridge, "_zu/tasks/read").at(-1)).toMatchObject({ taskId: "bg-1", offset: 5, maxBytes: 1024 });
    act(() => respond(bridge, "_zu/tasks/read", { taskId: "bg-1", status: "running", size: 9, chunk: "AAE=", nextOffset: 2, exitCode: null, truncated: false }));
    expect(await pending).toMatchObject({ chunk: "AAE=", nextOffset: 2, size: 9 });
    // 失败应答：回 null（这一拍没读到）
    act(() => {
      pending = readTaskOutput(SESSION, "bg-1", 2);
    });
    await act(async () => { await tick(); });
    const command = sent(bridge, "_zu/tasks/read").at(-1)!;
    bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: "_zu/tasks/read", success: false, error: "unknown task: bg-1" }));
    expect(await pending).toBeNull();
    expect(sessionTasks.value[SESSION]?.tasks).toEqual([]);
  });
});

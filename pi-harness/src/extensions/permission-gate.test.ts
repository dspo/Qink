/**
 * 审批门：三选项、按工具记住「始终允许」、fail-closed，以及经 runtime 的界面
 * 通道走一遍 select 请求/应答。选项文案与页面 ApprovalCard 的顺序约定对齐。
 */

import { describe, expect, test } from "bun:test";
import type { AgentSession, ExtensionUIContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { PiSessionRuntime } from "../runtime";
import {
  APPROVAL_ALLOW_ALWAYS,
  APPROVAL_ALLOW_ONCE,
  APPROVAL_OPTIONS,
  APPROVAL_REJECT,
  PermissionGate,
  describeToolCall,
} from "./permission-gate";

type Handler = (
  event: ToolCallEvent,
  ctx: { ui: Pick<ExtensionUIContext, "select"> },
) => Promise<ToolCallEventResult | void>;

/** 在捕获桩上装门，取出 tool_call 处理器。 */
function install(gate: PermissionGate): Handler {
  let handler: Handler | undefined;
  gate.extension()({
    on: (event: string, fn: Handler) => {
      if (event === "tool_call") handler = fn;
      return () => {};
    },
  } as never);
  if (!handler) throw new Error("tool_call handler not registered");
  return handler;
}

function eventOf(toolName: string, input: unknown = {}): ToolCallEvent {
  return { type: "tool_call", toolCallId: "tc", toolName, input } as ToolCallEvent;
}

/** 按脚本回答 select 的假界面。 */
function scriptedUi(answers: Array<string | undefined | Error>) {
  const asks: Array<{ title: string; options: string[] }> = [];
  let i = 0;
  return {
    asks,
    ui: {
      select: async (title: string, options: string[]) => {
        asks.push({ title, options });
        const answer = answers[i++];
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  };
}

describe("PermissionGate", () => {
  test("只读白名单不开卡：read / ask_user_question / visualize / todo_*", async () => {
    const gate = new PermissionGate();
    const handler = install(gate);
    const scripted = scriptedUi([]);
    for (const tool of ["read", "ls", "grep", "ask_user_question", "visualize", "todo_list", "todo_write"]) {
      expect(await handler(eventOf(tool), { ui: scripted.ui })).toBeUndefined();
    }
    expect(scripted.asks).toHaveLength(0);
  });

  test("危险工具出现三选项审批卡，标题引用最显著的参数", async () => {
    const gate = new PermissionGate();
    const handler = install(gate);
    const scripted = scriptedUi([APPROVAL_ALLOW_ONCE]);
    const result = await handler(eventOf("bash", { command: "rm -rf build" }), { ui: scripted.ui });
    expect(result).toBeUndefined();
    expect(scripted.asks).toEqual([
      { title: "bash rm -rf build", options: [APPROVAL_ALLOW_ONCE, APPROVAL_ALLOW_ALWAYS, APPROVAL_REJECT] },
    ]);
    // 顺序就是前端的约定：首项主操作、末项破坏性操作。
    expect([...APPROVAL_OPTIONS]).toEqual(["Allow once", "Always allow", "Reject"]);
    expect(APPROVAL_REJECT).toBe("Reject");
  });

  test("「允许一次」不记忆：下一次仍要问", async () => {
    const gate = new PermissionGate();
    const handler = install(gate);
    const scripted = scriptedUi([APPROVAL_ALLOW_ONCE, APPROVAL_ALLOW_ONCE]);
    await handler(eventOf("write", { path: "/tmp/a" }), { ui: scripted.ui });
    await handler(eventOf("write", { path: "/tmp/b" }), { ui: scripted.ui });
    expect(scripted.asks).toHaveLength(2);
    expect(gate.isAlwaysAllowed("write")).toBe(false);
  });

  test("「始终允许」按工具记忆，只在本会话内生效", async () => {
    const gate = new PermissionGate();
    const handler = install(gate);
    const scripted = scriptedUi([APPROVAL_ALLOW_ALWAYS]);
    expect(await handler(eventOf("bash", { command: "ls" }), { ui: scripted.ui })).toBeUndefined();
    expect(gate.isAlwaysAllowed("bash")).toBe(true);
    // 同名工具不再问，别的工具仍问。
    expect(await handler(eventOf("bash", { command: "pwd" }), { ui: scripted.ui })).toBeUndefined();
    expect(scripted.asks).toHaveLength(1);
    scripted.ui.select = async (title: string, options: string[]) => {
      scripted.asks.push({ title, options });
      return APPROVAL_REJECT;
    };
    expect(await handler(eventOf("write", { path: "/tmp/a" }), { ui: scripted.ui })).toEqual({
      block: true,
      reason: "rejected by the user",
    });
    // 另一个会话的门没有记忆：记忆不是全局的。
    expect(new PermissionGate().isAlwaysAllowed("bash")).toBe(false);
  });

  test("拒绝、取消、异常与未知选项一律 fail-closed", async () => {
    const gate = new PermissionGate();
    const handler = install(gate);
    const scripted = scriptedUi([APPROVAL_REJECT, undefined, "Something else"]);
    expect(await handler(eventOf("bash"), { ui: scripted.ui })).toEqual({
      block: true,
      reason: "rejected by the user",
    });
    expect(await handler(eventOf("bash"), { ui: scripted.ui })).toEqual({
      block: true,
      reason: "the approval was cancelled",
    });
    const logged: string[] = [];
    const loggingGate = new PermissionGate((line) => logged.push(line));
    const failing = scriptedUi([new Error("boom")]);
    expect(await install(loggingGate)(eventOf("bash"), { ui: failing.ui })).toEqual({
      block: true,
      reason: "the approval request failed",
    });
    expect(logged.some((line) => line.includes("permission request failed"))).toBe(true);
    expect(await handler(eventOf("bash"), { ui: scripted.ui })).toEqual({
      block: true,
      reason: "rejected by the user",
    });
  });

  test("标题回退到工具名；多行参数只取首行", () => {
    expect(describeToolCall("bash", undefined)).toBe("bash");
    expect(describeToolCall("bash", { command: "echo a\necho b" })).toBe("bash echo a");
    expect(describeToolCall("bash", { command: " ".repeat(3) })).toBe("bash");
    expect(describeToolCall("bash", { command: "x".repeat(120) })).toHaveLength("bash ".length + 80);
  });
});

/** 只够 runtime 构造的最小假 session。 */
class FakeSession {
  subscribe(): () => void {
    return () => {};
  }
  dispose(): void {}
  get isIdle(): boolean {
    return true;
  }
}

describe("审批门经 runtime 界面通道（select 请求/应答）", () => {
  test("请求上线为 select，应答按值选；始终允许后不再问", async () => {
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(new FakeSession() as unknown as AgentSession, {
      id: "gate-1",
      cwd: "/tmp",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    const ui = (runtime as unknown as { uiContext: () => ExtensionUIContext }).uiContext();
    const gate = new PermissionGate();
    const handler = install(gate);
    let outcome = handler(eventOf("bash", { command: "make" }), { ui });
    // 界面请求已经写到线上，等 extension_ui_response 配对。
    expect(emitted).toHaveLength(1);
    const request = JSON.parse(emitted[0]!) as Record<string, unknown>;
    expect(request).toMatchObject({
      type: "extension_ui_request",
      method: "select",
      title: "bash make",
      options: [APPROVAL_ALLOW_ONCE, APPROVAL_ALLOW_ALWAYS, APPROVAL_REJECT],
    });
    runtime.handleLetter(
      JSON.stringify({ type: "extension_ui_response", id: request.id, value: APPROVAL_ALLOW_ALWAYS }),
    );
    expect(await outcome).toBeUndefined();
    expect(gate.isAlwaysAllowed("bash")).toBe(true);
    expect(await handler(eventOf("bash", { command: "make test" }), { ui })).toBeUndefined();
    expect(emitted).toHaveLength(1);
    runtime.dispose();
  });
});

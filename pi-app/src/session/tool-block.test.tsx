/**
 * 工具卡与思考块的组件测试：紧凑块的收拢/展开、页脚的状态/耗时/退出码、
 * edit 的红绿 diff、截断事实行；思考块流式展开、settled 折叠、开合切换。
 * 夹具照 Pi 1.5.0 的真实载荷形状（与脚本化后端的工具场景同源）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatView } from "./chat-view";
import { bindBridge, resetStore } from "../store/sessions";

const SESSION = "test-session";

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

function event(bridge: FakeSessionBridge, payload: Record<string, unknown>): void {
  bridge.pushLine(JSON.stringify(payload));
}

async function mount() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", {
    thinkingLevel: "off",
    isStreaming: false,
    isCompacting: false,
    steeringMode: "all",
    followUpMode: "all",
    sessionId: SESSION,
    autoCompactionEnabled: true,
    messageCount: 0,
    pendingMessageCount: 0,
  });
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  const page = render(<ChatView id={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

beforeEach(() => resetStore());
afterEach(() => cleanup());

describe("工具卡", () => {
  test("bash：收拢是命令首行；展开有 $ 命令与输出；页脚退出码与耗时", async () => {
    const { bridge, page } = await mount();
    act(() => {
      event(bridge, { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "echo build ok" } });
      event(bridge, {
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "build ok" }] },
        isError: false,
        durationMs: 1200,
      });
    });
    const card = page.queryByTestId("tool-call")!;
    expect(page.queryByTestId("tool-preview")!.textContent).toContain("$ echo build ok");
    expect(page.queryByTestId("tool-body")).toBeNull();
    // 页脚：勾 + 1.2s + exit 0
    expect(page.queryByTestId("tool-duration")!.textContent).toBe("1.2s");
    expect(page.queryByTestId("tool-exit")!.textContent).toBe("exit 0");
    act(() => fireEvent.click(page.queryByTestId("tool-toggle")!));
    expect(page.queryByTestId("tool-command")!.textContent).toBe("$ echo build ok");
    expect(page.queryByTestId("tool-full-output")!.textContent).toContain("build ok");
    // 再点收拢
    act(() => fireEvent.click(page.queryByTestId("tool-toggle")!));
    expect(page.queryByTestId("tool-body")).toBeNull();
    expect(card).not.toBeNull();
  });

  test("输出保换行：多行文本的 whiteSpace 是 pre-wrap（read/bash 同路）", async () => {
    const { bridge, page } = await mount();
    act(() => {
      event(bridge, { type: "tool_execution_start", toolCallId: "t0", toolName: "bash", args: { command: "cat f" } });
      event(bridge, {
        type: "tool_execution_end",
        toolCallId: "t0",
        toolName: "bash",
        result: { content: [{ type: "text", text: "第一行\n第二行\n  缩进保留" }] },
        isError: false,
        durationMs: 5,
      });
    });
    act(() => fireEvent.click(page.queryByTestId("tool-toggle")!));
    const output = page.queryByTestId("tool-full-output")!.querySelector("span") as HTMLElement;
    expect(output.style.whiteSpace).toBe("pre-wrap");
    expect(output.textContent).toBe("第一行\n第二行\n  缩进保留");
  });

  test("bash 非零退出：状态行不进正文，页脚 exit 3 带 destructive 色", async () => {
    const { bridge, page } = await mount();
    act(() => {
      event(bridge, { type: "tool_execution_start", toolCallId: "t2", toolName: "bash", args: { command: "exit 3" } });
      event(bridge, {
        type: "tool_execution_end",
        toolCallId: "t2",
        toolName: "bash",
        result: { content: [{ type: "text", text: "boom\n\nCommand exited with code 3" }] },
        isError: true,
        durationMs: 40,
      });
    });
    act(() => fireEvent.click(page.queryByTestId("tool-toggle")!));
    expect(page.queryByTestId("tool-full-output")!.textContent).toBe("boom");
    expect(page.queryByTestId("tool-exit")!.textContent).toBe("exit 3");
  });

  test("edit：diff 红绿行与 +/− 汇总；复制走 diff", async () => {
    const { bridge, page } = await mount();
    const patch = ["--- src/app.ts", "+++ src/app.ts", "@@ -1,3 +1,3 @@", " line 1", "-line 2", "+LINE 2", " line 3"].join("\n");
    act(() => {
      event(bridge, { type: "tool_execution_start", toolCallId: "t3", toolName: "edit", args: { path: "src/app.ts", edits: [] } });
      event(bridge, {
        type: "tool_execution_end",
        toolCallId: "t3",
        toolName: "edit",
        result: { content: [{ type: "text", text: "Successfully replaced 1 block(s)." }], details: { diff: "…", patch, firstChangedLine: 2 } },
        isError: false,
        durationMs: 10,
      });
    });
    act(() => fireEvent.click(page.queryByTestId("tool-toggle-edit")!));
    const diff = page.queryByTestId("tool-diff")!;
    expect(diff.textContent).toContain("-line 2");
    expect(diff.textContent).toContain("+LINE 2");
    expect(page.queryByTestId("tool-diff-summary")!.textContent).toContain("+1");
    expect(page.queryByTestId("tool-diff-summary")!.textContent).toContain("−1");
    expect(page.queryByTestId("tool-copy-diff")).not.toBeNull();
  });

  test("纯删除的 edit 卡：汇总不报凭空 +1，diff 没有空绿行（评审必修 1）", async () => {
    const { bridge, page } = await mount();
    const patch = ["--- a.ts", "+++ a.ts", "@@ -1,3 +1,0 @@", "-a", "-b", "-c"].join("\n");
    act(() => {
      event(bridge, { type: "tool_execution_start", toolCallId: "td", toolName: "edit", args: { path: "a.ts", edits: [] } });
      event(bridge, {
        type: "tool_execution_end",
        toolCallId: "td",
        toolName: "edit",
        result: { content: [{ type: "text", text: "ok" }], details: { patch } },
        isError: false,
        durationMs: 5,
      });
    });
    act(() => fireEvent.click(page.queryByTestId("tool-toggle-edit")!));
    const summary = page.queryByTestId("tool-diff-summary")!.textContent ?? "";
    expect(summary).toContain("+0");
    expect(summary).toContain("−3");
    expect(summary).not.toContain("+1");
    const diff = page.queryByTestId("tool-diff")!.textContent ?? "";
    expect(diff).not.toContain("+");
    expect(diff).toContain("-a");
  });

  test("截断事实行：总行数点名（打开完整输出依赖外壳通道，不画）", async () => {
    const { bridge, page } = await mount();
    act(() => {
      event(bridge, { type: "tool_execution_start", toolCallId: "t4", toolName: "bash", args: { command: "cat log" } });
      event(bridge, {
        type: "tool_execution_end",
        toolCallId: "t4",
        toolName: "bash",
        result: {
          content: [{ type: "text", text: "…\n\n[Showing lines 601-2600 of 2600. Full output: /tmp/x.log]" }],
          details: { truncation: { truncated: true, totalLines: 2600 }, fullOutputPath: "/tmp/x.log" },
        },
        isError: false,
        durationMs: 5,
      });
    });
    expect(page.queryByTestId("tool-total-lines")!.textContent).toContain("2600");
    expect(page.queryByTestId("tool-open-full")).toBeNull();
  });

  test("执行中：Braille spinner 在页脚", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "tool_execution_start", toolCallId: "t5", toolName: "bash", args: { command: "sleep 1" } }));
    expect(page.queryByTestId("tool-running")).not.toBeNull();
  });
});

describe("思考块", () => {
  function pushThinking(bridge: FakeSessionBridge, text: string) {
    act(() => {
      event(bridge, { type: "agent_start" });
      event(bridge, { type: "message_start", message: { role: "assistant", content: [] } });
      event(bridge, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: text } });
    });
  }

  test("流式默认展开：首行触发条加其余行；行内 code 是 mono span", async () => {
    const { bridge, page } = await mount();
    pushThinking(bridge, "先想一想\n再看 `code` 段");
    expect(page.queryByTestId("thinking")).not.toBeNull();
    expect(page.queryByTestId("thinking-body")!.textContent).toContain("再看");
  });

  test("思考正文走 markdown：行内 code 成 code 元素、列表成列表、换行保留", async () => {
    const { bridge, page } = await mount();
    pushThinking(bridge, "先想一想\n再看 `code` 段\n- 列表项");
    const body = page.queryByTestId("thinking-body")!;
    expect(body.querySelector("code")).not.toBeNull();
    expect(body.querySelector("li")).not.toBeNull();
    expect(body.textContent).toContain("列表项");
  });

  test("思考行内代码与斜体基调协调：同字号、斜体、regular，无芯片 chrome（不撑破行高）", async () => {
    const { bridge, page } = await mount();
    pushThinking(bridge, "先想一想\n再看 `code` 段");
    const code = page.queryByTestId("thinking-body")!.querySelector("code") as HTMLElement;
    // happy-dom 的 CSSStyleDeclaration 会丢部分值，断言 style 属性串本身
    const style = code.getAttribute("style") ?? "";
    expect(style).toContain("font-style:italic");
    expect(style).toContain("font-weight:var(--font-weight-regular)");
    expect(style).toContain("font-size:1em");
    expect(style).toContain("border-width:0px");
    expect(style).toContain("background-color:transparent");
    expect(style).toContain("padding:0px");
  });

  test("settled 默认折叠；点触发条展开（message_end 即定稿，无条目）", async () => {
    const { bridge, page } = await mount();
    pushThinking(bridge, "第一行\n第二行");
    act(() => {
      // 真实协议：常规助手消息不带 entry_appended，message_end 直接定稿
      event(bridge, { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "第一行\n第二行" }], stopReason: "stop", timestamp: 1764200000000 } });
      event(bridge, { type: "agent_settled", aborted: false });
    });
    expect(page.queryByTestId("thinking-body")).toBeNull();
    const toggle = page.queryByTestId("thinking-toggle-assistant:1764200000000")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => fireEvent.click(toggle));
    expect(page.queryByTestId("thinking-body")!.textContent).toContain("第二行");
  });
});

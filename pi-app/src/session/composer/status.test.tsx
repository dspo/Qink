/**
 * composer 安静小行（status.tsx）的组件级测试：无模型行（重试回调）、等待行
 * （待答计数合并 ask 与挂起的界面请求、跳转只在有 ask 卡时出现）、图片提示、
 * 扩展状态行与工作指示的形状。ChatComposer 装配下的集成行为（setStatus/
 * setWidget 事件驱动、等待行的出现与退场）在 composer.test.tsx。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../../bridge/fake";
import { ImageNotice, NoModelRow, StatusLine, WaitingRow, WidgetBlock } from "./status";
import { bindBridge, resetStore } from "@/store/sessions";
import { askJumpSeq } from "@/store/ask-drafts";
import { setLocale } from "@/ui/i18n";

const SESSION = "status-rows";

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

const STATE_DATA = {
  model: {
    id: "claude-x", name: "Claude X", api: "anthropic-messages", provider: "anthropic",
    baseUrl: "https://example.invalid", input: ["text"], cost: {}, contextWindow: 200000, maxTokens: 8192, reasoning: true,
  },
  thinkingLevel: "medium", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all",
  sessionId: SESSION, autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
};

/** 绑好假桥再渲染（WaitingRow 读 views 与 pendingUi） */
async function mountWaiting() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  const page = render(<WaitingRow sessionId={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

function askAnnounce(toolCallId: string): Record<string, unknown> {
  return {
    type: "entry_appended",
    entry: {
      type: "custom", id: `ask-${toolCallId}`, parentId: null, timestamp: "2026-11-30T00:00:01.000Z",
      customType: "zu.ask",
      data: { toolCallId, args: { questions: [{ question: "?", header: "h", multiSelect: false, options: [{ label: "a", description: "d" }] }] } },
    },
  };
}

beforeEach(() => {
  setLocale("zh-CN");
  resetStore();
});
afterEach(() => cleanup());

describe("NoModelRow 无模型行", () => {
  test("点名行带重试；点击触发重试回调", () => {
    let retries = 0;
    const page = render(<NoModelRow onRetry={() => (retries += 1)} />);
    expect(page.queryByTestId("session-no-model")).not.toBeNull();
    expect(page.queryByTestId("session-no-model")!.textContent).toContain("没有可用的模型");
    act(() => fireEvent.click(page.queryByTestId("session-no-model-retry")!));
    expect(retries).toBe(1);
  });
});

describe("WaitingRow 等待行", () => {
  test("ask 待答：计数与跳转按钮都在；点击递增跳转意图", async () => {
    const { bridge, page } = await mountWaiting();
    act(() => event(bridge, askAnnounce("tc-s1")));
    expect(page.queryByTestId("session-waiting-count")!.textContent).toBe("待答 1");
    const before = askJumpSeq.value;
    act(() => fireEvent.click(page.queryByTestId("session-waiting-jump")!));
    expect(askJumpSeq.value).toBe(before + 1);
  });

  test("挂起的界面请求同样给跳转按钮（扩展请求卡也住在转录末尾）", async () => {
    const { bridge, page } = await mountWaiting();
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-s-only", method: "confirm", title: "确认？" }));
    expect(page.queryByTestId("session-waiting-count")!.textContent).toBe("待答 1");
    expect(page.queryByTestId("session-waiting-jump")).not.toBeNull();
    // 再挂一个：计数合并
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-s-two", method: "confirm", title: "确认？" }));
    expect(page.queryByTestId("session-waiting-count")!.textContent).toBe("待答 2");
  });
});

describe("其余安静小行", () => {
  test("ImageNotice 画文案", () => {
    const page = render(<ImageNotice text="当前模型不接受图片。" />);
    expect(page.queryByTestId("session-image-notice")!.textContent).toBe("当前模型不接受图片。");
  });

  test("StatusLine 画连接好的文案", () => {
    const page = render(<StatusLine text="Thinking… · bash" />);
    expect(page.queryByTestId("session-status")!.textContent).toBe("Thinking… · bash");
  });

  test("WidgetBlock 逐行画工作指示", () => {
    const page = render(<WidgetBlock testID="session-widget-plan" lines={["step 1", "step 2"]} />);
    const block = page.queryByTestId("session-widget-plan")!;
    expect(block.textContent).toContain("step 1");
    expect(block.textContent).toContain("step 2");
    expect(block.querySelectorAll("span")).toHaveLength(2);
  });
});

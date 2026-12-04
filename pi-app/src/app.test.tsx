/**
 * 会话页骨架的组件测试：桥绑定的主题写进 <html data-theme>、加载态、
 * interrupted 错误态带重试、bridge-error 面、转录与 composer 的占位钩子。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "./bridge/fake";
import { PiSessionPage } from "./app";
import { bindBridge, bridgeError, dark, resetStore, viewFor } from "./store/sessions";

const SESSION = "11111111-2222-3333-4444-555555555555";

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 回注一条成功应答给 bridge 上最早发出的指定命令 */
function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

const STATE_DATA = {
  model: {
    id: "claude-x",
    name: "Claude X",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://example.invalid",
    input: ["text"],
    cost: {},
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: true,
  },
  thinkingLevel: "medium",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "all",
  followUpMode: "all",
  sessionFile: "/home/x/.pi/sessions/abc.jsonl",
  sessionId: SESSION,
  sessionName: "测试会话",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};

beforeEach(() => {
  resetStore();
});
afterEach(() => cleanup());

describe("会话页骨架", () => {
  test("绑定即把桥的 dark 写进 <html data-theme>，切换跟随", () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bridge.dark = true;
    bindBridge(bridge);
    const view = render(<PiSessionPage />);
    expect(document.documentElement.dataset.theme).toBe("dark");
    bridge.dark = false;
    bridge.emitDarkChanged();
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(view.queryByTestId("session-page")).not.toBeNull();
    expect(dark.value).toBe(false);
  });

  test("快照在途画加载面；快照好了画转录与 composer 的占位钩子", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const view = render(<PiSessionPage />);
    expect(view.queryByTestId("session-loading")).not.toBeNull();
    await act(async () => {
      respond(bridge, "get_state", STATE_DATA);
      respond(bridge, "get_entries", { entries: [], leafId: null });
      await tick();
    });
    expect(view.queryByTestId("session-loading")).toBeNull();
    expect(view.queryByTestId("transcript")).not.toBeNull();
    expect(view.queryByTestId("composer")).not.toBeNull();
    expect(viewFor(SESSION)!.loaded).toBe(true);
  });

  test("会话建立失败（interrupted）画 session-error 带重试", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const view = render(<PiSessionPage />);
    await act(async () => {
      bridge.emitOpenFailed("端口不可用");
      await tick();
    });
    const face = view.queryByTestId("session-error");
    expect(face).not.toBeNull();
    expect(face?.textContent).toContain("端口不可用");
    expect(view.queryByTestId("session-retry")).not.toBeNull();
  });

  test("桥连不上画 bridge-error（不在 Qt 宿主里等）", () => {
    bridgeError.value = "没有 qwebchannel";
    const view = render(<PiSessionPage />);
    expect(view.queryByTestId("bridge-error")).not.toBeNull();
    expect(view.queryByTestId("bridge-error")?.textContent).toContain("没有 qwebchannel");
  });
});

/** 跨 sheet 注意力 toast（issue_14）：宿主提醒 → 页面根 ToastHost 弹
 * 「会话 X 待你回答」；点击动作经 shell.focusSession（无宿主时降级留日志）。
 * 「聚焦 sheet 不弹」的裁决在宿主侧（PiSessionSheet.visibleActive），页面
 * 只画递来的提醒——这里断言的是递到即弹、点击即回去 */
describe("跨 sheet 注意力 toast（issue_14）", () => {
  test("宿主提醒 → toast 带会话名与动作；点击走 focusSession（无宿主降级留日志）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const page = render(<PiSessionPage />);
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("toast")).toBeNull();
    const infos: unknown[][] = [];
    const realInfo = console.info;
    console.info = ((...args: unknown[]) => {
      infos.push(args);
    }) as typeof console.info;
    try {
      act(() => bridge.emitAttentionRequested("other-uuid", "研究会话"));
      await act(async () => {
        await tick();
      });
      const toast = page.queryByTestId("toast")!;
      expect(toast).not.toBeNull();
      expect(toast.textContent).toContain("研究会话");
      expect(toast.textContent).toContain("待你回答");
      const action = page.queryByTestId("toast-action")!;
      expect(action).not.toBeNull();
      act(() => fireEvent.click(action));
      await act(async () => {
        await tick();
      });
      // 动作先于消失：toast 已撤，focusSession 的降级日志带会话 uuid
      expect(page.queryByTestId("toast")).toBeNull();
      expect(infos.some((args) => String(args[0]).includes("没有外壳通道") && args[1] === "other-uuid")).toBe(true);
    } finally {
      console.info = realInfo;
    }
  });
});

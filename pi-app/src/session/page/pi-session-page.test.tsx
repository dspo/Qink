/**
 * 生产入口 PiSessionPage 的组件测试：桥绑定的主题写进 <html data-theme>、加载态、
 * interrupted 错误态带重试、bridge-error 面。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { FakeSessionBridge } from "../../bridge/fake";
import { dismissToast } from "@/components/ui/toast";
import { PiSessionPage } from "./session-page";
import { bindBridge, bridgeError, dark, resetStore, viewFor } from "../../store/sessions";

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
afterEach(() => {
  // 吐司是模块级状态：上一条用例的 toast 不能漏到下一条
  dismissToast();
  cleanup();
});

describe("会话页生产入口", () => {
  test("绑定即把桥的 dark 写进 <html data-theme>，切换跟随", () => {
    const bridge = new FakeSessionBridge(SESSION);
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

  test("快照在途画加载面；快照好了画转录与 composer", async () => {
    const bridge = new FakeSessionBridge(SESSION);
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
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const view = render(<PiSessionPage />);
    await act(async () => {
      bridge.emitOpenFailed("端口不可用");
      await tick();
    });
    expect(view.getByTestId("session-error").textContent).toContain("端口不可用");
    expect(view.queryByTestId("session-retry")).not.toBeNull();
  });

  test("桥连不上画 bridge-error（不在 Qt 宿主里等）", () => {
    bridgeError.value = "不在 Qt 宿主里";
    const view = render(<PiSessionPage />);
    expect(view.getByTestId("bridge-error").textContent).toContain("不在 Qt 宿主里");
  });
});

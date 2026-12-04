/**
 * 暂存停靠组件测试：摘要/暂停徽标、展开收起、引导开关、删除、立即发送、清空、
 * 编辑移回（onEdit 回调）。经假桥绑定会话并用 store 动作真的造暂存条目。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { QueueSection } from "./composer/bars/queue";
import { bindBridge, queueMessage, resetStore, stagingFor } from "../store/sessions";
import { composerFor } from "../store/composer";
import type { RpcImageContent } from "@steer/pi-contracts";
import type { SelectionCommentItem } from "../store/selection-comments";

const SESSION = "dock-session";

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function mountDock() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  bridge.pushLine(JSON.stringify({ type: "agent_start" }));
  const page = render(<QueueSection sessionId={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

beforeEach(() => {
  resetStore();
  cleanup();
});

describe("QueueSection", () => {
  test("无暂存不渲染；有暂存出摘要与条目", async () => {
    const { page } = await mountDock();
    expect(page.queryByTestId("session-staging")).toBeNull();
    act(() => queueMessage("第一条"));
    expect(page.queryByTestId("session-staging")).not.toBeNull();
    expect(page.queryByTestId("session-staging-summary")!.textContent).toContain("1");
    const id = stagingFor(SESSION).entries[0]!.id;
    expect(page.queryByTestId(`session-staging-entry-${id}`)).not.toBeNull();
  });

  test("引导开关切换条目 steer 标志（accent 态）", async () => {
    const { page } = await mountDock();
    act(() => queueMessage("可引导"));
    const id = stagingFor(SESSION).entries[0]!.id;
    const toggle = page.queryByTestId(`session-staging-steer-${id}`)!;
    act(() => fireEvent.click(toggle));
    expect(stagingFor(SESSION).entries[0].steer).toBe(true);
  });

  test("删除按钮移除条目", async () => {
    const { page } = await mountDock();
    act(() => queueMessage("要删"));
    const id = stagingFor(SESSION).entries[0]!.id;
    act(() => fireEvent.click(page.queryByTestId(`session-staging-remove-${id}`)!));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("编辑移回：store→store 追加草稿与回挂图片（原 onEdit ref 链已删）", async () => {
    const { page } = await mountDock();
    act(() => queueMessage("要编辑", [{ type: "image", data: "QUJD", mimeType: "image/png" }]));
    const id = stagingFor(SESSION).entries[0]!.id;
    act(() => fireEvent.click(page.queryByTestId(`session-staging-edit-${id}`)!));
    const composer = composerFor(SESSION);
    expect(composer.draft).toBe("要编辑");
    expect(composer.attachments).toHaveLength(1);
    const restored = composer.attachments[0]!;
    expect(restored.status).toBe("ready");
    if (restored.status === "ready") expect(restored.image.data).toBe("QUJD");
    expect(composer.focusSeq).toBeGreaterThan(0);
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("清空按钮清掉全部暂存", async () => {
    const { page } = await mountDock();
    act(() => queueMessage("甲"));
    act(() => queueMessage("乙"));
    act(() => fireEvent.click(page.queryByTestId("session-staging-clear")!));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("摘要点击收起/展开条目", async () => {
    const { page } = await mountDock();
    act(() => queueMessage("收起测试"));
    const id = stagingFor(SESSION).entries[0]!.id;
    expect(page.queryByTestId(`session-staging-entry-${id}`)).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("session-staging-summary")!));
    expect(page.queryByTestId(`session-staging-entry-${id}`)).toBeNull();
  });

  test("M2 纯图片条目有图片指示（非空白行），引导按钮禁用", async () => {
    const { page } = await mountDock();
    act(() => queueMessage("", [{ type: "image", data: "QUJD", mimeType: "image/png" }]));
    const id = stagingFor(SESSION).entries[0]!.id;
    expect(page.queryByTestId(`session-staging-images-${id}`)).not.toBeNull();
    const steer = page.queryByTestId(`session-staging-steer-${id}`)!;
    expect(steer.getAttribute("aria-disabled")).toBe("true");
    // 点禁用的引导按钮无效（仍排队）
    act(() => fireEvent.click(steer));
    expect(stagingFor(SESSION).entries[0].steer).toBe(false);
  });

  test("quotes-only 条目：批注指示可见（非空白行），引导按钮可用（wire 非空）", async () => {
    const { page } = await mountDock();
    const quotes: SelectionCommentItem[] = [{ id: "sel:1", messageId: "m1", text: "被选原文", comment: "这里要改" }];
    act(() => queueMessage("", [], quotes));
    const id = stagingFor(SESSION).entries[0]!.id;
    const indicator = page.queryByTestId(`session-staging-quotes-${id}`)!;
    expect(indicator.textContent).toContain("被选原文");
    expect(indicator.textContent).toContain("这里要改");
    const steer = page.queryByTestId(`session-staging-steer-${id}`)!;
    expect(steer.getAttribute("aria-disabled")).toBeNull();
    act(() => fireEvent.click(steer));
    expect(stagingFor(SESSION).entries[0].steer).toBe(true);
  });
});

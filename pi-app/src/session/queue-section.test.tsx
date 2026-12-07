/**
 * 暂存停靠组件测试：摘要/暂停徽标、展开收起、引导开关、删除、立即发送、清空、
 * 编辑移回（onEdit 回调）、条目文本单行省略（issue_11：clamp 契约、tooltip 全文、
 * 缩略行现状）。经假桥绑定会话并用 store 动作真的造暂存条目。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { QueueSection } from "./composer/bars/queue";
import { bindBridge, queueMessage, resetStore, stagingFor } from "../store/sessions";
import { composerFor } from "../store/composer";
import { K, t } from "../ui/i18n";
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

  test("issue_11 排队条目文本单行省略：clamp 契约（overflow hidden、无 pre-wrap），全文不预处理", async () => {
    const { page } = await mountDock();
    const full = "第一行很长很长很长很长很长\n第二行也很长很长很长\n第三行收尾";
    act(() => queueMessage(full));
    const id = stagingFor(SESSION).entries[0]!.id;
    const container = page.queryByTestId(`session-staging-text-${id}`)!;
    const span = container.firstElementChild as HTMLElement;
    expect(span.tagName).toBe("SPAN");
    // happy-dom 丢不认识的 -webkit-* 值（ui.test 同款口径）：断言截断的可见行为
    // overflow，line-clamp=1 本身在浏览器侧生效；pre-wrap 已移除（换行折叠为空格观感）
    expect(span.style.overflow).toBe("hidden");
    expect(span.style.whiteSpace).not.toBe("pre-wrap");
    expect(span.textContent).toBe(full);
  });

  test("issue_11 tooltip 挂全文、编辑提示移 aria-label；点击文本进编辑见全文", async () => {
    const { page } = await mountDock();
    const full = "多行全文第一行\n第二行收尾";
    act(() => queueMessage(full));
    const id = stagingFor(SESSION).entries[0]!.id;
    const container = page.queryByTestId(`session-staging-text-${id}`)!;
    expect(container.getAttribute("title")).toBe(full);
    expect(container.getAttribute("aria-label")).toBe(t(K.session.stagingEdit));
    act(() => fireEvent.click(container));
    expect(composerFor(SESSION).draft).toBe(full);
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("issue_11 待引导态同治：转引导后条目仍单行省略、tooltip 全文", async () => {
    const { page } = await mountDock();
    const full = "引导条目全文\n换行第二行";
    act(() => queueMessage(full));
    const id = stagingFor(SESSION).entries[0]!.id;
    act(() => fireEvent.click(page.queryByTestId(`session-staging-steer-${id}`)!));
    expect(stagingFor(SESSION).entries[0].steer).toBe(true);
    const container = page.queryByTestId(`session-staging-text-${id}`)!;
    const span = container.firstElementChild as HTMLElement;
    expect(span.style.overflow).toBe("hidden");
    expect(span.style.whiteSpace).not.toBe("pre-wrap");
    expect(span.textContent).toBe(full);
    expect(container.getAttribute("title")).toBe(full);
  });

  test("issue_11 文本+图片缩略行现状不变：文本下方 32×32 缩略图；纯图片无文本 span", async () => {
    const { page } = await mountDock();
    act(() => queueMessage("带图消息", [{ type: "image", data: "QUJD", mimeType: "image/png" }]));
    const id = stagingFor(SESSION).entries[0]!.id;
    const container = page.queryByTestId(`session-staging-text-${id}`)!;
    const span = container.firstElementChild as HTMLElement;
    expect(span.style.overflow).toBe("hidden");
    const images = page.queryByTestId(`session-staging-images-${id}`)!;
    // 缩略行接在文本下方（文本 span 是缩略行的前一个兄弟），尺寸现状 32×32
    expect(images.previousElementSibling).toBe(span);
    const img = images.querySelector("img") as HTMLImageElement;
    expect(img.style.width).toBe("32px");
    expect(img.style.height).toBe("32px");
    // 纯图片条目：无文本 span，缩略行仍在
    act(() => queueMessage("", [{ type: "image", data: "QUJD", mimeType: "image/png" }]));
    const id2 = stagingFor(SESSION).entries[1]!.id;
    const container2 = page.queryByTestId(`session-staging-text-${id2}`)!;
    expect(container2.querySelector("span")).toBeNull();
    expect(page.queryByTestId(`session-staging-images-${id2}`)).not.toBeNull();
  });

  test("issue_11 立即发送不受影响：运行中点 bolt 条目退休并发出打断命令", async () => {
    const { bridge, page } = await mountDock();
    act(() => queueMessage("立即发"));
    const id = stagingFor(SESSION).entries[0]!.id;
    act(() => fireEvent.click(page.queryByTestId(`session-staging-now-${id}`)!));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    // 运行中（agent_start 已推）：立即发送走 _zu/interrupt 打断道，全文上桥
    const interrupt = bridge.sent.findLast((line) => JSON.parse(line).type === "_zu/interrupt");
    expect(interrupt).toBeTruthy();
    expect(JSON.parse(interrupt!).message).toBe("立即发");
  });
});

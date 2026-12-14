/**
 * 暂存行组件测试（v2）：逐行堆放、恒可见、不折叠（设计规格 §9.4，W5 定稿）。
 * 移植 v1 的 session/queue-section.test.tsx 的可移植意图（标题计数、暂停徽标、
 * 引导开关及其禁用规则、编辑移回、立即发送、移除、清空、单行省略、图片缩略、
 * 冻结批注、tooltip 全文），外加 v2 新表面：道别圆点、入列回执（闪光 + 滚入
 * 可视盒）。经假桥绑定会话并用 store 动作真的造暂存条目（queueMessage /
 * steerMessage 的口径照 store/sessions.test）。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../../bridge/fake";
import { StagingRows } from "./staging";
import { bindBridge, queueMessage, resetStore, stagingFor, stop } from "../../store/sessions";
import { composerFor } from "../../store/composer";
import { K, t } from "../../ui/i18n";
import type { RpcImageContent } from "@steer/pi-contracts";
import type { SelectionCommentItem } from "../../store/selection-comments";

// 本组件消费 Base UI 的 Button；happy-dom 下动画 promise 永不完成，关掉
(globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean }).BASE_UI_ANIMATIONS_DISABLED = true;

const SESSION = "staging-rows";
const IMAGE: RpcImageContent = { type: "image", data: "QUJD", mimeType: "image/png" };

const QUOTES: SelectionCommentItem[] = [{ id: "sel:1", messageId: "m1", text: "被选原文", comment: "这里要改" }];

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function mountStaging() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  // 运行中才排队（空闲直发）：与 v1 queue-section.test 同款 agent_start
  bridge.pushLine(JSON.stringify({ type: "agent_start" }));
  const page = render(<StagingRows sessionId={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

beforeEach(() => {
  resetStore();
  cleanup();
});

describe("StagingRows", () => {
  test("无暂存渲染 null；有暂存出容器、小标题计数与条目行", async () => {
    const { page } = await mountStaging();
    expect(page.queryByTestId("session-staging")).toBeNull();
    act(() => queueMessage("第一条"));
    expect(page.queryByTestId("session-staging")).not.toBeNull();
    const head = page.queryByTestId("session-staging-head")!;
    expect(head.textContent).toContain("1");
    expect(head.textContent).toContain(t(K.session.staging, { count: 1 }).slice(0, 2));
    const id = stagingFor(SESSION).entries[0]!.id;
    expect(page.queryByTestId(`session-staging-entry-${id}`)).not.toBeNull();
    // 条目无上限：再排一条出两行
    act(() => queueMessage("第二条"));
    expect(page.getAllByTestId(/^session-staging-entry-/)).toHaveLength(2);
  });

  test("恒可见不折叠：没有摘要行开关，行不藏在任何展开体里", async () => {
    const { page } = await mountStaging();
    act(() => queueMessage("一直在"));
    const id = stagingFor(SESSION).entries[0]!.id;
    // v1 的折叠摘要行退役；条目行直接可见
    expect(page.queryByTestId("session-staging-summary")).toBeNull();
    expect(page.queryByTestId(`session-staging-entry-${id}`)).not.toBeNull();
  });

  test("暂停徽标：手动停止后出现，再入队（重新参与）后消失", async () => {
    const { page } = await mountStaging();
    act(() => queueMessage("暂停后保留"));
    expect(page.queryByTestId("session-staging-paused")).toBeNull();
    act(() => {
      void stop();
    });
    expect(stagingFor(SESSION).paused).toBe(true);
    expect(page.queryByTestId("session-staging-paused")!.textContent).toBe(t(K.session.stagingPaused));
    // 再入队即重新参与：徽标撤下
    act(() => queueMessage("重新参与"));
    expect(stagingFor(SESSION).paused).toBe(false);
    expect(page.queryByTestId("session-staging-paused")).toBeNull();
  });

  test("清空按钮清掉全部暂存，容器退场", async () => {
    const { page } = await mountStaging();
    act(() => queueMessage("甲"));
    act(() => queueMessage("乙"));
    act(() => fireEvent.click(page.queryByTestId("session-staging-clear")!));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    expect(page.queryByTestId("session-staging")).toBeNull();
  });

  test("道别圆点：队首 bg-primary 高亮，其余 bg-faint", async () => {
    const { page } = await mountStaging();
    act(() => queueMessage("队首"));
    act(() => queueMessage("队中"));
    const ids = stagingFor(SESSION).entries.map((entry) => entry.id);
    const firstDot = page.queryByTestId(`session-staging-entry-${ids[0]}`)!.querySelector('span[role="img"]')!;
    const secondDot = page.queryByTestId(`session-staging-entry-${ids[1]}`)!.querySelector('span[role="img"]')!;
    expect(firstDot.className).toContain("bg-primary");
    expect(firstDot.getAttribute("title")).toBe(t(K.session.stagingNext));
    expect(secondDot.className).toContain("bg-faint");
    expect(secondDot.getAttribute("title")).toBe(t(K.session.stagingQueued));
  });

  test("引导开关切换条目 steer 标志，开启时 accent 高亮", async () => {
    const { page } = await mountStaging();
    act(() => queueMessage("可引导"));
    const id = stagingFor(SESSION).entries[0]!.id;
    const toggle = page.queryByTestId(`session-staging-steer-${id}`)!;
    expect(toggle.className).not.toContain("bg-accent");
    act(() => fireEvent.click(toggle));
    expect(stagingFor(SESSION).entries[0].steer).toBe(true);
    expect(page.queryByTestId(`session-staging-steer-${id}`)!.className).toContain("bg-accent");
  });

  test("引导开关禁用规则：纯图片且无批注禁用（点击无效），有文本或批注可用", async () => {
    const { page } = await mountStaging();
    // 纯图片：禁用
    act(() => queueMessage("", [IMAGE]));
    const imageOnlyId = stagingFor(SESSION).entries[0]!.id;
    const imageOnly = page.queryByTestId(`session-staging-steer-${imageOnlyId}`) as HTMLButtonElement;
    expect(imageOnly.disabled).toBe(true);
    act(() => fireEvent.click(imageOnly));
    expect(stagingFor(SESSION).entries[0].steer).toBe(false);
    // quotes-only：wire 非空可认领，可用
    act(() => queueMessage("", [], QUOTES));
    const quotesOnlyId = stagingFor(SESSION).entries[1]!.id;
    const quotesOnly = page.queryByTestId(`session-staging-steer-${quotesOnlyId}`) as HTMLButtonElement;
    expect(quotesOnly.disabled).toBe(false);
    act(() => fireEvent.click(quotesOnly));
    expect(stagingFor(SESSION).entries[1].steer).toBe(true);
  });

  test("编辑移回（点击文本）：store→store 追加草稿、回挂图片、请求聚焦，条目退休", async () => {
    const { page } = await mountStaging();
    act(() => queueMessage("要编辑", [IMAGE]));
    const id = stagingFor(SESSION).entries[0]!.id;
    act(() => fireEvent.click(page.queryByTestId(`session-staging-text-${id}`)!));
    const composer = composerFor(SESSION);
    expect(composer.draft).toBe("要编辑");
    expect(composer.attachments).toHaveLength(1);
    const restored = composer.attachments[0]!;
    expect(restored.status).toBe("ready");
    if (restored.status === "ready") expect(restored.image.data).toBe("QUJD");
    expect(composer.focusSeq).toBeGreaterThan(0);
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("编辑移回（铅笔钮）同道；多条编辑空两行接在草稿后", async () => {
    const { page } = await mountStaging();
    act(() => queueMessage("第一条"));
    act(() => queueMessage("第二条"));
    const firstId = stagingFor(SESSION).entries[0]!.id;
    const secondId = stagingFor(SESSION).entries[1]!.id;
    act(() => fireEvent.click(page.queryByTestId(`session-staging-edit-${firstId}`)!));
    act(() => fireEvent.click(page.queryByTestId(`session-staging-edit-${secondId}`)!));
    expect(composerFor(SESSION).draft).toBe("第一条\n\n第二条");
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("文本单行省略契约：truncate、全文在 DOM 与 title、多行不换行铺开", async () => {
    const { page } = await mountStaging();
    const full = "第一行很长很长很长很长很长\n第二行也很长很长很长\n第三行收尾";
    act(() => queueMessage(full));
    const id = stagingFor(SESSION).entries[0]!.id;
    const text = page.queryByTestId(`session-staging-text-${id}`)!;
    expect(text.tagName).toBe("BUTTON");
    expect(text.className).toContain("truncate");
    expect(text.className).not.toContain("whitespace-pre-wrap");
    expect(text.textContent).toBe(full);
    expect(text.getAttribute("title")).toBe(full);
    // 转引导后同治：条目仍单行省略、tooltip 全文
    act(() => fireEvent.click(page.queryByTestId(`session-staging-steer-${id}`)!));
    expect(stagingFor(SESSION).entries[0].steer).toBe(true);
    const after = page.queryByTestId(`session-staging-text-${id}`)!;
    expect(after.className).toContain("truncate");
    expect(after.getAttribute("title")).toBe(full);
  });

  test("点击文本进编辑见全文（tooltip 道之外的兜底交互）", async () => {
    const { page } = await mountStaging();
    const full = "多行全文第一行\n第二行收尾";
    act(() => queueMessage(full));
    const id = stagingFor(SESSION).entries[0]!.id;
    const text = page.queryByTestId(`session-staging-text-${id}`)!;
    expect(text.getAttribute("aria-label")).toBe(t(K.session.stagingEdit));
    act(() => fireEvent.click(text));
    expect(composerFor(SESSION).draft).toBe(full);
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("图片缩略：文本+图片行内缩略；纯图片条目无文本钮、缩略仍在", async () => {
    const { page } = await mountStaging();
    act(() => queueMessage("带图消息", [IMAGE]));
    const withTextId = stagingFor(SESSION).entries[0]!.id;
    expect(page.queryByTestId(`session-staging-text-${withTextId}`)).not.toBeNull();
    const images = page.queryByTestId(`session-staging-images-${withTextId}`)!;
    const img = images.querySelector("img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("data:image/png;base64,QUJD");
    act(() => queueMessage("", [IMAGE]));
    const imageOnlyId = stagingFor(SESSION).entries[1]!.id;
    expect(page.queryByTestId(`session-staging-text-${imageOnlyId}`)).toBeNull();
    expect(page.queryByTestId(`session-staging-images-${imageOnlyId}`)).not.toBeNull();
  });

  test("冻结批注只读摘要：原文与评论可见、挂全文 title，不随点击回作用域", async () => {
    const { page } = await mountStaging();
    act(() => queueMessage("", [], QUOTES));
    const id = stagingFor(SESSION).entries[0]!.id;
    const quotes = page.queryByTestId(`session-staging-quotes-${id}`)!;
    expect(quotes.textContent).toContain("被选原文");
    expect(quotes.textContent).toContain("这里要改");
    expect(quotes.getAttribute("title")).toContain("被选原文");
    // 摘要只读：点击批注区不移回条目
    act(() => fireEvent.click(quotes));
    expect(stagingFor(SESSION).entries).toHaveLength(1);
  });

  test("移除按钮摘掉那一条，其余保留", async () => {
    const { page } = await mountStaging();
    act(() => queueMessage("要删"));
    act(() => queueMessage("要留"));
    const removedId = stagingFor(SESSION).entries[0]!.id;
    act(() => fireEvent.click(page.queryByTestId(`session-staging-remove-${removedId}`)!));
    expect(stagingFor(SESSION).entries.map((entry) => entry.text)).toEqual(["要留"]);
    expect(page.queryByTestId(`session-staging-entry-${removedId}`)).toBeNull();
  });

  test("立即发送：运行中点闪电条目退休并发出打断命令", async () => {
    const { bridge, page } = await mountStaging();
    act(() => queueMessage("立即发"));
    const id = stagingFor(SESSION).entries[0]!.id;
    act(() => fireEvent.click(page.queryByTestId(`session-staging-now-${id}`)!));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    const interrupt = bridge.sent.findLast((line) => JSON.parse(line).type === "_zu/interrupt");
    expect(interrupt).toBeTruthy();
    expect(JSON.parse(interrupt!).message).toBe("立即发");
  });

  test("入列回执：新条目闪光一拍后自散；挂载时已在的条目不闪", async () => {
    const { page } = await mountStaging();
    act(() => queueMessage("闪一下"));
    const id = stagingFor(SESSION).entries[0]!.id;
    const row = page.queryByTestId(`session-staging-entry-${id}`)!;
    expect(row.getAttribute("data-flashing")).toBe("true");
    expect(row.className).toContain("animate-staging-flash");
    expect(row.className).toContain("motion-reduce:animate-none");
    // 一拍之后自散
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 750));
    });
    expect(page.queryByTestId(`session-staging-entry-${id}`)!.getAttribute("data-flashing")).toBeNull();
    // 重挂（虚拟化/换页的纪律）：已在的条目静默登记，不重播闪光
    cleanup();
    const remount = render(<StagingRows sessionId={SESSION} />);
    await act(async () => {
      await tick();
    });
    expect(remount.queryByTestId(`session-staging-entry-${id}`)!.getAttribute("data-flashing")).toBeNull();
  });

  test("入列回执的滚动：有滚动父容器且新行脱离可视盒时 scrollIntoView(nearest)", async () => {
    const calls: Array<unknown> = [];
    const proto = Element.prototype as Element & { scrollIntoView?: (arg?: unknown) => void };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = function scrollIntoView(this: Element, arg?: unknown) {
      calls.push(arg);
    };
    // happy-dom 无布局：几何全零会被判「可视盒内」。把暂存行的几何钉在盒外，
    // 走「需要滚」的分支（滚不滚由组件的判据负责，这里钉的是场景）
    const rowProto = HTMLElement.prototype as unknown as { getBoundingClientRect: () => DOMRect };
    const originalRect = rowProto.getBoundingClientRect;
    rowProto.getBoundingClientRect = function getBoundingClientRect(this: HTMLElement) {
      if ((this.getAttribute("data-testid") ?? "").startsWith("session-staging-entry-")) {
        return { top: 500, bottom: 528, height: 28 } as DOMRect;
      }
      return originalRect.call(this);
    };
    try {
      const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
      bindBridge(bridge);
      bridge.pushLine(JSON.stringify({ type: "agent_start" }));
      // 滚动父容器：行挂在 overflow-y:auto 的容器里
      const page = render(
        <div style={{ overflowY: "auto" }}>
          <StagingRows sessionId={SESSION} />
        </div>,
      );
      await act(async () => {
        await tick();
      });
      act(() => queueMessage("滚进来"));
      await act(async () => {
        await tick();
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({ block: "nearest" });
      // 无滚动父容器：不滚
      cleanup();
      calls.length = 0;
      const plain = render(<StagingRows sessionId={SESSION} />);
      await act(async () => {
        await tick();
      });
      act(() => queueMessage("没有滚动容器"));
      await act(async () => {
        await tick();
      });
      expect(calls).toHaveLength(0);
      void plain;
    } finally {
      rowProto.getBoundingClientRect = originalRect;
      if (original) proto.scrollIntoView = original;
      else delete (proto as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });
});

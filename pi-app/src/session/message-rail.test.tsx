/**
 * 用户消息导航 rail 的测试：纯函数（预览截断、刻度序列、山形视觉态、
 * scroll-spy、气泡避让、rail 自滚）单测；组件交互经 ChatView 装配驱动
 * （happy-dom 无布局：List 全渲染、宽度门退化为恒宽，注入宽度测门）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatView } from "./chat-view";
import { bindBridge, resetStore } from "../store/sessions";
import type { Entry } from "../store/transcript";
import type { ListRef } from "../ui/list";
import {
  MessageRail,
  RAIL_MIN_WIDTH,
  barVisualState,
  buildPreviewText,
  buildRailItems,
  clampPopoverTop,
  railSelfScrollTarget,
  resolveActiveUserIndex,
} from "./message-rail";

const SESSION = "rail-session";

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

const STATE_DATA = {
  model: undefined,
  thinkingLevel: undefined,
  isStreaming: false,
  isCompacting: false,
  steeringMode: "all",
  followUpMode: "all",
  sessionFile: "/tmp/rail.jsonl",
  sessionId: SESSION,
  sessionName: "rail",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};

/** 三问三答的快照：user 行下标 0/2/4，行高估算 72 + gap 10 → 起点 0/164/328 */
async function mountThreePairs() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  const entries: Array<Record<string, unknown>> = [];
  let parent: string | null = null;
  let ts = 0;
  const questions = ["第一问 alpha", "第二问 beta", "第三问 gamma"];
  const answers = ["答复一", "答复二", "答复三"];
  for (let i = 0; i < 3; i += 1) {
    ts += 1;
    const user: Record<string, unknown> = { type: "message", id: `u${i}`, parentId: parent, timestamp: "2026-11-27T00:00:00.000Z", message: { role: "user", content: questions[i], timestamp: ts } };
    entries.push(user);
    parent = user.id as string;
    ts += 1;
    const assistant: Record<string, unknown> = { type: "message", id: `a${i}`, parentId: parent, timestamp: "2026-11-27T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: answers[i] }], provider: "anthropic", model: "claude-x", stopReason: "stop", timestamp: ts } };
    entries.push(assistant);
    parent = assistant.id as string;
  }
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries, leafId: parent });
  await tick();
  const page = render(<ChatView id={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

beforeEach(() => {
  resetStore();
});
afterEach(() => cleanup());

describe("预览截断 buildPreviewText", () => {
  test("空白折单空格、空行分段取前两段、段间留换行", () => {
    expect(buildPreviewText("你好   世界\n\n第二段\n\n第三段不要")).toBe("你好 世界\n第二段");
  });
  test("超 220 字按 217 截 + ...", () => {
    const long = "x".repeat(300);
    const preview = buildPreviewText(long);
    expect(preview.length).toBe(220);
    expect(preview.endsWith("...")).toBe(true);
    expect(preview.slice(0, 217)).toBe("x".repeat(217));
  });
  test("空文本原样空串（兜底文案调用方给）", () => {
    expect(buildPreviewText("")).toBe("");
    expect(buildPreviewText(" \n\n ")).toBe("");
  });
});

describe("刻度序列 buildRailItems", () => {
  const entries = [
    { kind: "user", id: "u0", text: "问一" },
    { kind: "assistant", id: "a0", text: "答一" },
    { kind: "tool", id: "t0", toolCallId: "t0", title: "read", status: "completed", output: "", diffs: [] },
    { kind: "user", id: "u1", text: "问二" },
    { kind: "assistant", id: "a1", text: "答二" },
    { kind: "user", id: "u2", text: "", images: [{ type: "image", data: "x", mimeType: "image/png" }] },
  ] as unknown as Entry[];
  test("一条 user 一个刻度，助手预览取本轮首条助手文本", () => {
    const items = buildRailItems(entries, false);
    expect(items.map((item) => item.id)).toEqual(["u0", "u1", "u2"]);
    expect(items.map((item) => item.index)).toEqual([0, 3, 5]);
    expect(items[0].assistantText).toBe("答一");
    expect(items[1].assistantText).toBe("答二");
    expect(items[2].assistantText).toBe("");
    expect(items.map((item) => item.images)).toEqual([0, 0, 1]);
    expect(items.every((item) => !item.running)).toBe(true);
  });
  test("流式中最后一条提问标 running", () => {
    const items = buildRailItems(entries, true);
    expect(items.map((item) => item.running)).toEqual([false, false, true]);
  });
});

describe("山形视觉态 barVisualState", () => {
  test("交互距离 0/1/2/3+ 的梯度", () => {
    expect(barVisualState(0, false, false)).toEqual({ scale: 2.6, opacity: 1, tone: "focus" });
    expect(barVisualState(1, false, false)).toEqual({ scale: 1.7, opacity: 0.86, tone: "idle" });
    expect(barVisualState(2, false, false)).toEqual({ scale: 1.25, opacity: 0.72, tone: "idle" });
    expect(barVisualState(3, false, false)).toEqual({ scale: 1, opacity: 0.58, tone: "idle" });
    expect(barVisualState(9, false, false)).toEqual({ scale: 1, opacity: 0.58, tone: "idle" });
  });
  test("无交互：active 加深不拉长，其余淡墨", () => {
    expect(barVisualState(undefined, true, false)).toEqual({ scale: 1, opacity: 0.9, tone: "active" });
    expect(barVisualState(undefined, false, false)).toEqual({ scale: 1, opacity: 0.58, tone: "idle" });
  });
  test("running 不透明度下限 0.72", () => {
    expect(barVisualState(5, false, true).opacity).toBe(0.72);
    expect(barVisualState(0, false, true).opacity).toBe(1);
  });
});

describe("scroll-spy resolveActiveUserIndex", () => {
  // 行起点前缀表：6 行（user 在 0/2/4），inset 60
  const layout = { inset: 60, offsets: [0, 82, 164, 246, 328, 410, 492] };
  const items = buildRailItems(
    [
      { kind: "user", id: "u0", text: "" },
      { kind: "assistant", id: "a0", text: "" },
      { kind: "user", id: "u1", text: "" },
      { kind: "assistant", id: "a1", text: "" },
      { kind: "user", id: "u2", text: "" },
      { kind: "assistant", id: "a2", text: "" },
    ] as unknown as Entry[],
    false,
  );
  test("视口内挑起点离顶最近者", () => {
    // 视口 [170, 370]：user1 起 224 距 54，user2 起 388 不在视口 → user1
    expect(resolveActiveUserIndex(items, layout, 170, 200)).toBe(1);
    // 视口 [330, 530]：user2 起 388 距 58 唯一重叠 → user2
    expect(resolveActiveUserIndex(items, layout, 330, 200)).toBe(2);
  });
  test("平局取起点更小者", () => {
    // 顶 150：user1 起 100、user2 起 200，同距 50 且都重叠 → 取起点小的 user1
    const tie = { inset: 0, offsets: [0, 60, 100, 160, 200, 280, 340] };
    expect(resolveActiveUserIndex(items, tie, 150, 100)).toBe(1);
  });
  test("无重叠：顶之上最后一条；全在顶下取第一条", () => {
    // 视口 [500, 560] 越过所有行 → 最后一条 user2
    expect(resolveActiveUserIndex(items, layout, 500, 60)).toBe(2);
    // 视口顶在 header 里（scrollTop 0）：user0 起点 60 > 0 但重叠（end 142 > 0）→ 0
    expect(resolveActiveUserIndex(items, layout, 0, 10)).toBe(0);
    // 所有行都在视口顶之下且不重叠（视口高 0、顶 0、inset 60）→ 第一条
    expect(resolveActiveUserIndex(items, layout, 0, 0)).toBe(0);
  });
  test("空序列 -1", () => {
    expect(resolveActiveUserIndex([], layout, 0, 100)).toBe(-1);
  });
});

describe("气泡避让与 rail 自滚", () => {
  test("clampPopoverTop 夹进容器两端", () => {
    expect(clampPopoverTop(100, 130, 600)).toBe(100);
    expect(clampPopoverTop(0, 130, 600)).toBe(8);
    expect(clampPopoverTop(590, 130, 600)).toBe(462);
    // 容器比气泡还矮：不越顶
    expect(clampPopoverTop(50, 300, 100)).toBe(8);
  });
  test("railSelfScrollTarget：在外最小滚、在内不动", () => {
    expect(railSelfScrollTarget(100, 110, 120, 200)).toBe(100);
    expect(railSelfScrollTarget(330, 340, 120, 200)).toBe(140);
    expect(railSelfScrollTarget(150, 160, 120, 200)).toBeNull();
  });
});

describe("rail 装配与交互", () => {
  test("单条提问也画 rail（issue #10）；没有提问不画；三条的刻度数/aria 就位", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", {
      entries: [{ type: "message", id: "u0", parentId: null, timestamp: "2026-11-27T00:00:00.000Z", message: { role: "user", content: "独问", timestamp: 1 } }],
      leafId: "u0",
    });
    await tick();
    const single = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    // 一条提问也画：刻度标出这一问在转录里的位置（版式代价：内容左移 12px）
    const singleRail = single.queryByTestId("message-rail");
    expect(singleRail).not.toBeNull();
    expect(singleRail!.getAttribute("data-setsize")).toBe("1");
    expect(single.queryAllByTestId(/^message-rail-tick-/).length).toBe(1);
    const singleContent = single.queryByTestId("session-transcript")!.firstElementChild as HTMLElement;
    expect(singleContent.style.paddingLeft).toBe("36px");
    cleanup();

    // 没有提问就没有刻度（零刻度没有可指的东西）；换一个会话 id，避免上一条
    // 快照的行被 mergeSnapshot 的实时层语义带回来
    const emptyId = "rail-empty";
    const emptyBridge = new FakeSessionBridge(emptyId, "/tmp/workdir");
    bindBridge(emptyBridge);
    respond(emptyBridge, "get_state", STATE_DATA);
    respond(emptyBridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const empty = render(<ChatView id={emptyId} />);
    await act(async () => {
      await tick();
    });
    expect(empty.queryByTestId("message-rail")).toBeNull();
    cleanup();

    const { page } = await mountThreePairs();
    const rail = page.queryByTestId("message-rail");
    expect(rail).not.toBeNull();
    expect(rail!.getAttribute("data-setsize")).toBe("3");
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    expect(ticks.length).toBe(3);
    expect(ticks[1].getAttribute("aria-label")).toContain("2");
    // 初始 active 是第一条（还没滚动事件）
    expect(ticks[0].getAttribute("data-active")).toBe("true");
    expect(ticks[0].getAttribute("aria-current")).toBe("location");
    // rail 启用：转录内容左内边距让位 24 → 36
    const scroller = page.queryByTestId("session-transcript")!;
    const content = scroller.firstElementChild as HTMLElement;
    expect(content.style.paddingLeft).toBe("36px");
  });

  test("hover 出山形与两段预览气泡；离开宽限后收起", async () => {
    const { page } = await mountThreePairs();
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.pointerOver(ticks[0]);
      await wait(150);
    });
    // 山形：中心 2.6（渲染夹 2）、邻 1.7、再邻 1.25
    expect(ticks[0].getAttribute("data-visual-scale")).toBe("2.6");
    expect((ticks[0].firstElementChild as HTMLElement).style.transform).toBe("scaleX(2)");
    expect(ticks[1].getAttribute("data-visual-scale")).toBe("1.7");
    expect(ticks[2].getAttribute("data-visual-scale")).toBe("1.25");
    const popover = page.queryByTestId("message-rail-popover");
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain("第一问 alpha");
    expect(popover!.textContent).toContain("答复一");
    // 移入气泡不关；离开气泡 80ms 后关
    fireEvent.pointerOut(ticks[0]);
    fireEvent.pointerOver(popover!);
    await act(async () => {
      await wait(120);
    });
    expect(page.queryByTestId("message-rail-popover")).not.toBeNull();
    fireEvent.pointerOut(popover!);
    await act(async () => {
      await wait(120);
    });
    expect(page.queryByTestId("message-rail-popover")).toBeNull();
    // 山形随交互收起：回到 idle/active 态
    expect(ticks[1].getAttribute("data-visual-scale")).toBe("1");
  });

  test("focus 也开气泡（键盘可达）；空助手文本给兜底文案", async () => {
    const { page } = await mountThreePairs();
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.focus(ticks[2]);
      await wait(150);
    });
    const popover = page.queryByTestId("message-rail-popover");
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain("第三问 gamma");
    expect(popover!.textContent).toContain("答复三");
  });

  test("hover 边界事件不清 keyboard focus 的气泡（两源分离）", async () => {
    const { page } = await mountThreePairs();
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.focus(ticks[2]);
      await wait(150);
    });
    expect(page.queryByTestId("message-rail-popover")).not.toBeNull();
    // 指针扫过别的刻度再离开（rail 自滚后静止指针落错刻度的同型事件）：
    // hover 源清自己，focus 源还在 → 气泡不关，内容跟回 focus 刻度
    await act(async () => {
      fireEvent.pointerOver(ticks[0]);
      fireEvent.pointerOut(ticks[0]);
      await wait(120);
    });
    const popover = page.queryByTestId("message-rail-popover");
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain("第三问 gamma");
    // blur 才关 focus 源
    await act(async () => {
      fireEvent.blur(ticks[2]);
      await wait(120);
    });
    expect(page.queryByTestId("message-rail-popover")).toBeNull();
  });

  test("pointer 点击不落 focus 源：跳完指针离开气泡按宽限收起", async () => {
    const { page } = await mountThreePairs();
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    // 模拟真实点击：pointerdown → focus（Chromium 点 button 必落焦点）→ click
    await act(async () => {
      fireEvent.pointerDown(ticks[1]);
      fireEvent.focus(ticks[1]);
      fireEvent.click(ticks[1]);
      await wait(150);
    });
    // focus 源没记、hover 也没进 → 不该有气泡钉在点过的刻度上
    expect(page.queryByTestId("message-rail-popover")).toBeNull();
    // 指针进来 hover 开气泡，离开后 80ms 宽限收起（focus 不占位）
    await act(async () => {
      fireEvent.pointerOver(ticks[1]);
      await wait(150);
    });
    expect(page.queryByTestId("message-rail-popover")).not.toBeNull();
    await act(async () => {
      fireEvent.pointerOut(ticks[1]);
      await wait(120);
    });
    expect(page.queryByTestId("message-rail-popover")).toBeNull();
    // 山形跟手：hover 别的刻度，梯度中心跟过去
    await act(async () => {
      fireEvent.pointerOver(ticks[2]);
      await wait(30);
    });
    expect(ticks[2].getAttribute("data-visual-scale")).toBe("2.6");
  });

  test("待开定时器归位剩余源：focus A 后 hover B 又离开，气泡开在 A", async () => {
    const { page } = await mountThreePairs();
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.focus(ticks[2]);
      fireEvent.pointerOver(ticks[0]);
      fireEvent.pointerOut(ticks[0]);
      await wait(150);
    });
    const popover = page.queryByTestId("message-rail-popover");
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain("第三问 gamma");
  });

  test("纯图片消息的气泡给「N 张图片」而非泛泛兜底", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const u0 = { type: "message", id: "u0", parentId: null, timestamp: "2026-11-27T00:00:00.000Z", message: { role: "user", content: "带图的前问", timestamp: 1 } };
    const a0 = { type: "message", id: "a0", parentId: "u0", timestamp: "2026-11-27T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "答" }], provider: "anthropic", model: "claude-x", stopReason: "stop", timestamp: 2 } };
    const u1 = { type: "message", id: "u1", parentId: "a0", timestamp: "2026-11-27T00:00:00.000Z", message: { role: "user", content: [{ type: "image", data: "eA==", mimeType: "image/png" }], timestamp: 3 } };
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [u0, a0, u1], leafId: "u1" });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.pointerOver(ticks[1]);
      await wait(150);
    });
    const popover = page.queryByTestId("message-rail-popover");
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain("1 张图片");
  });

  test("点击刻度 align-start 跳转；滚动事件驱动 scroll-spy 加深", async () => {
    const { page } = await mountThreePairs();
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    const scroller = page.queryByTestId("session-transcript")!;
    // 点第三条提问：行下标 4 → 偏移 4 × 82 = 328（happy-dom 无 inset）
    await act(async () => {
      fireEvent.click(ticks[2]);
      await tick();
    });
    expect(scroller.scrollTop).toBe(328);
    // 滚动事件喂 spy：视口顶 328+5 落在 user2 行内 → active 2
    await act(async () => {
      scroller.scrollTop = 333;
      fireEvent.scroll(scroller);
      await tick();
    });
    expect(ticks[2].getAttribute("data-active")).toBe("true");
    expect(ticks[0].getAttribute("data-active")).toBe("false");
    // 滚回顶：active 回到 0
    await act(async () => {
      scroller.scrollTop = 0;
      fireEvent.scroll(scroller);
      await tick();
    });
    expect(ticks[0].getAttribute("data-active")).toBe("true");
  });

  test("宽度门：容器 <640 常驻隐藏且回报 onEnabled=false，恢复宽度再现", async () => {
    const entries = [
      { kind: "user", id: "u0", text: "一" },
      { kind: "user", id: "u1", text: "二" },
    ] as unknown as Entry[];
    const enabled: boolean[] = [];
    const view = render(
      <MessageRail
        entries={() => entries}
        streaming={() => false}
        list={() => null}
        scroll={() => null}
        onEnabled={(on) => enabled.push(on)}
        testHooks={{ width: RAIL_MIN_WIDTH - 1 }}
      />,
    );
    const nav = view.queryByTestId("message-rail")!;
    expect(nav.style.visibility).toBe("hidden");
    expect(nav.style.opacity).toBe("0");
    expect(enabled[enabled.length - 1]).toBe(false);
    view.rerender(
      <MessageRail
        entries={() => entries}
        streaming={() => false}
        list={() => null}
        scroll={() => null}
        onEnabled={(on) => enabled.push(on)}
        testHooks={{ width: RAIL_MIN_WIDTH }}
      />,
    );
    expect(view.queryByTestId("message-rail")!.style.visibility).toBe("visible");
    expect(enabled[enabled.length - 1]).toBe(true);
  });
});

describe("rail hover 伸出（issue_12）", () => {
  const entries = [
    { kind: "user", id: "u0", text: "问一" },
    { kind: "assistant", id: "a0", text: "答一" },
    { kind: "user", id: "u1", text: "问二" },
    { kind: "assistant", id: "a1", text: "答二" },
  ] as unknown as Entry[];

  /** 直接挂 MessageRail 注入宽度（happy-dom 无布局，ChatView 道退化为恒宽） */
  function mountAt(width: number, list: () => ListRef | null = () => null) {
    const enabled: boolean[] = [];
    const element = (w: number) => (
      <MessageRail
        entries={() => entries}
        streaming={() => false}
        list={list}
        scroll={() => null}
        onEnabled={(on) => enabled.push(on)}
        testHooks={{ width: w }}
      />
    );
    const view = render(element(width));
    return { view, enabled, rerenderAt: (w: number) => view.rerender(element(w)) };
  }

  test("低于阈值：热区恒在带 faint 暗示；hover 伸出 overlay，常驻位不翻", async () => {
    const { view, enabled } = mountAt(RAIL_MIN_WIDTH - 1);
    const nav = view.queryByTestId("message-rail")!;
    expect(nav.style.visibility).toBe("hidden");
    const hotzone = view.queryByTestId("message-rail-hotzone");
    expect(hotzone).not.toBeNull();
    expect(view.queryByTestId("message-rail-hint")).not.toBeNull();
    expect(enabled[enabled.length - 1]).toBe(false);
    await act(async () => {
      fireEvent.pointerOver(hotzone!);
    });
    expect(nav.style.visibility).toBe("visible");
    expect(nav.style.opacity).toBe("1");
    // 伸出态是 overlay：popover 面盖在正文上，暗示线让位
    expect(nav.style.backgroundColor).toBe("var(--popover)");
    expect(view.queryByTestId("message-rail-hint")).toBeNull();
    // overlay 不计入 body 宽度测量：常驻位全程 false（转录左内边距不让位）
    expect(enabled.every((on) => !on)).toBe(true);
    // 伸出态刻度可达（指针事件打开）
    expect(view.queryAllByTestId(/^message-rail-tick-/).length).toBe(2);
  });

  test("收回宽限：离开 120ms 内不收、宽限后收；宽限内再进取消收回", async () => {
    const { view } = mountAt(RAIL_MIN_WIDTH - 1);
    const nav = view.queryByTestId("message-rail")!;
    const hotzone = view.queryByTestId("message-rail-hotzone")!;
    await act(async () => {
      fireEvent.pointerOver(hotzone);
    });
    expect(nav.style.visibility).toBe("visible");
    await act(async () => {
      fireEvent.pointerOut(hotzone);
      await wait(50);
    });
    // 宽限内不收
    expect(nav.style.visibility).toBe("visible");
    await act(async () => {
      await wait(110);
    });
    expect(nav.style.visibility).toBe("hidden");
    expect(view.queryByTestId("message-rail-hint")).not.toBeNull();
    // 再进再出、宽限内再进：收回被取消
    await act(async () => {
      fireEvent.pointerOver(hotzone);
      await wait(20);
      fireEvent.pointerOut(hotzone);
      await wait(40);
      fireEvent.pointerOver(hotzone);
      await wait(110);
    });
    expect(nav.style.visibility).toBe("visible");
    await act(async () => {
      fireEvent.pointerOut(hotzone);
      await wait(160);
    });
    expect(nav.style.visibility).toBe("hidden");
  });

  test("热区到刻度的缝隙不误收：刻度 hover 源接管，伸出态气泡可用", async () => {
    const { view } = mountAt(RAIL_MIN_WIDTH - 1);
    const nav = view.queryByTestId("message-rail")!;
    const hotzone = view.queryByTestId("message-rail-hotzone")!;
    const ticks = view.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.pointerOver(hotzone);
    });
    // 离开热区跨过缝隙（120ms 宽限内）进入刻度：收回取消、气泡照开
    await act(async () => {
      fireEvent.pointerOut(hotzone);
      await wait(50);
      fireEvent.pointerOver(ticks[0]);
      await wait(150);
    });
    expect(nav.style.visibility).toBe("visible");
    const popover = view.queryByTestId("message-rail-popover");
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain("问一");
    // 刻度也离开：气泡 80ms 关、rail 再走 120ms 宽限收
    await act(async () => {
      fireEvent.pointerOut(ticks[0]);
      await wait(240);
    });
    expect(view.queryByTestId("message-rail-popover")).toBeNull();
    expect(nav.style.visibility).toBe("hidden");
  });

  test("focus parity：热区可聚焦伸出；刻度 focus 保持，全 blur 宽限收回", async () => {
    const { view, enabled, rerenderAt } = mountAt(RAIL_MIN_WIDTH - 1);
    const nav = view.queryByTestId("message-rail")!;
    const hotzone = view.queryByTestId("message-rail-hotzone")!;
    // 隐藏态热区是键盘入口（tab 位 0）
    expect(hotzone.getAttribute("tabindex")).toBe("0");
    await act(async () => {
      fireEvent.focus(hotzone);
    });
    expect(nav.style.visibility).toBe("visible");
    const ticks = view.queryAllByTestId(/^message-rail-tick-/);
    // Tab 进刻度：热区 blur 的收回被刻度 focus 源取消，气泡照开
    await act(async () => {
      fireEvent.blur(hotzone);
      fireEvent.focus(ticks[0]);
      await wait(150);
    });
    expect(nav.style.visibility).toBe("visible");
    expect(view.queryByTestId("message-rail-popover")).not.toBeNull();
    expect(enabled.every((on) => !on)).toBe(true);
    // 气泡开着时收回走宽限链：80ms 关气泡 + 120ms 收回
    await act(async () => {
      fireEvent.blur(ticks[0]);
      await wait(240);
    });
    expect(nav.style.visibility).toBe("hidden");
    // 常驻态键盘直达刻度：热区让出 tab 位
    rerenderAt(RAIL_MIN_WIDTH);
    expect(view.queryByTestId("message-rail-hotzone")!.getAttribute("tabindex")).toBe("-1");
    expect(view.queryByTestId("message-rail")!.style.visibility).toBe("visible");
  });

  test("气泡 hover 源保持伸出：移入预览气泡 rail 不收，离开走宽限链", async () => {
    const { view } = mountAt(RAIL_MIN_WIDTH - 1);
    const nav = view.queryByTestId("message-rail")!;
    const hotzone = view.queryByTestId("message-rail-hotzone")!;
    const ticks = view.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.pointerOver(hotzone);
      fireEvent.pointerOut(hotzone);
      fireEvent.pointerOver(ticks[0]);
      await wait(150);
    });
    const popover = view.queryByTestId("message-rail-popover")!;
    // 移入气泡：气泡开着就是伸出源，超过收回宽限也不收
    await act(async () => {
      fireEvent.pointerOut(ticks[0]);
      fireEvent.pointerOver(popover);
      await wait(140);
    });
    expect(nav.style.visibility).toBe("visible");
    expect(view.queryByTestId("message-rail-popover")).not.toBeNull();
    // 离开气泡：80ms 关气泡，再走 120ms 收回宽限
    await act(async () => {
      fireEvent.pointerOut(popover);
      await wait(120);
    });
    expect(view.queryByTestId("message-rail-popover")).toBeNull();
    expect(nav.style.visibility).toBe("visible");
    await act(async () => {
      await wait(120);
    });
    expect(nav.style.visibility).toBe("hidden");
  });

  test("伸出态刻度点击导航可用：跳转经转录 List，overlay 全程不翻常驻位", async () => {
    const calls: Array<{ index: number }> = [];
    const listStub: ListRef = {
      scrollTo: () => {},
      scrollToOffset: () => {},
      scrollToIndex: (options) => {
        calls.push({ index: options.index });
      },
      scrollToEnd: () => {},
      measureScrollPosition: () => null,
      measureLayout: () => null,
      rowElement: () => document.createElement("div"),
    };
    const { view, enabled } = mountAt(RAIL_MIN_WIDTH - 1, () => listStub);
    const hotzone = view.queryByTestId("message-rail-hotzone")!;
    await act(async () => {
      fireEvent.pointerOver(hotzone);
    });
    const ticks = view.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.click(ticks[1]);
      await tick();
    });
    // 第二条提问在转录下标 2：伸出态点击照样 align-start 跳转
    expect(calls.length).toBe(1);
    expect(calls[0].index).toBe(2);
    expect(view.queryByTestId("message-rail")!.style.visibility).toBe("visible");
    expect(enabled.every((on) => !on)).toBe(true);
  });
});

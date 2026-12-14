/**
 * 用户消息导航 rail（v2）的测试：纯函数（预览截断、刻度序列、山形视觉态、
 * scroll-spy、气泡避让、rail 自滚）单测；组件交互经最小装配驱动——不复用
 * v1 的 ChatView，这里搭的是 v2 会话页给 rail 的同款环境（relative 容器 +
 * 转录 List + MessageRail，store 夹具照 v1：FakeSessionBridge + bindBridge +
 * respond）。v1 测试里靠 ChatView 装配才有的断言（转录左内边距让位 24→36）
 * 改断 harness 的 onEnabled 回调。happy-dom 无布局：List 全渲染。
 * rail 恒显示（User 定案，宽度门/热区/伸出机制已退役）：有刻度即渲染，
 * enabled 位随 hasTicks 翻转。
 *
 * 行距换档说明：v2 页面的转录 List gap 是 12（v1 是 10），行高估算 72 不变
 * ——user 行（下标 0/2/4）起点 0/168/336；跳转与 scroll-spy 的期望值按此折算。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useSignal } from "@preact/signals-react";
import { FakeSessionBridge } from "@/bridge/fake";
import { bindBridge, resetStore, viewFor } from "@/store/sessions";
import { transcriptRows, type Entry } from "@/store/transcript";
import { List, type ListRef, type ListScrollEvent } from "@/ui/list";
import { useReactive } from "@/ui/reactive";
import {
  MessageRail,
  barVisualState,
  buildPreviewText,
  buildRailItems,
  clampPopoverTop,
  correctionAnimated,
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

/** 最小装配：v2 会话页给 rail 的同款环境。List 的 props 照
 * src/session/page/session-page.tsx（gap 12、估高 72、onScroll 写滚动信号）；
 * onEnabled 的让位语义在页面侧是左内边距切换，这里只记录回调值供断言。 */
function Harness(props: { id: string; enabled?: (on: boolean) => void }) {
  useReactive();
  const view = () => viewFor(props.id);
  const entries = () => transcriptRows(view()?.transcript);
  const streaming = () => view()?.streaming ?? false;
  let list: ListRef | null = null;
  const railScroll = useSignal<ListScrollEvent | null>(null);
  // 页面在 loaded 前画加载页：装配也等快照落定再挂
  if (!view()?.loaded) return null;
  return (
    <div data-testid="transcript" className="relative min-h-0 flex-1">
      <MessageRail
        entries={entries}
        streaming={streaming}
        list={() => list}
        scroll={() => railScroll.value}
        onEnabled={(on) => props.enabled?.(on)}
      />
      <List
        testID="session-transcript"
        ref={(node) => {
          list = node;
        }}
        each={entries()}
        keyExtractor={(entry: Entry) => entry.id}
        estimatedItemSize={72}
        class="h-full"
        contentStyle={{ gap: 12 }}
        onScroll={(event) => {
          railScroll.value = event;
        }}
      >
        {(entry) => (
          <div data-testid={`entry-${entry().kind}`} className="text-sm">
            {entry().id}
          </div>
        )}
      </List>
    </div>
  );
}

/** 三问三答的快照：user 行下标 0/2/4，行高估算 72 + gap 12 → 起点 0/168/336 */
async function mountThreePairs(enabled?: (on: boolean) => void) {
  await seedThreePairs();
  const page = render(<Harness id={SESSION} enabled={enabled} />);
  await act(async () => {
    await tick();
  });
  return { page };
}

/** 只落快照不渲染（给自带假 List 的装配用）：数据同 mountThreePairs */
async function seedThreePairs() {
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
  respond(bridge, "get_state", { ...STATE_DATA, sessionId: SESSION });
  respond(bridge, "get_entries", { entries, leafId: parent });
  await tick();
}

/** 84 一行的偏移表（7 行，估高 72 + gap 12） */
const OFFSETS_84 = [0, 84, 168, 252, 336, 420, 504, 588];

/** 假 List：记下每次滚动调用；rowElement 随 mounted 翻转，布局、位置与 DOM 实测的贴齐位置固定 */
interface FakeList extends ListRef {
  calls: Array<{ kind: "index"; index: number; animated?: boolean } | { kind: "top"; y: number; animated?: boolean }>;
  mounted: boolean;
  /** 造它的参数（测试可改 exact 模拟上方内容变化） */
  options: { exact: number | ((index: number) => number | null) };
}

function fakeList(options: {
  offsets: number[];
  viewport: number;
  position: { index: number; offset: number };
  /** rowScrollTop 的 DOM 实测值（与偏移表故意可以不符）；给函数则每次现取 */
  exact: number | ((index: number) => number | null);
}): FakeList {
  const fake = {
    calls: [],
    mounted: false,
    scrollToIndex: (call: { index: number; animated?: boolean }) => {
      fake.calls.push({ kind: "index", ...call });
    },
    scrollTo: (call: { y?: number; animated?: boolean }) => {
      fake.calls.push({ kind: "top", y: call.y ?? 0, animated: call.animated });
    },
    rowElement: () => (fake.mounted ? ({} as HTMLElement) : null),
    rowScrollTop: (index: number) => {
      if (!fake.mounted) return null;
      return typeof options.exact === "function" ? options.exact(index) : options.exact;
    },
    measureLayout: () => ({ inset: 0, offsets: options.offsets, viewport: options.viewport }),
    measureScrollPosition: () => options.position,
  } as unknown as FakeList;
  fake.options = options;
  return fake;
}

/** 假装配的看护时长：够跑十几帧，又不拖慢测试 */
const WATCH_MS = 120;

/** rail 挂在假 List 上（转录 List 的跳转由假件记下来）；list 现取，可中途换句柄 */
async function mountWithFakeList(list: () => ListRef) {
  await seedThreePairs();
  function FakeHarness() {
    useReactive();
    const railScroll = useSignal<ListScrollEvent | null>(null);
    const view = () => viewFor(SESSION);
    if (!view()?.loaded) return null;
    return (
      <MessageRail
        entries={() => transcriptRows(view()?.transcript)}
        streaming={() => false}
        list={list}
        scroll={() => railScroll.value}
        onEnabled={() => {}}
        jumpWatchMs={WATCH_MS}
      />
    );
  }
  let page: ReturnType<typeof render> | null = null;
  await act(async () => {
    page = render(<FakeHarness />);
    await tick();
  });
  return page!;
}

beforeEach(() => {
  resetStore();
});
afterEach(() => cleanup());

describe("跳转第二段动效 correctionAnimated", () => {
  test("修正距离在一屏内 smooth；超过一屏瞬跳；reduce-motion 下一律瞬跳", () => {
    expect(correctionAnimated(120, 700, true)).toBe(true);
    expect(correctionAnimated(-700, 700, true)).toBe(true);
    expect(correctionAnimated(-701, 700, true)).toBe(false);
    expect(correctionAnimated(2000, 700, true)).toBe(false);
    expect(correctionAnimated(120, 700, false)).toBe(false);
  });
});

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
  test("skill 调用的预览带 `/skill:<name>` 前缀（与气泡复制同口径，§6）；裸命令只有命令名；普通行原样", () => {
    // `UserEntry.text` 只留参数（store 归约已剥掉展开的 skill 全文）
    const rows = [
      { kind: "user", id: "s0", text: "列出风险点，重点是并发", invocation: { name: "review", args: "列出风险点，重点是并发" } },
      { kind: "assistant", id: "a0", text: "答" },
      { kind: "user", id: "s1", text: "", invocation: { name: "deploy", args: "" } },
      { kind: "user", id: "u0", text: "普通的一问" },
    ] as unknown as Entry[];
    const items = buildRailItems(rows, false);
    expect(items.map((item) => item.userText)).toEqual([
      "/skill:review 列出风险点，重点是并发",
      "/skill:deploy",
      "普通的一问",
    ]);
    // 预览文本只是素材：刻度的身份与跳转下标不随口径变
    expect(items.map((item) => item.id)).toEqual(["s0", "s1", "u0"]);
    expect(items.map((item) => item.index)).toEqual([0, 2, 3]);
    // 本轮助手预览不受影响
    expect(items[0].assistantText).toBe("答");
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
    const singleEnabled: boolean[] = [];
    const single = render(<Harness id={SESSION} enabled={(on) => singleEnabled.push(on)} />);
    await act(async () => {
      await tick();
    });
    // 一条提问也画：刻度标出这一问在转录里的位置（v1 断言转录左内边距 24→36
    // 让位；那是 ChatView 的装配面，这里断 onEnabled 让位语义同一翻转）
    const singleRail = single.queryByTestId("message-rail");
    expect(singleRail).not.toBeNull();
    expect(singleRail!.getAttribute("data-setsize")).toBe("1");
    expect(single.queryAllByTestId(/^message-rail-tick-/).length).toBe(1);
    expect(singleEnabled[singleEnabled.length - 1]).toBe(true);
    cleanup();

    // 没有提问就没有刻度（零刻度没有可指的东西）；换一个会话 id，避免上一条
    // 快照的行被 mergeSnapshot 的实时层语义带回来
    const emptyId = "rail-empty";
    const emptyBridge = new FakeSessionBridge(emptyId, "/tmp/workdir");
    bindBridge(emptyBridge);
    respond(emptyBridge, "get_state", { ...STATE_DATA, sessionId: emptyId });
    respond(emptyBridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const empty = render(<Harness id={emptyId} />);
    await act(async () => {
      await tick();
    });
    expect(empty.queryByTestId("message-rail")).toBeNull();
    cleanup();

    const enabled: boolean[] = [];
    const { page } = await mountThreePairs((on) => enabled.push(on));
    const rail = page.queryByTestId("message-rail");
    expect(rail).not.toBeNull();
    expect(rail!.getAttribute("data-setsize")).toBe("3");
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    expect(ticks.length).toBe(3);
    expect(ticks[1].getAttribute("aria-label")).toContain("2");
    // 初始 active 是第一条（还没滚动事件）
    expect(ticks[0].getAttribute("data-active")).toBe("true");
    expect(ticks[0].getAttribute("aria-current")).toBe("location");
    // rail 启用：onEnabled 翻 true（v1 在此断转录左内边距让位 24 → 36）
    expect(enabled[enabled.length - 1]).toBe(true);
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
    const page = render(<Harness id={SESSION} />);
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

  test("skill 调用的预览气泡给 `/skill:<name> <args>`（与气泡复制同口径）；点击仍按行下标跳转", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    // 落盘是 SDK 的展开形（设计规格 §6）：store 归约出 invocation，text 只留参数
    const body = "按仓库规范评审这份改动，注意并发边界。";
    const wire = `<skill name="review" location="/tmp/skills/review/SKILL.md">\nReferences are relative to /tmp/skills/review.\n\n${body}\n</skill>\n\n修复登录页`;
    const s0 = { type: "message", id: "s0", parentId: null, timestamp: "2026-11-27T00:00:00.000Z", message: { role: "user", content: wire, timestamp: 1 } };
    const a0 = { type: "message", id: "a0", parentId: "s0", timestamp: "2026-11-27T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "答一" }], provider: "anthropic", model: "claude-x", stopReason: "stop", timestamp: 2 } };
    const u1 = { type: "message", id: "u1", parentId: "a0", timestamp: "2026-11-27T00:00:00.000Z", message: { role: "user", content: "第二问 beta", timestamp: 3 } };
    const a1 = { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-27T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "答二" }], provider: "anthropic", model: "claude-x", stopReason: "stop", timestamp: 4 } };
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [s0, a0, u1, a1], leafId: "a1" });
    await tick();
    const page = render(<Harness id={SESSION} />);
    await act(async () => {
      await tick();
    });
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    expect(ticks.length).toBe(2);
    await act(async () => {
      fireEvent.pointerOver(ticks[0]);
      await wait(150);
    });
    const popover = page.queryByTestId("message-rail-popover");
    expect(popover).not.toBeNull();
    // 第一段是带前缀的命令，不是裸参数、也不带展开的 skill 全文
    expect(popover!.querySelector("p")!.textContent).toBe("/skill:review 修复登录页");
    expect(popover!.textContent).not.toContain("References are relative to");
    // 第二段（本轮助手回复）不受影响
    expect(popover!.textContent).toContain("答一");
    // 跳转按转录行下标走：skill 行是下标 0，下一问是下标 2 → 2 × 84 = 168
    const scroller = page.queryByTestId("session-transcript")!;
    await act(async () => {
      fireEvent.click(ticks[1]);
      await tick();
    });
    expect(scroller.scrollTop).toBe(168);
    await act(async () => {
      fireEvent.click(ticks[0]);
      await tick();
    });
    expect(scroller.scrollTop).toBe(0);
  });

  test("点击刻度 align-start 跳转；滚动事件驱动 scroll-spy 加深", async () => {
    const { page } = await mountThreePairs();
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    const scroller = page.queryByTestId("session-transcript")!;
    // 点第三条提问：行下标 4 → 偏移 4 × 84 = 336（v2 页面 gap 12；happy-dom 无 inset）
    await act(async () => {
      fireEvent.click(ticks[2]);
      await tick();
    });
    expect(scroller.scrollTop).toBe(336);
    // 滚动事件喂 spy：视口顶 336+5 落在 user2 行内 → active 2
    await act(async () => {
      scroller.scrollTop = 341;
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

  test("挂载行：第一段就按 DOM 实测贴齐位 smooth 过去（不看偏移表）", async () => {
    // 偏移表里下标 4 在 336，DOM 实测贴齐位 500（之间有没量准的行）
    const fake = fakeList({ offsets: OFFSETS_84, viewport: 700, position: { index: 0, offset: 0 }, exact: 500 });
    fake.mounted = true;
    const page = await mountWithFakeList(() => fake);
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.click(ticks[2]);
      await wait(WATCH_MS + 60);
    });
    expect(fake.calls[0]).toEqual({ kind: "top", y: 500, animated: true });
    // 贴齐位没再变：看护期里不再发滚动
    expect(fake.calls).toHaveLength(1);
  });

  test("窗口外的行两段跳：先瞬跳落估高，行挂载后按 DOM 实测贴齐；修正距离在一屏内 smooth", async () => {
    // 第一段落在下标 4 的估高位（表里 336），目标行 DOM 实测贴齐位 400：差 64 < 视口 700
    const fake = fakeList({ offsets: OFFSETS_84, viewport: 700, position: { index: 1, offset: 0 }, exact: 400 });
    const page = await mountWithFakeList(() => fake);
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.click(ticks[2]);
      // 第一段：目标行未挂载 → 瞬跳（按表落估高）
      expect(fake.calls).toEqual([{ kind: "index", index: 4, animated: false }]);
      fake.mounted = true;
      await wait(WATCH_MS + 60);
    });
    // 第二段：行已挂载 → 按 DOM 实测贴齐（不看偏移表），修正距离在一屏内 → smooth
    const tops = fake.calls.filter((call) => call.kind === "top");
    expect(tops).toEqual([{ kind: "top", y: 400, animated: true }]);
  });

  test("两段跳：估高落点与实测差超过一屏时，对齐段也瞬跳（不走回头路）", async () => {
    // 第一段落在下标 4 的估高位（表里 336），目标行 DOM 实测贴齐位 700：差 364 > 视口 300
    const fake = fakeList({ offsets: OFFSETS_84, viewport: 300, position: { index: 0, offset: 0 }, exact: 700 });
    const page = await mountWithFakeList(() => fake);
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.click(ticks[2]);
      fake.mounted = true;
      await wait(WATCH_MS + 60);
    });
    expect(fake.calls[0]).toEqual({ kind: "index", index: 4, animated: false });
    const tops = fake.calls.filter((call) => call.kind === "top");
    expect(tops).toEqual([{ kind: "top", y: 700, animated: false }]);
  });

  test("每帧现取句柄：行挂载后偏移表重建出的新 api 才有实测值（旧句柄对齐等于没对齐）", async () => {
    const stale = fakeList({ offsets: OFFSETS_84, viewport: 700, position: { index: 1, offset: 0 }, exact: 84 });
    const fresh = fakeList({ offsets: OFFSETS_84, viewport: 700, position: { index: 1, offset: 0 }, exact: 672 });
    let current: FakeList = stale;
    const page = await mountWithFakeList(() => current);
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.click(ticks[2]);
      // 点击时的句柄是旧的（行没挂载、表是估高）
      expect(stale.calls).toEqual([{ kind: "index", index: 4, animated: false }]);
      // 行挂载 → api 随偏移表重建：换成新句柄
      current = fresh;
      fresh.mounted = true;
      await wait(WATCH_MS + 60);
    });
    // 对齐走的是新句柄的实测值；旧句柄没有再被碰过
    expect(fresh.calls).toEqual([{ kind: "top", y: 672, animated: true }]);
    expect(stale.calls).toHaveLength(1);
  });

  test("目标行一直不挂载：逐帧用现句柄按新表再逼近，满 12 帧作罢，不出第二段", async () => {
    const fake = fakeList({ offsets: OFFSETS_84, viewport: 700, position: { index: 1, offset: 0 }, exact: 400 });
    const page = await mountWithFakeList(() => fake);
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.click(ticks[2]);
      await wait(WATCH_MS + 400);
    });
    const indexCalls = fake.calls.filter((call) => call.kind === "index");
    // 第一段 + 每帧一次逼近（最多 12 帧），全是瞬跳；没有按实测贴齐的第二段
    expect(indexCalls.length).toBeGreaterThan(1);
    expect(indexCalls.length).toBeLessThanOrEqual(13);
    expect(indexCalls.every((call) => call.animated === false)).toBe(true);
    expect(fake.calls.some((call) => call.kind === "top")).toBe(false);
  });

  test("看护期内目标行上方的内容又变了（异步行高）：重新贴齐；差超过一屏的那次瞬跳", async () => {
    const started = Date.now();
    const fake = fakeList({
      offsets: OFFSETS_84,
      viewport: 700,
      position: { index: 0, offset: 0 },
      // 贴齐后几十毫秒，上方一个代码块高亮完成、行高变了
      exact: () => (Date.now() - started > 60 ? 1200 : 400),
    });
    fake.mounted = true;
    const page = await mountWithFakeList(() => fake);
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.click(ticks[2]);
      await wait(WATCH_MS + 60);
    });
    const tops = fake.calls.filter((call) => call.kind === "top");
    // 第一次：差 64 < 视口 → smooth；第二次：差 800 > 视口 → 瞬跳
    expect(tops).toEqual([
      { kind: "top", y: 400, animated: true },
      { kind: "top", y: 1200, animated: false },
    ]);
  });

  test("用户一有滚动输入看护立即收：之后上方内容变了也不再把人拽回去", async () => {
    const fake = fakeList({ offsets: OFFSETS_84, viewport: 700, position: { index: 0, offset: 0 }, exact: 400 });
    fake.mounted = true;
    const page = await mountWithFakeList(() => fake);
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.click(ticks[2]);
      await wait(40);
      fireEvent.wheel(window);
    });
    const before = fake.calls.length;
    await act(async () => {
      await wait(60);
      fake.options.exact = 1200; // 用户滚走之后内容才变
      await wait(WATCH_MS);
    });
    expect(fake.calls).toHaveLength(before);
  });

  test("看护期满才收：期满之后上方内容变了不再贴齐", async () => {
    const fake = fakeList({ offsets: OFFSETS_84, viewport: 700, position: { index: 0, offset: 0 }, exact: 400 });
    fake.mounted = true;
    const page = await mountWithFakeList(() => fake);
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.click(ticks[2]);
      await wait(WATCH_MS + 120);
    });
    const settled = fake.calls.length;
    await act(async () => {
      fake.options.exact = 1200;
      await wait(120);
    });
    expect(fake.calls).toHaveLength(settled);
  });

  test("连点两个刻度：上一次的看护作废，以最后一次为准", async () => {
    const fake = fakeList({ offsets: OFFSETS_84, viewport: 700, position: { index: 0, offset: 0 }, exact: (index) => index * 100 });
    fake.mounted = true;
    const page = await mountWithFakeList(() => fake);
    const ticks = page.queryAllByTestId(/^message-rail-tick-/);
    await act(async () => {
      fireEvent.click(ticks[2]); // 目标行下标 4 → 贴齐位 400
      await wait(40);
      fireEvent.click(ticks[0]); // 目标行下标 0 → 贴齐位 0
      await wait(40);
      // 第一个目标上方的内容变了（下标 4 的贴齐位挪到 500）：上一次的看护已经作废
      fake.options.exact = (index) => (index === 4 ? 500 : index * 100);
      await wait(WATCH_MS + 60);
    });
    const tops = fake.calls.filter((call) => call.kind === "top");
    expect(tops).toEqual([
      { kind: "top", y: 400, animated: true },
      { kind: "top", y: 0, animated: true },
    ]);
  });

  test("卸载时看护收干净：输入监听摘掉、帧回调取消", async () => {
    const add = window.addEventListener.bind(window);
    const remove = window.removeEventListener.bind(window);
    const added: string[] = [];
    const removed: string[] = [];
    window.addEventListener = ((type: string, ...rest: unknown[]) => {
      added.push(type);
      return (add as (...args: unknown[]) => void)(type, ...rest);
    }) as typeof window.addEventListener;
    window.removeEventListener = ((type: string, ...rest: unknown[]) => {
      removed.push(type);
      return (remove as (...args: unknown[]) => void)(type, ...rest);
    }) as typeof window.removeEventListener;
    try {
      const fake = fakeList({ offsets: OFFSETS_84, viewport: 700, position: { index: 0, offset: 0 }, exact: 400 });
      fake.mounted = true;
      const page = await mountWithFakeList(() => fake);
      const ticks = page.queryAllByTestId(/^message-rail-tick-/);
      await act(async () => {
        fireEvent.click(ticks[2]);
        await wait(40);
      });
      expect(added.filter((type) => type === "wheel").length).toBe(1);
      await act(async () => {
        page.unmount();
        await wait(40);
      });
      expect(removed.filter((type) => type === "wheel").length).toBe(1);
    } finally {
      window.addEventListener = add;
      window.removeEventListener = remove;
    }
  });

  test("恒显示：有刻度就渲染（宽度门退役，窄容器也不隐藏），enabled 位随 hasTicks 翻转", async () => {
    const entries = [
      { kind: "user", id: "u0", text: "一" },
      { kind: "user", id: "u1", text: "二" },
    ] as unknown as Entry[];
    const enabled: boolean[] = [];
    const element = (rows: Entry[]) => (
      <MessageRail
        entries={() => rows}
        streaming={() => false}
        list={() => null}
        scroll={() => null}
        onEnabled={(on) => enabled.push(on)}
      />
    );
    const view = render(element(entries));
    // 旧宽度门（容器 <640 常驻隐藏）已退役：nav 常驻可见、无隐显过渡
    const nav = view.queryByTestId("message-rail")!;
    expect(nav).not.toBeNull();
    expect(nav.style.opacity).toBe("");
    expect(view.queryAllByTestId(/^message-rail-tick-/).length).toBe(2);
    expect(enabled[enabled.length - 1]).toBe(true);
    // 没有提问：rail 卸载、enabled 位回落（页面侧左内边距让位随之撤销）
    view.rerender(element([]));
    expect(view.queryByTestId("message-rail")).toBeNull();
    expect(enabled[enabled.length - 1]).toBe(false);
  });
});

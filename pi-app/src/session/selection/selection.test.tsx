/**
 * 对话批注（selection comment）的 v2 组件与集成测试（v1
 * selection-comments.test.tsx 的逐条移植，断言意图不变；驱动方式随实现调整：
 * 不经 v1 的 ChatView / ChatComposer，直接渲染 session/selection/ 的组件）：
 * - 选区门禁（纯函数）与文字锚点的描述/还原/失效判定（happy-dom 构造 DOM）；
 * - 编辑卡：编号与标题、Enter 保存 / Esc 取消 / 点外取消 / 保存被拒不关卡、
 *   IME 组合中的 Enter/Esc 不生效；
 * - chip 行：空作用域不渲染、头行计数、移除、悬停同步、「添加评论」请求；
 * - 转录落条：userselect 尾块在唯一入口剥掉（可见正文 + quotes 两路一致）；
 * - 发送道：send/排队投递的线上文本带尾块，乐观行与暂存条目只带可见正文；
 * - 已发送灰标：sentMarkItems 的盖住/去重、正文灰色标记的形态与悬停 tooltip；
 * - 删除撤销窗：chip 删除弹 toast、撤销按原位恢复、超时真删、超限拒绝；
 * - 失锚剪除：快照重投影（retrySession）后来源行没了的批注与灰标各自剪除；
 * - 行种类放行：用户行/工具卡的选区出工具条，通知行不出；公式选区的
 *   lineRectsOf 整体归并；
 * - 编辑卡跟随滚动：滚动后从正文锚点重解位置（解不出钉在原位）。
 *
 * v1 的「composer chips 与发送」用例经 CM6 编辑器驱动；composer 是并行任务的
 * 交付面，这里改经 store 的 send（composer 提交道的同一落点）驱动，意图不变：
 * 提交取走整表作用域 → 线上文本带尾块、chip 行消失。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useRef, type ReactNode } from "react";
import { appendUserSelectTail, type UserSelectQuote } from "@steer/pi-contracts";
import { FakeSessionBridge } from "../../bridge/fake";
import { reduceEntry, reduceEvent, emptyTranscript, type UserEntry, type Entry } from "../../store/transcript";
import { bindBridge, queueMessage, resetStore, retrySession, send, stagingFor, viewFor } from "../../store/sessions";
import {
  appendSelectionComment,
  pruneSelectionCommentsBySources,
  recordSentSelectionComments,
  resetSelectionComments,
  selectionCommentsFor,
  sentSelectionCommentsFor,
  setHoveredSelectionComment,
  subscribeHoveredSelectionComment,
  requestSelectionCommentEdit,
  subscribeSelectionCommentEdit,
  takeSelectionComments,
  type SelectionCommentItem,
} from "../../store/selection-comments";
import { dismissToast, ToastHost } from "@/components/ui/toast";
import { setLocale } from "@/ui/i18n";
import { captureTextAnchor, lineRectsOf, normalizeAnchorText, resolveTextAnchor } from "@/session/selection-comments/anchor";
import { gateSelection, isAnnotatableRow } from "@/session/selection-comments/gating";
import { anchoredPosition } from "@/session/selection-comments/position";
import { SelectionCommentLayer } from "./layer";
import { SelectionAnnotationMarks, sentMarkItems } from "./marks";
import { SelectionCommentEditorCard } from "./editor-card";
import { NumberBadge } from "./number-badge";
import { SelectionCommentChipRow, deleteSelectionCommentWithUndo, ANNOTATION_UNDO_MS } from "./chips";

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

const STATE_DATA = {
  model: { id: "m1", name: "M1", api: "a", provider: "p1", baseUrl: "x", input: ["text"], cost: {}, contextWindow: 1000, maxTokens: 100, reasoning: false },
  thinkingLevel: "off",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "all",
  followUpMode: "all",
  sessionId: SESSION,
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};

beforeEach(() => {
  resetStore();
  resetSelectionComments();
  dismissToast();
  setLocale("zh-CN");
});
afterEach(() => {
  cleanup();
  setHoveredSelectionComment(null);
  dismissToast();
});

// --- 门禁（纯函数） -------------------------------------------------------------

describe("gateSelection", () => {
  const ok = { sameRow: true, supportedRow: true, text: "被选的原文" };
  test("同行 + 非空 + 未超限 → ok", () => {
    expect(gateSelection(ok)).toBe("ok");
  });
  test("跨行 / 非助手行 / 空白文本 → ineligible", () => {
    expect(gateSelection({ ...ok, sameRow: false })).toBe("ineligible");
    expect(gateSelection({ ...ok, supportedRow: false })).toBe("ineligible");
    expect(gateSelection({ ...ok, text: "   \n " })).toBe("ineligible");
  });
  test("单条超 8000 字符 → single（工具条显示警告而非按钮）", () => {
    expect(gateSelection({ ...ok, text: "长".repeat(8001) })).toBe("single");
    expect(gateSelection({ ...ok, text: "长".repeat(8000) })).toBe("ok");
  });
});

// --- 文字锚点 -------------------------------------------------------------------

function rowOf(html: string): HTMLElement {
  const row = document.createElement("div");
  row.setAttribute("data-list-key", "assistant:1");
  row.innerHTML = html;
  document.body.appendChild(row);
  return row;
}

function rangeOfText(node: Text, from: number, to: number): Range {
  const range = document.createRange();
  range.setStart(node, from);
  range.setEnd(node, to);
  return range;
}

describe("text anchor", () => {
  test("描述与还原对称：同一句话出现多次时偏移指到真正框的那一处", () => {
    const row = rowOf("<p>重复词 重复词</p><p><strong>加粗</strong> 尾巴</p>");
    const strong = row.querySelector("strong")!.firstChild as Text;
    // 「加粗」这个词（第二行内的加粗节点），不是正文里别的同形词
    const range = rangeOfText(strong, 0, 2);
    const anchor = captureTextAnchor(row, range);
    expect(anchor).not.toBeNull();
    expect(anchor!.text).toBe(normalizeAnchorText(range.toString()));
    const resolved = resolveTextAnchor(row, anchor!);
    expect(resolved).not.toBeNull();
    expect(normalizeAnchorText(resolved!.toString())).toBe(anchor!.text);
    row.remove();
  });

  test("跨元素与跨段的选区也能描述（块间换行不参与比较）", () => {
    const row = rowOf("<p>第一段</p><p>第二段</p>");
    const first = row.querySelector("p")!.firstChild as Text;
    const second = row.querySelectorAll("p")[1]!.firstChild as Text;
    const range = document.createRange();
    range.setStart(first, 1);
    range.setEnd(second, 3);
    const anchor = captureTextAnchor(row, range);
    expect(anchor).not.toBeNull();
    const resolved = resolveTextAnchor(row, anchor!);
    expect(normalizeAnchorText(resolved!.toString())).toBe(normalizeAnchorText(range.toString()));
    row.remove();
  });

  test("内容变了 → 锚点失效返回 null（标记隐藏而非错位）", () => {
    const row = rowOf("<p>流式还没写完的部分</p>");
    const node = row.querySelector("p")!.firstChild as Text;
    const anchor = captureTextAnchor(row, rangeOfText(node, 0, 6))!;
    node.data = "流式重写后的完全不同内容";
    expect(resolveTextAnchor(row, anchor)).toBeNull();
    row.remove();
  });

  test("行没挂载（另一行同内容）不画错位置：行元素缺失由调用方跳过，行内容不同则 null", () => {
    const row = rowOf("<p>甲行的选区文字</p>");
    const node = row.querySelector("p")!.firstChild as Text;
    const anchor = captureTextAnchor(row, rangeOfText(node, 0, 4))!;
    const other = rowOf("<p>乙行完全不同的文字</p>");
    expect(resolveTextAnchor(other, anchor)).toBeNull();
    row.remove();
    other.remove();
  });

  test("端点不在行内 → null", () => {
    const row = rowOf("<p>行内文字</p>");
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    const range = document.createRange();
    range.selectNodeContents(outside);
    expect(captureTextAnchor(row, range)).toBeNull();
    row.remove();
    outside.remove();
  });
});

// --- 浮层定位（纯函数） ----------------------------------------------------------

describe("anchoredPosition", () => {
  const anchor = { center: 200, top: 100, bottom: 120 };
  test("放得下时贴在上方居中", () => {
    const placed = anchoredPosition({ width: 80, height: 30 }, anchor);
    expect(placed.side).toBe("above");
    expect(placed.left).toBe(160);
    expect(placed.top).toBe(62);
  });
  test("上方放不下翻到下方；左右钳在视口内", () => {
    const placed = anchoredPosition({ width: 80, height: 200 }, { center: 20, top: 100, bottom: 120 });
    expect(placed.side).toBe("below");
    expect(placed.left).toBe(12);
  });
});

// --- 编辑卡 ---------------------------------------------------------------------

describe("SelectionCommentEditorCard", () => {
  const anchorPoint = { center: 300, top: 100, bottom: 120 };

  function mountCard(overrides: Partial<Parameters<typeof SelectionCommentEditorCard>[0]> = {}) {
    return render(
      <SelectionCommentEditorCard
        mode="add"
        number={1}
        variant="pending"
        anchor={anchorPoint}
        quote="被批注的原文"
        onSave={() => true}
        onCancel={() => {}}
        {...overrides}
      />,
    );
  }

  test("编号气泡与批注原文一行截断；标题语义只留 aria-label", () => {
    const page = mountCard({ quote: "这一段是要被批注的原文，超长时会截断显示省略号" });
    const card = page.getByTestId("selection-comment-card");
    expect(card.getAttribute("aria-label")).toBe("添加注释 · 评论可选");
    expect(card.textContent).not.toContain("添加注释");
    const quote = page.getByTestId("selection-comment-quote");
    expect(quote.textContent).toContain("这一段是要被批注的原文");
    expect(quote.getAttribute("title")).toBe("这一段是要被批注的原文，超长时会截断显示省略号");
    expect(quote.className).toContain("truncate");
  });

  test("长原文：卡内显示全文，title 截到 200 字符加省略号", () => {
    const long = "字".repeat(300);
    const page = mountCard({ quote: long });
    const quote = page.getByTestId("selection-comment-quote");
    expect(quote.textContent).toBe(long);
    const title = quote.getAttribute("title") ?? "";
    expect(title).toBe(`${"字".repeat(200)}…`);
  });

  test("quote 为空串：头部只有编号气泡（防御分支）", () => {
    const page = mountCard({ quote: "" });
    expect(page.queryByTestId("selection-comment-quote")).toBeNull();
  });

  test("保存道只走 placeholder 与读屏描述，无可见说明行", () => {
    const page = mountCard();
    const input = page.getByTestId("selection-comment-input") as HTMLTextAreaElement;
    expect(input.getAttribute("placeholder")).toContain("留空仅引用");
    // 描述 id 由 useId 生成（同文档多卡不撞），经 describedby 回读解析
    const hintId = input.getAttribute("aria-describedby") ?? "";
    expect(hintId).not.toBe("");
    const hint = document.getElementById(hintId);
    expect(hint?.textContent).toContain("留空保存即仅引用");
    expect(hint?.textContent).toContain("Shift+Enter");
    // 卡内唯一承载提示的节点是 visually-hidden 的（1px 绝对定位 + overflow hidden，
    // jsdom 会丢 clip 属性，断言它保留的隐藏要素），可见文本无说明行
    const hintStyle = hint?.getAttribute("style") ?? "";
    expect(hintStyle).toContain("position: absolute");
    expect(hintStyle).toContain("width: 1px");
    expect(hintStyle).toContain("overflow: hidden");
  });

  test("Enter 保存（trim 后的评论）；Esc 取消；点卡外取消", () => {
    const saved: { current: string | null } = { current: null };
    const cancelled: { current: number } = { current: 0 };
    const page = mountCard({
      onSave: (comment) => ((saved.current = comment), true),
      onCancel: () => (cancelled.current += 1),
    });
    const input = page.getByTestId("selection-comment-input") as HTMLTextAreaElement;
    act(() => fireEvent.change(input, { target: { value: "  这里写错了  " } }));
    act(() => fireEvent.keyDown(input, { key: "Enter", bubbles: true, cancelable: true }));
    expect(saved.current).toBe("这里写错了");
    expect(cancelled.current).toBe(0);
    act(() => fireEvent.keyDown(input, { key: "Escape", bubbles: true, cancelable: true }));
    expect(cancelled.current).toBe(1);
    act(() => fireEvent.pointerDown(document.body, { bubbles: true }));
    expect(cancelled.current).toBe(2);
  });

  test("IME 组合中的 Enter 不保存（isComposing / keyCode 229 门）", () => {
    const saved: { current: string | null } = { current: null };
    const page = mountCard({ onSave: (comment) => ((saved.current = comment), true) });
    const input = page.getByTestId("selection-comment-input") as HTMLTextAreaElement;
    act(() => fireEvent.change(input, { target: { value: "选字中的文本" } }));
    // keyCode 229：组合中的合成 keydown
    act(() => fireEvent.keyDown(input, { key: "Enter", keyCode: 229, bubbles: true, cancelable: true }));
    expect(saved.current).toBeNull();
    // isComposing：真实组合事件
    const composing = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(composing, "isComposing", { value: true });
    act(() => {
      input.dispatchEvent(composing);
    });
    expect(saved.current).toBeNull();
    // 组合结束后 Enter 恢复保存
    act(() => fireEvent.keyDown(input, { key: "Enter", bubbles: true, cancelable: true }));
    expect(saved.current).toBe("选字中的文本");
  });

  test("留空保存 = 纯引用（comment 为空串）", () => {
    const saved: { current: string | null } = { current: null };
    const page = mountCard({ onSave: (comment) => ((saved.current = comment), true) });
    act(() => fireEvent.keyDown(page.getByTestId("selection-comment-input"), { key: "Enter", bubbles: true, cancelable: true }));
    expect(saved.current).toBe("");
  });

  test("保存被拒：卡片不关、输入保留、错误可见", () => {
    const page = mountCard({ error: "批注已满（最多 8 条），先移除一条再试", onSave: () => false });
    expect(page.getByTestId("selection-comment-error").textContent).toContain("批注已满");
    const input = page.getByTestId("selection-comment-input") as HTMLTextAreaElement;
    act(() => fireEvent.change(input, { target: { value: "没保存上的评论" } }));
    act(() => fireEvent.keyDown(input, { key: "Enter", bubbles: true, cancelable: true }));
    expect(page.getByTestId("selection-comment-input")).not.toBeNull();
    expect((page.getByTestId("selection-comment-input") as HTMLTextAreaElement).value).toBe("没保存上的评论");
  });

  test("编辑态无任何按钮、初值正确；读屏描述给清空语义", () => {
    const page = mountCard({
      mode: "edit",
      variant: "comment",
      quote: "已有批注的原文",
      initialComment: "已有评论",
    });
    expect(page.queryByTestId("selection-comment-delete")).toBeNull();
    expect(page.queryByTestId("selection-comment-cancel")).toBeNull();
    expect(page.queryByTestId("selection-comment-save")).toBeNull();
    expect(page.getByTestId("selection-comment-card").getAttribute("aria-label")).toBe("编辑注释");
    expect(page.getByTestId("selection-comment-quote").textContent).toContain("已有批注的原文");
    expect((page.getByTestId("selection-comment-input") as HTMLTextAreaElement).value).toBe("已有评论");
    const editHintId = (page.getByTestId("selection-comment-input") as HTMLTextAreaElement).getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(editHintId)?.textContent).toContain("清空评论保存即回到纯引用");
  });

  test("Esc 在输入框外同样取消（容器捕获道）；IME 组合中的 Esc 不关卡", () => {
    const cancelled: { current: number } = { current: 0 };
    mountCard({ onCancel: () => (cancelled.current += 1) });
    const esc = (isComposing: boolean) => {
      const evt = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      Object.defineProperty(evt, "isComposing", { value: isComposing });
      document.dispatchEvent(evt);
    };
    // 焦点落在卡头/原文行（body）时容器道收口
    act(() => esc(false));
    expect(cancelled.current).toBe(1);
    // IME 组合中的 Esc 是选字取消，不关卡
    act(() => esc(true));
    expect(cancelled.current).toBe(1);
  });

  test("评论上限 2000（textarea maxLength）", () => {
    const page = mountCard();
    expect((page.getByTestId("selection-comment-input") as HTMLTextAreaElement).getAttribute("maxlength")).toBe("2000");
  });

  test("NumberBadge 变体形态：comment 实心 info、quote 空心、pending 虚线、sent 中性灰", () => {
    const page = render(
      <>
        <NumberBadge value={1} variant="comment" />
        <NumberBadge value={2} variant="quote" />
        <NumberBadge value={3} variant="pending" />
        <NumberBadge value={4} variant="sent-comment" />
        <NumberBadge value={5} variant="sent-quote" />
      </>,
    );
    const [comment, quote, pending, sentComment, sentQuote] = Array.from(document.querySelectorAll("span[aria-hidden=true]")) as HTMLElement[];
    expect(comment!.style.backgroundColor).toContain("var(--info)");
    expect(comment!.style.color).toContain("var(--info-foreground)");
    expect(quote!.style.backgroundColor).toBe("transparent");
    // happy-dom 的 style 简写解析对 var() 值不可靠（会串位），断言稳定部分：
    // quote 空心 = 1px 实线 + info 描边；pending 虚线预占
    const quoteStyle = quote!.getAttribute("style") ?? "";
    expect(quoteStyle).toContain("border: 1px solid");
    expect(quoteStyle).toContain("border-color: var(--info)");
    const pendingStyle = pending!.getAttribute("style") ?? "";
    expect(pendingStyle).toContain("border: 1px dashed");
    expect(sentComment!.style.backgroundColor).toContain("var(--muted-foreground)");
    expect(sentQuote!.style.color).toContain("var(--muted-foreground)");
    // 气泡恒 aria-hidden + tabular-nums
    for (const badge of [comment, quote, pending, sentComment, sentQuote]) {
      expect(badge!.getAttribute("aria-hidden")).toBe("true");
      expect(badge!.className).toContain("tabular-nums");
    }
    page.unmount();
  });
});

// --- chip 行 --------------------------------------------------------------------

describe("SelectionCommentChipRow", () => {
  function item(text: string, comment?: string): Parameters<typeof appendSelectionComment>[1] {
    return { messageId: "assistant:1", text, ...(comment ? { comment } : {}) };
  }

  test("空作用域不渲染", () => {
    const page = render(<SelectionCommentChipRow sessionId={SESSION} />);
    expect(page.queryByTestId("selection-chip-row")).toBeNull();
  });

  test("头行点名数量；编号 = 列表位置；有评论加重显示", () => {
    appendSelectionComment(SESSION, item("第一段"));
    appendSelectionComment(SESSION, item("第二段", "这里要改"));
    const page = render(<SelectionCommentChipRow sessionId={SESSION} />);
    expect(page.getByTestId("selection-chip-header").textContent).toContain("2 条批注");
    expect(page.getByTestId("selection-chip-1").textContent).toContain("第一段");
    expect(page.getByTestId("selection-chip-2").textContent).toContain("第二段");
    expect(page.getByTestId("selection-chip-comment-2").textContent).toBe("这里要改");
    expect(page.queryByTestId("selection-chip-comment-1")).toBeNull();
    // 无评论的行给「添加评论」入口
    expect(page.getByTestId("selection-chip-add-comment-1")).not.toBeNull();
    // 有评论的行不重复给入口
    expect(page.queryByTestId("selection-chip-add-comment-2")).toBeNull();
  });

  test("移除一条后编号重排", () => {
    appendSelectionComment(SESSION, item("甲"));
    appendSelectionComment(SESSION, item("乙"));
    const page = render(<SelectionCommentChipRow sessionId={SESSION} />);
    act(() => fireEvent.click(page.getByTestId("selection-chip-remove-1")));
    expect(page.getByTestId("selection-chip-1").textContent).toContain("乙");
    expect(page.queryByTestId("selection-chip-2")).toBeNull();
  });

  test("悬停 chip 行写同一个 hoveredId（正文标记据此同步高亮）", () => {
    appendSelectionComment(SESSION, item("甲"));
    const page = render(<SelectionCommentChipRow sessionId={SESSION} />);
    let hovered: string | null = "unset";
    const unsubscribe = subscribeHoveredSelectionComment((id) => (hovered = id));
    const id = selectionCommentsFor(SESSION)[0]!.id;
    act(() => fireEvent.pointerEnter(page.getByTestId("selection-chip-1")));
    expect(hovered).toBe(id);
    act(() => fireEvent.pointerLeave(page.getByTestId("selection-chip-1")));
    expect(hovered).toBeNull();
    unsubscribe();
  });

  test("「添加评论」发编辑请求（带条目 id 与回退位置）", () => {
    appendSelectionComment(SESSION, item("甲"));
    const page = render(<SelectionCommentChipRow sessionId={SESSION} />);
    const seen: { current?: { sessionId: string; itemId: string } } = {};
    const unsubscribe = subscribeSelectionCommentEdit((detail) => {
      seen.current = { sessionId: detail.sessionId, itemId: detail.itemId };
    });
    act(() => fireEvent.click(page.getByTestId("selection-chip-add-comment-1")));
    expect(seen.current?.sessionId).toBe(SESSION);
    expect(seen.current?.itemId).toBe(selectionCommentsFor(SESSION)[0]!.id);
    unsubscribe();
  });
});

// --- 转录落条：userselect 尾块在唯一入口剥掉 --------------------------------------

describe("transcript 尾块解析", () => {
  const quotes: UserSelectQuote[] = [{ text: "被引用的回复", comment: "看这段" }];

  test("message_end（事件路径）：可见正文落 text，引用落 quotes", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, {
      type: "message_end",
      message: { role: "user", content: appendUserSelectTail("我的问题", quotes), timestamp: 1000 },
    } as never);
    const row = state.entries[0] as UserEntry;
    expect(row.kind).toBe("user");
    expect(row.text).toBe("我的问题");
    expect(row.quotes).toEqual(quotes);
  });

  test("快照条目路径同口径", () => {
    const state = reduceEntry(emptyTranscript(), {
      id: "entry-1",
      parentId: null,
      type: "message",
      message: { role: "user", content: appendUserSelectTail("我的问题", quotes), timestamp: 1000 },
    } as never);
    const row = state.entries[0] as UserEntry;
    expect(row.text).toBe("我的问题");
    expect(row.quotes).toEqual(quotes);
  });

  test("没有尾块的用户消息一切照旧", () => {
    const state = reduceEvent(emptyTranscript(), {
      type: "message_end",
      message: { role: "user", content: "普通消息", timestamp: 1000 },
    } as never);
    const row = state.entries[0] as UserEntry;
    expect(row.text).toBe("普通消息");
    expect(row.quotes).toBeUndefined();
  });

  test("坏尾块不剥：正文原样保留（宁可显示原始文本也不丢话）", () => {
    const broken = '正文\n\n# userselect:\n```userselect\nnope\n```';
    const state = reduceEvent(emptyTranscript(), {
      type: "message_end",
      message: { role: "user", content: broken, timestamp: 1000 },
    } as never);
    const row = state.entries[0] as UserEntry;
    expect(row.text).toBe(broken);
    expect(row.quotes).toBeUndefined();
  });
});

// --- 发送道：线上文本带尾块，行与暂存只带可见正文 ----------------------------------

describe("send path with quotes", () => {
  const quotes: SelectionCommentItem[] = [
    { id: "sel:t1", messageId: "assistant:1", text: "被引用的回复", comment: "看这段" },
  ];

  async function mount() {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    return bridge;
  }

  test("send：prompt 线上文本 = 可见正文 + 尾块；乐观行带可见正文与 quotes", async () => {
    const bridge = await mount();
    act(() => send("我的问题", [], quotes));
    const prompt = bridge.sent.map((line) => JSON.parse(line)).find((m) => m.type === "prompt");
    expect(prompt.message).toBe(appendUserSelectTail("我的问题", quotes));
    const row = viewFor(SESSION)?.transcript.entries[0] as UserEntry;
    expect(row.text).toBe("我的问题");
    // 乐观行只带线上形状的引用（作用域元数据 id/messageId/anchor 不进转录行）
    expect(row.quotes).toEqual([{ text: "被引用的回复", comment: "看这段" }]);
  });

  test("排队：暂存条目冻结 quotes（可见正文），落定自动投递时线上文本带尾块", async () => {
    const bridge = await mount();
    event(bridge, { type: "agent_start" });
    await tick();
    act(() => queueMessage("排队的话", [], quotes));
    const staged = stagingFor(SESSION).entries;
    expect(staged).toHaveLength(1);
    expect(staged[0]!.text).toBe("排队的话");
    expect(staged[0]!.quotes).toEqual(quotes);
    // 本轮落定 → 自动投递队首
    event(bridge, { type: "agent_settled", aborted: false, reason: "end_turn", turnIndex: 0, messages: [], pseudoMessages: [] });
    await tick();
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "prompt");
    const last = prompts[prompts.length - 1];
    expect(last.message).toBe(appendUserSelectTail("排队的话", quotes));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });
});

// --- 提交取走整表作用域（v1 经 CM6 编辑器驱动；composer 是并行交付面，这里经
// store 的 send 驱动同一落点） -----------------------------------------------------

describe("提交取走整表作用域", () => {
  test("send 取走整表：prompt 带尾块、chip 行消失", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    appendSelectionComment(SESSION, { messageId: "assistant:1", text: "被引用的回复", comment: "看这段" });
    const page = render(<SelectionCommentChipRow sessionId={SESSION} />);
    await act(async () => {
      await tick();
    });
    expect(page.getByTestId("selection-chip-row")).not.toBeNull();
    act(() => send("我的问题", [], takeSelectionComments(SESSION)));
    await act(async () => {
      await tick();
    });
    const prompt = bridge.sent.map((line) => JSON.parse(line)).find((m) => m.type === "prompt");
    expect(prompt.message).toBe(appendUserSelectTail("我的问题", [{ text: "被引用的回复", comment: "看这段" }]));
    // 整表取走：作用域回空，chip 行消失
    expect(page.queryByTestId("selection-chip-row")).toBeNull();
  });
});

// --- P3 共用：happy-dom 没有布局，矩形手工造 -------------------------------------

interface StubRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function stubRect(left: number, top: number, right: number, bottom: number): StubRect {
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

const realRangeRects = Range.prototype.getClientRects;

/**
 * 伪造 Range 矩形：探测 Range 以其文本内容认领（lineRectsOf 逐文本节点造
 * 探测 Range，toString 即该节点的选区切片）。没命中的返回空表。
 */
function stubRangeRects(table: Array<{ match: string; rects: StubRect[] }>): void {
  Object.defineProperty(Range.prototype, "getClientRects", {
    value: function (this: Range) {
      const text = this.toString();
      return table.find((entry) => text.includes(entry.match))?.rects ?? [];
    },
    configurable: true,
    writable: true,
  });
}

function restoreRangeRects(): void {
  Range.prototype.getClientRects = realRangeRects;
}

/** 构造 root > 行区 > 一条转录行（marks 的宿主是行包装的 parentElement） */
function transcriptDom(html: string, listKey = "assistant:1"): { root: HTMLElement; row: HTMLElement } {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const rows = document.createElement("div");
  root.appendChild(rows);
  const row = document.createElement("div");
  row.setAttribute("data-list-key", listKey);
  rows.appendChild(row);
  row.innerHTML = html;
  // 宿主的矩形给零：层坐标 = 视口坐标，断言直接用桩矩形
  (rows as HTMLElement).getBoundingClientRect = () => stubRect(0, 0, 0, 0) as DOMRect;
  return { root, row };
}

async function settleFrames(ms = 60): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function queryToast(): Element | null {
  return document.body.querySelector("[data-testid=toast]");
}

function anchoredItem(messageId: string, text: string, comment?: string, start = 0): Omit<SelectionCommentItem, "id"> {
  return { messageId, text, ...(comment ? { comment } : {}), anchor: { start, end: start + text.length, text } };
}

// --- 编排层的最小装配：转录根 + 若干行（data-list-key）+ chip 行 -------------------

/** 测试行：id 即 data-list-key，kind 决定门禁，text 是行内可见文字 */
interface TestRow {
  id: string;
  kind: string;
  text: string;
}

/**
 * 最小装配：相对根容器（SelectionCommentLayer 的 rootRef）装几条纯文本行
 * （List 的行包装在真实页面上带 data-list-key={entry.id}，这里同形）、编排层
 * 与其下的 chip 行。EntryRow 是并行任务的交付面，这里渲染自己的文本行。
 */
function Harness(props: { rows: TestRow[]; withChipRow?: boolean; children?: ReactNode }) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const entries = () =>
    props.rows.map((row) => ({ kind: row.kind, id: row.id }) as never as Entry);
  return (
    <div ref={rootRef} data-testid="transcript-root">
      <div data-testid="transcript-rows">
        {props.rows.map((row) => (
          <div key={row.id} data-list-key={row.id}>
            <p>{row.text}</p>
          </div>
        ))}
      </div>
      <SelectionCommentLayer sessionId={SESSION} rootRef={rootRef} entries={entries} />
      {props.withChipRow ? <SelectionCommentChipRow sessionId={SESSION} /> : null}
      {props.children}
    </div>
  );
}

function harnessRoot(): HTMLElement {
  const root = document.querySelector<HTMLElement>('[data-testid="transcript-root"]');
  if (!root) throw new Error("转录根没挂上");
  return root;
}

/** 在指定行内选一段文字并派发 selectionchange（v1 测试同一驱动方式） */
function selectRowText(listKey: string, from = 0, to = 4): void {
  const root = harnessRoot();
  const row = root.querySelector<HTMLElement>(`[data-list-key="${CSS.escape(listKey)}"]`);
  if (!row) throw new Error(`行没挂上：${listKey}`);
  const text = row.querySelector("p")!.firstChild as Text;
  const range = document.createRange();
  range.setStart(text, from);
  range.setEnd(text, to);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
}

function clearSelection(): void {
  window.getSelection()?.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
}

// --- P3 一：已发送灰标 -----------------------------------------------------------

describe("已发送灰标（P3）", () => {
  test("sentMarkItems：同段多次发送只留最新；同处有现批注被盖住", () => {
    const sent: SelectionCommentItem[] = [
      { id: "sel:old", messageId: "assistant:1", text: "同一段", anchor: { start: 0, end: 3, text: "同一段" } },
      { id: "sel:new", messageId: "assistant:1", text: "同一段", anchor: { start: 0, end: 3, text: "同一段" }, comment: "补发的评论" },
      { id: "sel:other", messageId: "assistant:2", text: "另一段", anchor: { start: 5, end: 8, text: "另一段" } },
    ];
    const live: SelectionCommentItem[] = [
      { id: "sel:live", messageId: "assistant:2", text: "另一段", anchor: { start: 5, end: 8, text: "另一段" } },
    ];
    const kept = sentMarkItems(sent, live);
    expect(kept.map((item) => item.id)).toEqual(["sel:new"]);
  });

  test("正文灰标：形态换灰、气泡不可点开编辑、悬停 title 带发送时原文与评论", async () => {
    const { root } = transcriptDom("<p>被引用的原文段落</p>");
    recordSentSelectionComments(SESSION, [
      { id: "sel:s1", messageId: "assistant:1", text: "被引用的原文段落", comment: "当时的评论", anchor: { start: 0, end: 8, text: "被引用的原文段落" } },
    ]);
    stubRangeRects([{ match: "被引用的原文段落", rects: [stubRect(40, 100, 200, 118)] }]);
    try {
      const page = render(
        <SelectionAnnotationMarks
          rootRef={{ current: root }}
          items={[]}
          sentItems={sentSelectionCommentsFor(SESSION)}
          onActivate={() => {}}
        />,
      );
      await settleFrames();
      const hit = page.getByTestId("selection-sent-mark-1");
      // 不可点开编辑：不是 button，只有 title 提示
      expect(hit.getAttribute("role")).toBeNull();
      expect(hit.getAttribute("title")).toContain("已随消息发送");
      expect(hit.getAttribute("title")).toContain("被引用的原文段落");
      expect(hit.getAttribute("title")).toContain("当时的评论");
      // 灰标形态：气泡底色是中性灰（muted-foreground），下划线同色
      const badge = hit.parentElement?.querySelector("span") as HTMLElement;
      expect(badge.style.backgroundColor).toContain("muted-foreground");
      const line = document.querySelector("[data-testid=selection-marks] > div > div") as HTMLElement;
      expect(line.style.borderBottom).toContain("muted-foreground");
      expect(page.queryByTestId("selection-mark-1")).toBeNull();
      page.unmount();
    } finally {
      restoreRangeRects();
    }
  });

  test("现批注照常可点开编辑（蓝形态），与灰标互不干扰", async () => {
    const { root } = transcriptDom("<p>被引用的原文段落</p><p>另一段被选文字</p>");
    recordSentSelectionComments(SESSION, [
      { id: "sel:s1", messageId: "assistant:1", text: "被引用的原文段落", anchor: { start: 0, end: 8, text: "被引用的原文段落" } },
    ]);
    appendSelectionComment(SESSION, anchoredItem("assistant:1", "另一段被选文字", "现批注", 8));
    // 现批注盖住同段的灰标：灰标不画
    recordSentSelectionComments(SESSION, [
      { id: "sel:s2", messageId: "assistant:1", text: "另一段被选文字", anchor: { start: 8, end: 15, text: "另一段被选文字" } },
    ]);
    stubRangeRects([
      { match: "被引用的原文段落", rects: [stubRect(40, 100, 200, 118)] },
      { match: "另一段被选文字", rects: [stubRect(40, 300, 200, 318)] },
    ]);
    try {
      const page = render(
        <SelectionAnnotationMarks
          rootRef={{ current: root }}
          items={selectionCommentsFor(SESSION)}
          sentItems={sentSelectionCommentsFor(SESSION)}
          onActivate={() => {}}
        />,
      );
      await settleFrames();
      const live = page.getByTestId("selection-mark-1");
      expect(live.getAttribute("role")).toBe("button");
      const badge = live.parentElement?.querySelector("span") as HTMLElement;
      expect(badge.style.backgroundColor).toContain("info");
      // 同段的灰标被现批注盖住；另一段（现批注没有的）灰标照画
      expect(page.queryByTestId("selection-sent-mark-2")).toBeNull();
      expect(page.getByTestId("selection-sent-mark-1")).not.toBeNull();
      page.unmount();
    } finally {
      restoreRangeRects();
    }
  });

  test("现批注气泡：点击回编辑卡；悬停与 chip 行经 hoveredId 互相高亮", async () => {
    const { root } = transcriptDom("<p>被批注的原文段落</p>");
    appendSelectionComment(SESSION, anchoredItem("assistant:1", "被批注的原文段落", "现批注的评论"));
    stubRangeRects([{ match: "被批注的原文段落", rects: [stubRect(40, 100, 200, 118)] }]);
    try {
      const seen: { current?: string } = {};
      const page = render(
        <SelectionAnnotationMarks
          rootRef={{ current: root }}
          items={selectionCommentsFor(SESSION)}
          onActivate={(id) => (seen.current = id)}
        />,
      );
      await settleFrames();
      const hit = page.getByTestId("selection-mark-1");
      expect(hit.getAttribute("aria-label")).toBe("1");
      act(() => fireEvent.click(hit));
      expect(seen.current).toBe(selectionCommentsFor(SESSION)[0]!.id);
      // 悬停气泡写 store 的 hoveredId（chip 行据它高亮同一批注）
      const tracked: { current: string | null } = { current: "unset" };
      const unsubscribe = subscribeHoveredSelectionComment((id) => (tracked.current = id));
      act(() => fireEvent.pointerEnter(hit));
      expect(tracked.current).toBe(selectionCommentsFor(SESSION)[0]!.id);
      act(() => fireEvent.pointerLeave(hit));
      expect(tracked.current).toBeNull();
      unsubscribe();
      page.unmount();
    } finally {
      restoreRangeRects();
    }
  });
});

// --- P3 二：删除撤销窗 ------------------------------------------------------------

describe("删除撤销窗（ANNOTATION_UNDO_MS=6000）", () => {
  test("chip 删除：立即摘除并弹 toast；点撤销按原位置恢复（编号还原）", async () => {
    appendSelectionComment(SESSION, anchoredItem("assistant:1", "甲", undefined, 0));
    appendSelectionComment(SESSION, anchoredItem("assistant:1", "乙", "中间的评论", 10));
    appendSelectionComment(SESSION, anchoredItem("assistant:1", "丙", undefined, 20));
    const page = render(
      <>
        <SelectionCommentChipRow sessionId={SESSION} />
        <ToastHost />
      </>,
    );
    expect(page.getByTestId("selection-chip-2").textContent).toContain("乙");
    await act(async () => {
      fireEvent.click(page.getByTestId("selection-chip-remove-2"));
    });
    expect(page.getByTestId("selection-chip-2").textContent).toContain("丙");
    expect(page.getByTestId("toast").textContent).toContain("已删除批注");
    await act(async () => {
      fireEvent.click(page.getByTestId("toast-action"));
    });
    expect(page.getByTestId("selection-chip-2").textContent).toContain("乙");
    expect(page.getByTestId("selection-chip-comment-2").textContent).toBe("中间的评论");
    expect(page.queryByTestId("toast")).toBeNull();
  });

  test("超时真删：窗口过后 toast 消失、作用域仍无该条", async () => {
    appendSelectionComment(SESSION, anchoredItem("assistant:1", "甲"));
    const id = selectionCommentsFor(SESSION)[0]!.id;
    act(() => deleteSelectionCommentWithUndo(SESSION, id, { durationMs: 10 }));
    expect(selectionCommentsFor(SESSION)).toHaveLength(0);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(queryToast()).toBeNull();
    expect(selectionCommentsFor(SESSION)).toHaveLength(0);
  });

  test("窗口内作用域又满：撤销被拒并提示限额，不挤掉别的条目", async () => {
    for (let index = 0; index < 8; index += 1) {
      appendSelectionComment(SESSION, anchoredItem("assistant:1", `第${index}段`, undefined, index * 10));
    }
    const head = selectionCommentsFor(SESSION)[0]!.id;
    act(() => deleteSelectionCommentWithUndo(SESSION, head, { durationMs: 5000 }));
    appendSelectionComment(SESSION, anchoredItem("assistant:1", "窗口里新增的段", undefined, 999));
    expect(selectionCommentsFor(SESSION)).toHaveLength(8);
    const page = render(<ToastHost />);
    await act(async () => {
      fireEvent.click(page.getByTestId("toast-action"));
    });
    expect(page.getByTestId("toast").textContent).toContain("批注已满");
    expect(selectionCommentsFor(SESSION)).toHaveLength(8);
    expect(selectionCommentsFor(SESSION)[0]!.text).toBe("第1段");
  });

  test("ANNOTATION_UNDO_MS 导出 6 秒语义", () => {
    expect(ANNOTATION_UNDO_MS).toBe(6000);
  });
});

// --- P3 三：rewind/retry 失锚剪除 --------------------------------------------------

describe("rewind/retry 失锚剪除（P3）", () => {
  const ENTRY_A = {
    id: "entry-1",
    parentId: null,
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: "第一轮回答" }], timestamp: 1000 },
  };
  const ENTRY_B = {
    id: "entry-2",
    parentId: "entry-1",
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: "第二轮回答" }], timestamp: 2000 },
  };
  const ENTRY_D = {
    id: "entry-4",
    parentId: "entry-1",
    type: "message",
    message: { role: "user", content: "重新问", timestamp: 3000 },
  };

  test("快照重投影后来源行没了：作用域批注与已发送灰标各自剪除，活着的行不剪", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [ENTRY_A, ENTRY_B], leafId: "entry-2" });
    await tick();
    expect(viewFor(SESSION)?.transcript.entries.map((row) => row.id)).toEqual(["assistant:1000", "assistant:2000"]);
    // 第一轮挂评论+灰标（rewind 后保留），第二轮同样（rewind 后剪除）；
    // 另有一条锚在快照里还没有的实时行上（不错杀）
    appendSelectionComment(SESSION, anchoredItem("assistant:1000", "第一轮回答", "留下的评论"));
    appendSelectionComment(SESSION, anchoredItem("assistant:2000", "第二轮回答", "这条要被剪", 5));
    appendSelectionComment(SESSION, anchoredItem("assistant:9999", "流式新行上的批注"));
    recordSentSelectionComments(SESSION, [
      { id: "sel:s1", messageId: "assistant:1000", text: "第一轮回答", anchor: { start: 0, end: 5, text: "第一轮回答" } },
      { id: "sel:s2", messageId: "assistant:2000", text: "回答", anchor: { start: 5, end: 7, text: "回答" } },
    ]);
    // rewind：分支换回第一轮之后（entry-2 被删，user:3000 是新问法）
    const replay = retrySession(SESSION);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [ENTRY_A, ENTRY_D], leafId: "entry-4" });
    await act(async () => {
      await replay;
      await tick();
    });
    // mergeSnapshot 会把被删行以带回行身份在转录里多活一阵——所以活性源必须取重建分支
    expect(viewFor(SESSION)?.transcript.entries.map((row) => row.id)).toEqual([
      "assistant:1000",
      "user:3000",
      "assistant:2000",
    ]);
    expect(selectionCommentsFor(SESSION).map((item) => item.text)).toEqual(["第一轮回答", "流式新行上的批注"]);
    expect(sentSelectionCommentsFor(SESSION).map((item) => item.id)).toEqual(["sel:s1"]);
  });

  test("纯引用失锚同剪；快照滞后的实时新行不错杀（known 哨卫）", () => {
    appendSelectionComment(SESSION, { messageId: "assistant:1", text: "冻结文字" });
    appendSelectionComment(SESSION, { messageId: "assistant:9", text: "实时新行" });
    // 第一段曾被见过（known）且不在新分支 → 剪；第二条从没进过快照 → 留
    pruneSelectionCommentsBySources(SESSION, new Set(["assistant:2"]), new Set(["assistant:1"]));
    expect(selectionCommentsFor(SESSION).map((item) => item.text)).toEqual(["实时新行"]);
  });
});

// --- P3 四：行种类放行与公式选区 ----------------------------------------------------

describe("行种类放行（P3）", () => {
  test("isAnnotatableRow：user / assistant / tool / subagent 放行，note 不放行", () => {
    expect(isAnnotatableRow("user")).toBe(true);
    expect(isAnnotatableRow("assistant")).toBe(true);
    expect(isAnnotatableRow("tool")).toBe(true);
    expect(isAnnotatableRow("subagent")).toBe(true);
    expect(isAnnotatableRow("note")).toBe(false);
    expect(isAnnotatableRow("surface")).toBe(false);
  });

  test("用户行与工具卡的选区出工具条；通知行不出（拷贝独立可用）", async () => {
    const page = render(
      <Harness
        rows={[
          { id: "user:1", kind: "user", text: "用户的问题原文" },
          { id: "tool-1", kind: "tool", text: "ls -la 的输出文字" },
          { id: "note-1", kind: "note", text: "一条通知文字" },
        ]}
      />,
    );
    await settleFrames(20);
    selectRowText("user:1");
    await settleFrames();
    expect(page.getByTestId("selection-annotate")).not.toBeNull();
    // 点批注 → 编辑卡（新增态、预占编号 1）
    await act(async () => {
      fireEvent.click(page.getByTestId("selection-annotate"));
    });
    expect(page.getByTestId("selection-comment-card")).not.toBeNull();
    await act(async () => {
      // 点卡外取消（pointerdown 捕获道），再走下一行的选区
      fireEvent.pointerDown(document.body);
      clearSelection();
    });
    await settleFrames();
    expect(page.queryByTestId("selection-comment-card")).toBeNull();
    // 工具卡的文本面同样可批注
    selectRowText("tool-1");
    await settleFrames();
    expect(page.getByTestId("selection-annotate")).not.toBeNull();
    await act(async () => {
      clearSelection();
    });
    await settleFrames();
    // 通知行不批注：批注门禁拦下，但拷贝独立价值——仅拷贝工具条
    selectRowText("note-1");
    await settleFrames();
    expect(page.queryByTestId("selection-annotate")).toBeNull();
    expect(page.getByTestId("selection-copy")).not.toBeNull();
    page.unmount();
  });
});

describe("公式选区的下划线归并（lineRectsOf）", () => {
  test("公式整体一个矩形（不按字符碎片画线），同行文字并成一条", () => {
    document.body.innerHTML = '<div><p id="para">前后 <span class="katex">𝑥²</span> 后文</p></div>';
    const para = document.getElementById("para")!;
    const formula = para.querySelector(".katex") as HTMLElement;
    formula.getBoundingClientRect = () => stubRect(30, 96, 90, 124) as DOMRect;
    stubRangeRects([
      { match: "前后 ", rects: [stubRect(0, 100, 30, 118)] },
      { match: " 后文", rects: [stubRect(90, 100, 180, 118)] },
      { match: "后", rects: [stubRect(90, 100, 180, 118)] },
      // 公式内部的碎片矩形（若实现误走文本节点分支，会多出这条游离线）
      { match: "𝑥²", rects: [stubRect(30, 300, 40, 318), stubRect(40, 305, 50, 320)] },
    ]);
    try {
      const text = para.firstChild as Text;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(para.lastChild as Text, 2);
      const lines = lineRectsOf(range);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toEqual({ left: 0, right: 180, top: 96, bottom: 124 });
    } finally {
      restoreRangeRects();
      document.body.innerHTML = "";
    }
  });

  test("独立成行的公式（display）自线一条，按从上到下排序", () => {
    document.body.innerHTML = '<div><p id="para1">正文一行</p><p id="para2"><span class="katex">𝑥²</span></p></div>';
    const formula = document.querySelector(".katex") as HTMLElement;
    formula.getBoundingClientRect = () => stubRect(10, 200, 70, 230) as DOMRect;
    stubRangeRects([{ match: "正文一行", rects: [stubRect(0, 100, 60, 118)] }]);
    try {
      const range = document.createRange();
      range.setStart((document.getElementById("para1")!.firstChild as Text).parentNode!, 0);
      range.setEnd(document.getElementById("para1")!.parentNode!, 2);
      const lines = lineRectsOf(range);
      expect(lines.map((line) => line.top)).toEqual([100, 200]);
    } finally {
      restoreRangeRects();
      document.body.innerHTML = "";
    }
  });
});

// --- P3 五：编辑卡跟随滚动 ----------------------------------------------------------

describe("编辑卡跟随滚动（P3）", () => {
  test("滚动后从正文锚点重解位置；锚点解不出钉在原位", async () => {
    const { root, row } = transcriptDom("<p>被引用的原文段落</p>");
    appendSelectionComment(SESSION, anchoredItem("assistant:1", "被引用的原文段落", "有评论的批注"));
    const page = render(
      <SelectionCommentLayer
        sessionId={SESSION}
        rootRef={{ current: root }}
        entries={() => [{ kind: "assistant", id: "assistant:1", text: "被引用的原文段落" }] as never as Entry[]}
      />,
    );
    await settleFrames(20);
    // chip 行请求编辑：正文编号不可见 → 退回 chip 行位置（fallback）
    act(() => {
      requestSelectionCommentEdit({
        sessionId: SESSION,
        itemId: selectionCommentsFor(SESSION)[0]!.id,
        fallback: { center: 500, top: 400, bottom: 420 },
      });
    });
    const card = page.getByTestId("selection-comment-card");
    expect(card.style.left).toBe("500px");
    expect(card.style.top).toBe("392px");
    // 滚动：正文锚点重解到 (40..200, 100..118) → 卡片跟随到新位置
    stubRangeRects([{ match: "被引用的原文段落", rects: [stubRect(40, 100, 200, 118)] }]);
    try {
      await act(async () => {
        row.dispatchEvent(new Event("scroll"));
        await settleFrames();
      });
      expect(card.style.left).toBe("120px");
      expect(card.style.top).toBe("92px");
      // 锚点解不出（行被卸载/流式失效）：钉在上一次的位置，不跳飞
      restoreRangeRects();
      await act(async () => {
        row.dispatchEvent(new Event("scroll"));
        await settleFrames();
      });
      expect(card.style.left).toBe("120px");
      expect(card.style.top).toBe("92px");
    } finally {
      restoreRangeRects();
    }
    page.unmount();
  });
});

// --- 选区工具条 -------------------------------------------------------------------

/** 桩 navigator.clipboard.writeText 记录写入原文（copyText 优先走这条路）；用毕还原 */
function stubClipboard(): { writes: string[]; restore: () => void } {
  const writes: string[] = [];
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (text: string) => {
        writes.push(text);
        return Promise.resolve();
      },
    },
  });
  return {
    writes,
    restore: () => {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    },
  };
}

describe("选区工具条", () => {
  /** 挂最小装配 + 单条转录行；select(listKey, from, to) 选行内文字并派发 selectionchange */
  function mountLayer(rows: TestRow[]) {
    const page = render(<Harness rows={rows} />);
    const select = (listKey: string, from = 0, to = 4) => {
      selectRowText(listKey, from, to);
    };
    return { page, select };
  }

  test("正常选区 → [批注 | 拷贝] 双按钮，aria-label 齐", async () => {
    const { page, select } = mountLayer([{ id: "assistant:1", kind: "assistant", text: "被选的原文段落" }]);
    await settleFrames(20);
    select("assistant:1", 0, 6);
    await settleFrames();
    expect(page.getByTestId("selection-annotate").getAttribute("aria-label")).toBe("批注");
    expect(page.getByTestId("selection-copy").getAttribute("aria-label")).toBe("拷贝");
    expect(page.getByTestId("selection-copy").textContent).toContain("拷贝");
    page.unmount();
  });

  test("拷贝写剪贴板 = 选区纯文本（含换行保真、不 trim）", async () => {
    const clip = stubClipboard();
    try {
      const raw = "  第一行\n第二行  ";
      const { page, select } = mountLayer([{ id: "assistant:1", kind: "assistant", text: raw }]);
      await settleFrames(20);
      select("assistant:1", 0, raw.length);
      await settleFrames();
      await act(async () => {
        fireEvent.click(page.getByTestId("selection-copy"));
      });
      expect(clip.writes).toEqual([raw]);
      page.unmount();
    } finally {
      clip.restore();
    }
  });

  test("拷贝后：flash 反馈、工具条保留、不进编辑卡；接着批注仍开卡", async () => {
    const clip = stubClipboard();
    try {
      const { page, select } = mountLayer([{ id: "assistant:1", kind: "assistant", text: "被选的原文段落" }]);
      await settleFrames(20);
      select("assistant:1", 0, 6);
      await settleFrames();
      await act(async () => {
        fireEvent.click(page.getByTestId("selection-copy"));
      });
      // flash：无障碍名/tooltip 换「已复制」（copy-button 惯例）
      expect(page.getByTestId("selection-copy").getAttribute("aria-label")).toBe("已复制");
      // 工具条保留、不进编辑卡、批注按钮仍在
      expect(page.getByTestId("selection-toolbar")).not.toBeNull();
      expect(page.queryByTestId("selection-comment-card")).toBeNull();
      expect(page.getByTestId("selection-annotate")).not.toBeNull();
      // 900ms 后 flash 回落
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 950));
      });
      expect(page.getByTestId("selection-copy").getAttribute("aria-label")).toBe("拷贝");
      // 拷贝不破坏批注道：点批注仍关条进编辑卡
      await act(async () => {
        fireEvent.click(page.getByTestId("selection-annotate"));
      });
      expect(page.getByTestId("selection-comment-card")).not.toBeNull();
      expect(page.queryByTestId("selection-toolbar")).toBeNull();
      page.unmount();
    } finally {
      clip.restore();
    }
  });

  test("超限选区：警告条在、批注无、拷贝可用且无长度门禁", async () => {
    const clip = stubClipboard();
    try {
      const long = "长".repeat(8001);
      const { page, select } = mountLayer([{ id: "assistant:1", kind: "assistant", text: long }]);
      await settleFrames(20);
      select("assistant:1", 0, long.length);
      await settleFrames();
      expect(page.getByTestId("selection-toolbar-warning")).not.toBeNull();
      expect(page.queryByTestId("selection-annotate")).toBeNull();
      expect(page.getByTestId("selection-copy")).not.toBeNull();
      await act(async () => {
        fireEvent.click(page.getByTestId("selection-copy"));
      });
      expect(clip.writes).toEqual([long]);
      page.unmount();
    } finally {
      clip.restore();
    }
  });

  test("门禁关态（通知行）：批注无、拷贝仍在且可写", async () => {
    const clip = stubClipboard();
    try {
      const { page, select } = mountLayer([{ id: "note-1", kind: "note", text: "一条通知文字" }]);
      await settleFrames(20);
      select("note-1", 0, 6);
      await settleFrames();
      expect(page.queryByTestId("selection-annotate")).toBeNull();
      expect(page.queryByTestId("selection-toolbar-warning")).toBeNull();
      expect(page.getByTestId("selection-copy")).not.toBeNull();
      await act(async () => {
        fireEvent.click(page.getByTestId("selection-copy"));
      });
      expect(clip.writes).toEqual(["一条通知文字"]);
      page.unmount();
    } finally {
      clip.restore();
    }
  });

  test("跨行选区：批注门禁拦、拷贝独立可用（= 选区纯文本）", async () => {
    const clip = stubClipboard();
    try {
      const page = render(
        <Harness
          rows={[
            { id: "assistant:1", kind: "assistant", text: "甲行文字" },
            { id: "assistant:2", kind: "assistant", text: "乙行文字" },
          ]}
        />,
      );
      await settleFrames(20);
      const root = harnessRoot();
      const a = root.querySelector('[data-list-key="assistant:1"] p')!.firstChild as Text;
      const b = root.querySelector('[data-list-key="assistant:2"] p')!.firstChild as Text;
      const range = document.createRange();
      range.setStart(a, 0);
      range.setEnd(b, 4);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const expected = selection.toString();
      document.dispatchEvent(new Event("selectionchange"));
      await settleFrames();
      expect(page.queryByTestId("selection-annotate")).toBeNull();
      expect(page.getByTestId("selection-copy")).not.toBeNull();
      await act(async () => {
        fireEvent.click(page.getByTestId("selection-copy"));
      });
      expect(clip.writes).toEqual([expected]);
      page.unmount();
    } finally {
      clip.restore();
    }
  });

  test("选区消失（清除 / 移出转录）→ 工具条关闭", async () => {
    const { page, select } = mountLayer([{ id: "assistant:1", kind: "assistant", text: "被选的原文段落" }]);
    await settleFrames(20);
    select("assistant:1", 0, 6);
    await settleFrames();
    expect(page.getByTestId("selection-toolbar")).not.toBeNull();
    await act(async () => {
      clearSelection();
    });
    await settleFrames();
    expect(page.queryByTestId("selection-toolbar")).toBeNull();
    // 选区落在转录外（同一 selectionchange 道）：不出工具条
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    outside.innerHTML = "<p>转录外的文字</p>";
    const range = document.createRange();
    range.setStart(outside.querySelector("p")!.firstChild as Text, 0);
    range.setEnd(outside.querySelector("p")!.firstChild as Text, 4);
    await act(async () => {
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await settleFrames();
    expect(page.queryByTestId("selection-toolbar")).toBeNull();
    outside.remove();
    page.unmount();
  });

  test("选区批注进作用域：chip 行与正文标记同批出现（保存道闭环）", async () => {
    const { page, select } = mountLayer([
      { id: "assistant:1", kind: "assistant", text: "被批注的原文段落" },
    ]);
    page.rerender(
      <Harness
        withChipRow
        rows={[{ id: "assistant:1", kind: "assistant", text: "被批注的原文段落" }]}
      />,
    );
    await settleFrames(20);
    select("assistant:1", 0, 8);
    await settleFrames();
    await act(async () => {
      fireEvent.click(page.getByTestId("selection-annotate"));
    });
    const input = page.getByTestId("selection-comment-input") as HTMLTextAreaElement;
    act(() => fireEvent.change(input, { target: { value: "补一句评论" } }));
    act(() => fireEvent.keyDown(input, { key: "Enter", bubbles: true, cancelable: true }));
    await settleFrames();
    // 卡关、chip 行出现同一条批注（无 stub 矩形：正文标记安静跳过，不画错位）
    expect(page.queryByTestId("selection-comment-card")).toBeNull();
    expect(page.getByTestId("selection-chip-row")).not.toBeNull();
    expect(page.getByTestId("selection-chip-comment-1").textContent).toBe("补一句评论");
    expect(page.getByTestId("selection-chip-header").textContent).toContain("1 条批注");
    page.unmount();
  });
});

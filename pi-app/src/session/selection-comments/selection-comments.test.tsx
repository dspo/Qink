/**
 * 对话批注（selection comment）的组件与集成测试：
 * - 选区门禁（纯函数）与文字锚点的描述/还原/失效判定（happy-dom 构造 DOM）；
 * - 编辑卡：编号与标题、Enter 保存 / Esc 取消 / 点外取消 / 保存被拒不关卡；
 * - chip 行：空作用域不渲染、头行计数、移除、悬停同步、「添加评论」请求；
 * - 转录落条：userselect 尾块在唯一入口剥掉（可见正文 + quotes 两路一致）；
 * - 发送道：send/排队投递的线上文本带尾块，乐观行与暂存条目只带可见正文。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { appendUserSelectTail, type UserSelectQuote } from "@steer/pi-contracts";
import { EditorView } from "@codemirror/view";
import { FakeSessionBridge } from "../../bridge/fake";
import { ChatComposer } from "../composer/input";
import { SelectionCommentChipRow } from "./chip-row";
import { SelectionCommentEditorCard } from "./editor-card";
import { captureTextAnchor, normalizeAnchorText, resolveTextAnchor } from "./anchor";
import { gateSelection } from "./gating";
import { anchoredPosition } from "./position";
import {
  appendSelectionComment,
  resetSelectionComments,
  selectionCommentsFor,
  setHoveredSelectionComment,
  subscribeHoveredSelectionComment,
  subscribeSelectionCommentEdit,
  type SelectionCommentItem,
} from "../../store/selection-comments";
import { reduceEntry, reduceEvent, emptyTranscript, type UserEntry } from "../../store/transcript";
import { bindBridge, queueMessage, resetStore, send, stagingFor, viewFor } from "../../store/sessions";
import { setLocale } from "../../ui/i18n";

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
  setLocale("zh-CN");
});
afterEach(() => {
  cleanup();
  setHoveredSelectionComment(null);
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
        onSave={() => true}
        onCancel={() => {}}
        {...overrides}
      />,
    );
  }

  test("编号气泡与「添加注释 · 评论可选」标题", () => {
    const page = mountCard();
    expect(page.getByTestId("selection-comment-card").getAttribute("aria-label")).toBe("添加注释 · 评论可选");
    expect(page.getByTestId("selection-comment-card").textContent).toContain("添加注释 · 评论可选");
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

  test("编辑态带删除按钮与初值", () => {
    const page = mountCard({
      mode: "edit",
      variant: "comment",
      initialComment: "已有评论",
      onDelete: () => {},
    });
    expect(page.getByTestId("selection-comment-delete")).not.toBeNull();
    expect((page.getByTestId("selection-comment-input") as HTMLTextAreaElement).value).toBe("已有评论");
  });

  test("评论上限 2000（textarea maxLength）", () => {
    const page = mountCard();
    expect((page.getByTestId("selection-comment-input") as HTMLTextAreaElement).getAttribute("maxlength")).toBe("2000");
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

// --- composer 全链路：chip 行随发送清空 -------------------------------------------

describe("composer chips 与发送", () => {
  test("submit 取走整表作用域：prompt 带尾块、chip 行消失", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    appendSelectionComment(SESSION, { messageId: "assistant:1", text: "被引用的回复", comment: "看这段" });
    const page = render(<ChatComposer sessionId={SESSION} />);
    await act(async () => {
      await tick();
    });
    expect(page.getByTestId("selection-chip-row")).not.toBeNull();
    // 打字（CM6 dispatch）并回车（contentDOM keymap 的提交道）
    const host = page.getByTestId("session-editor-host");
    const view = EditorView.findFromDOM(host.firstElementChild as HTMLElement);
    expect(view).not.toBeNull();
    act(() =>
      view!.dispatch({ changes: { from: 0, to: 0, insert: "我的问题" }, selection: { anchor: 4 }, userEvent: "input.type" }),
    );
    act(() =>
      (page.getByTestId("session-input") as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      ),
    );
    await act(async () => {
      await tick();
    });
    const prompt = bridge.sent.map((line) => JSON.parse(line)).find((m) => m.type === "prompt");
    expect(prompt.message).toBe(appendUserSelectTail("我的问题", [{ text: "被引用的回复", comment: "看这段" }]));
    // 整表取走：作用域回空，chip 行消失
    expect(page.queryByTestId("selection-chip-row")).toBeNull();
  });
});

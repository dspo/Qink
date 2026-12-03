/**
 * 批注作用域的单测：追加/去重更新/限额原子性、take/restore 往返、
 * 评论更新与移除、悬停同步的订阅语义。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendSelectionComment,
  pruneSelectionCommentsBySources,
  recordSentSelectionComments,
  removeSelectionComment,
  removeSelectionCommentAt,
  resetSelectionComments,
  restoreSelectionCommentAt,
  restoreSelectionComments,
  SENT_COMMENTS_MAX,
  selectionCommentKey,
  selectionCommentsFor,
  sentSelectionCommentsFor,
  setHoveredSelectionComment,
  subscribeHoveredSelectionComment,
  takeSelectionComments,
  updateSelectionComment,
  type SelectionCommentItem,
} from "./selection-comments";
import { USER_SELECT_MAX_COUNT } from "@steer/pi-contracts";

const SESSION = "s1";

function item(text: string, start: number, comment?: string): Omit<SelectionCommentItem, "id"> {
  return { messageId: "assistant:1", text, anchor: { start, end: start + text.length, text }, ...(comment ? { comment } : {}) };
}

beforeEach(() => resetSelectionComments());
afterEach(() => setHoveredSelectionComment(null));

describe("appendSelectionComment", () => {
  test("新段追加，编号即列表位置", () => {
    expect(appendSelectionComment(SESSION, item("第一段", 0)).ok).toBe(true);
    expect(appendSelectionComment(SESSION, item("第二段", 10, "有评论")).ok).toBe(true);
    const scope = selectionCommentsFor(SESSION);
    expect(scope).toHaveLength(2);
    expect(scope[0]?.text).toBe("第一段");
    expect(scope[1]?.comment).toBe("有评论");
    expect(scope[0]?.id).not.toBe(scope[1]?.id);
  });

  test("同段重复（同 messageId 同区间）= 更新原条目评论，条数不变", () => {
    appendSelectionComment(SESSION, item("同一段", 3, "旧"));
    appendSelectionComment(SESSION, item("同一段", 3, "新"));
    const scope = selectionCommentsFor(SESSION);
    expect(scope).toHaveLength(1);
    expect(scope[0]?.comment).toBe("新");
  });

  test("同段重复不带评论时不覆盖已有评论", () => {
    appendSelectionComment(SESSION, item("同一段", 3, "旧"));
    appendSelectionComment(SESSION, item("同一段", 3));
    expect(selectionCommentsFor(SESSION)[0]?.comment).toBe("旧");
  });

  test("条数已满拒绝且作用域不变", () => {
    for (let index = 0; index < USER_SELECT_MAX_COUNT; index += 1) {
      expect(appendSelectionComment(SESSION, item(`第${index}段`, index * 10)).ok).toBe(true);
    }
    const result = appendSelectionComment(SESSION, item("第9段", 90));
    expect(result).toEqual({ ok: false, reason: "count" });
    expect(selectionCommentsFor(SESSION)).toHaveLength(USER_SELECT_MAX_COUNT);
  });

  test("无锚点的同文重复按文本去重", () => {
    const bare = { messageId: "assistant:1", text: "同文" };
    appendSelectionComment(SESSION, bare);
    appendSelectionComment(SESSION, bare);
    expect(selectionCommentsFor(SESSION)).toHaveLength(1);
    expect(selectionCommentKey(bare)).toBe("assistant:1:同文");
  });
});

describe("update/remove/take/restore", () => {
  test("updateSelectionComment 清空评论回到纯引用", () => {
    appendSelectionComment(SESSION, item("一段", 0, "评论"));
    const id = selectionCommentsFor(SESSION)[0]!.id;
    updateSelectionComment(SESSION, id, "  ");
    const scope = selectionCommentsFor(SESSION);
    expect(scope).toHaveLength(1);
    expect("comment" in scope[0]! ? scope[0]!.comment : undefined).toBeUndefined();
  });

  test("removeSelectionComment 按条移除", () => {
    appendSelectionComment(SESSION, item("甲", 0));
    appendSelectionComment(SESSION, item("乙", 5));
    const first = selectionCommentsFor(SESSION)[0]!.id;
    removeSelectionComment(SESSION, first);
    expect(selectionCommentsFor(SESSION).map((entry) => entry.text)).toEqual(["乙"]);
  });

  test("take 整表取走并清空；restore 送回原条目", () => {
    appendSelectionComment(SESSION, item("甲", 0, "评论"));
    const taken = takeSelectionComments(SESSION);
    expect(taken).toHaveLength(1);
    expect(selectionCommentsFor(SESSION)).toHaveLength(0);
    restoreSelectionComments(SESSION, taken);
    expect(selectionCommentsFor(SESSION)).toEqual(taken);
  });

  test("restore 空表不写信号", () => {
    restoreSelectionComments(SESSION, []);
    expect(selectionCommentsFor(SESSION)).toHaveLength(0);
  });
});

describe("hover sync", () => {
  test("订阅即收到当前值，写入广播", () => {
    let seen: string | null = "unset";
    const unsubscribe = subscribeHoveredSelectionComment((id) => (seen = id));
    expect(seen).toBeNull();
    setHoveredSelectionComment("sel:1");
    expect(seen).toBe("sel:1");
    setHoveredSelectionComment("sel:1");
    unsubscribe();
    setHoveredSelectionComment(null);
  });
});

describe("sent（已发送灰标的内存保留）", () => {
  test("ACK 记账：只收带锚点的条目；作用域与 sent 互不干扰", () => {
    appendSelectionComment(SESSION, item("一段", 0, "评论"));
    const anchored = selectionCommentsFor(SESSION)[0]!;
    const bare: SelectionCommentItem = { id: "sel:bare", messageId: "assistant:1", text: "无锚点的纯引用" };
    recordSentSelectionComments(SESSION, [anchored, bare]);
    const sent = sentSelectionCommentsFor(SESSION);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.id).toBe(anchored.id);
    // 作用域不动（take 是发送路径的事，记账只留灰标取材）
    expect(selectionCommentsFor(SESSION)).toHaveLength(1);
  });

  test("同 id 重发只刷新不重记；超 32 条挤掉最旧", () => {
    for (let index = 0; index < SENT_COMMENTS_MAX + 1; index += 1) {
      const entry: SelectionCommentItem = {
        id: `sel:${index}`,
        messageId: "assistant:1",
        text: `第${index}段`,
        anchor: { start: index * 10, end: index * 10 + 5, text: `第${index}段` },
      };
      recordSentSelectionComments(SESSION, [entry]);
    }
    let sent = sentSelectionCommentsFor(SESSION);
    expect(sent).toHaveLength(SENT_COMMENTS_MAX);
    expect(sent[0]!.id).toBe("sel:1");
    expect(sent[sent.length - 1]!.id).toBe(`sel:${SENT_COMMENTS_MAX}`);
    // 同 id 重发：刷新到最新位置，不产生第二条
    const replayed: SelectionCommentItem = { ...sent[sent.length - 1]!, comment: "重发时补了评论" };
    recordSentSelectionComments(SESSION, [replayed]);
    sent = sentSelectionCommentsFor(SESSION);
    expect(sent).toHaveLength(SENT_COMMENTS_MAX);
    expect(sent[sent.length - 1]!.comment).toBe("重发时补了评论");
  });

  test("失锚剪除：作用域与 sent 各自剪掉来源行不在活性集合里的条目；纯引用同剪", () => {
    appendSelectionComment(SESSION, item("甲", 0, "评论"));
    appendSelectionComment(SESSION, { messageId: "assistant:2", text: "乙", anchor: { start: 0, end: 1, text: "乙" } });
    appendSelectionComment(SESSION, { messageId: "assistant:3", text: "丙纯引用" });
    recordSentSelectionComments(SESSION, [{ id: "sel:s1", messageId: "user:9", text: "旧发送", anchor: { start: 0, end: 4, text: "旧发送" } }]);
    // assistant:2 行被 rewind 删掉，user:9 也不在了；assistant:1、assistant:3 还活着
    pruneSelectionCommentsBySources(SESSION, new Set(["assistant:1", "assistant:3", "user:10"]));
    const scope = selectionCommentsFor(SESSION);
    expect(scope.map((entry) => entry.text)).toEqual(["甲", "丙纯引用"]);
    expect(sentSelectionCommentsFor(SESSION)).toHaveLength(0);
  });
});

describe("删除的撤销窗（摘除快照与原位置恢复）", () => {
  test("removeSelectionCommentAt 交回条目与原位置；restoreSelectionCommentAt 放回原位", () => {
    appendSelectionComment(SESSION, item("甲", 0));
    appendSelectionComment(SESSION, item("乙", 10));
    appendSelectionComment(SESSION, item("丙", 20));
    const middle = selectionCommentsFor(SESSION)[1]!.id;
    const removed = removeSelectionCommentAt(SESSION, middle);
    expect(removed?.item.text).toBe("乙");
    expect(removed?.index).toBe(1);
    expect(selectionCommentsFor(SESSION).map((entry) => entry.text)).toEqual(["甲", "丙"]);
    expect(restoreSelectionCommentAt(SESSION, removed!)).toBe(true);
    expect(selectionCommentsFor(SESSION).map((entry) => entry.text)).toEqual(["甲", "乙", "丙"]);
  });

  test("撤销窗内作用域满了：恢复被拒（返回 false，不挤掉别的条目）", () => {
    for (let index = 0; index < USER_SELECT_MAX_COUNT; index += 1) {
      appendSelectionComment(SESSION, item(`第${index}段`, index * 10));
    }
    const head = selectionCommentsFor(SESSION)[0]!.id;
    const removed = removeSelectionCommentAt(SESSION, head);
    expect(selectionCommentsFor(SESSION)).toHaveLength(USER_SELECT_MAX_COUNT - 1);
    appendSelectionComment(SESSION, item("补位的新段", 500));
    expect(restoreSelectionCommentAt(SESSION, removed!)).toBe(false);
    expect(selectionCommentsFor(SESSION)).toHaveLength(USER_SELECT_MAX_COUNT);
    expect(selectionCommentsFor(SESSION)[0]!.text).toBe("第1段");
  });

  test("撤销窗内同处又批注了同一段：视为撤销成功，不重复插入", () => {
    appendSelectionComment(SESSION, item("同一段", 3, "旧评论"));
    const id = selectionCommentsFor(SESSION)[0]!.id;
    const removed = removeSelectionCommentAt(SESSION, id);
    appendSelectionComment(SESSION, item("同一段", 3, "新评论"));
    expect(restoreSelectionCommentAt(SESSION, removed!)).toBe(true);
    const scope = selectionCommentsFor(SESSION);
    expect(scope).toHaveLength(1);
    expect(scope[0]!.comment).toBe("新评论");
  });

  test("不存在的条目摘除返回 null", () => {
    expect(removeSelectionCommentAt(SESSION, "sel:ghost")).toBeNull();
  });
});

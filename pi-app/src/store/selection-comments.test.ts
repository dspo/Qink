/**
 * 批注作用域的单测：追加/去重更新/限额原子性、take/restore 往返、
 * 评论更新与移除、悬停同步的订阅语义。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendSelectionComment,
  removeSelectionComment,
  resetSelectionComments,
  restoreSelectionComments,
  selectionCommentKey,
  selectionCommentsFor,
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

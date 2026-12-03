/**
 * userselect 尾块契约的单测：组块/解析对称、形状校验的拒绝面、
 * 追加的原子校验（单条/条数/总长/同段去重更新）。
 */
import { describe, expect, test } from "bun:test";
import {
  USER_SELECT_MAX_COMMENT_LENGTH,
  USER_SELECT_MAX_COUNT,
  USER_SELECT_MAX_TEXT_LENGTH,
  USER_SELECT_MAX_TOTAL_LENGTH,
  appendUserSelectItem,
  appendUserSelectTail,
  parseUserSelectTail,
  type UserSelectQuote,
} from "./userselect";

describe("appendUserSelectTail", () => {
  test("没有引用时原样返回", () => {
    expect(appendUserSelectTail("你好", [])).toBe("你好");
    expect(appendUserSelectTail("", [])).toBe("");
  });

  test("引用追加为 # userselect: 尾块，纯引用不带 comment 键", () => {
    const wire = appendUserSelectTail("看这段", [{ text: "被选原文" }, { text: "另一段", comment: "这里写错了" }]);
    expect(wire).toBe(
      '看这段\n\n# userselect:\n```userselect\n[{"text":"被选原文"},{"text":"另一段","comment":"这里写错了"}]\n```',
    );
  });

  test("可见正文为空时尾块自成全文", () => {
    expect(appendUserSelectTail("", [{ text: "t" }])).toBe('# userselect:\n```userselect\n[{"text":"t"}]\n```');
  });

  test("评论已 trim", () => {
    const wire = appendUserSelectTail("x", [{ text: "t", comment: "  好  " }]);
    expect(wire).toContain('"comment":"好"');
  });
});

describe("parseUserSelectTail", () => {
  test("组块→解析对称：可见正文与引用一一还原", () => {
    const quotes: UserSelectQuote[] = [{ text: "第一段" }, { text: "第二段", comment: "批注" }];
    const parsed = parseUserSelectTail(appendUserSelectTail("正文\n多行", quotes));
    expect(parsed.visible).toBe("正文\n多行");
    expect(parsed.quotes).toEqual(quotes);
  });

  test("没有尾块：正文原样、引用为空", () => {
    expect(parseUserSelectTail("普通消息").quotes).toEqual([]);
    expect(parseUserSelectTail("普通消息").visible).toBe("普通消息");
  });

  test("剥块后尾随空白归零", () => {
    const wire = appendUserSelectTail("正文", [{ text: "t" }]);
    expect(parseUserSelectTail(`${wire}  \n`).visible).toBe("正文");
  });

  test("形状不对（多余键/非数组/坏 JSON/空数组/text 缺失）按没有尾块处理", () => {
    const bad = [
      '# userselect:\n```userselect\n{"text":"x"}\n```',
      '# userselect:\n```userselect\nnot-json\n```',
      '# userselect:\n```userselect\n[]\n```',
      '# userselect:\n```userselect\n[{"text":42}]\n```',
      '# userselect:\n```userselect\n[{"text":"x","evil":1}]\n```',
      '# userselect:\n```userselect\n[{"comment":"只有评论"}]\n```',
    ];
    for (const message of bad) {
      const parsed = parseUserSelectTail(`正文\n\n${message}`);
      expect(parsed.visible).toBe(`正文\n\n${message}`);
      expect(parsed.quotes).toEqual([]);
    }
  });

  test("正文里恰好也有一段同形文本时只剥最末尾的块", () => {
    const inner = '# userselect:\n```userselect\n[{"text":"引文"}]\n```';
    const wire = appendUserSelectTail(`我在正文里贴过：\n${inner}`, [{ text: "真引用" }]);
    const parsed = parseUserSelectTail(wire);
    expect(parsed.visible).toContain(inner);
    expect(parsed.quotes).toEqual([{ text: "真引用" }]);
  });
});

describe("appendUserSelectItem", () => {
  const keyOf = (item: { messageId: string; start: number }) => `${item.messageId}:${item.start}`;

  function item(text: string, start: number, comment?: string): UserSelectQuote & { messageId: string; start: number } {
    return { messageId: "m1", start, text, ...(comment ? { comment } : {}) };
  }

  test("新段追加成功", () => {
    const result = appendUserSelectItem([], item("a", 0), keyOf);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.items).toEqual([item("a", 0)]);
  });

  test("单条超限拒绝 single", () => {
    const result = appendUserSelectItem([], item("长".repeat(USER_SELECT_MAX_TEXT_LENGTH + 1), 0), keyOf);
    expect(result).toEqual({ ok: false, reason: "single" });
  });

  test("条数已满拒绝 count", () => {
    const current = Array.from({ length: USER_SELECT_MAX_COUNT }, (_, index) => item(`t${index}`, index));
    const result = appendUserSelectItem(current, item("新", 99), keyOf);
    expect(result).toEqual({ ok: false, reason: "count" });
  });

  test("总长已满拒绝 total（只数 text；单条都在上限内）", () => {
    const chunk = Math.floor(USER_SELECT_MAX_TOTAL_LENGTH / 3);
    const current = [
      item("甲".repeat(USER_SELECT_MAX_TEXT_LENGTH), 0, "评".repeat(USER_SELECT_MAX_COMMENT_LENGTH + 5)),
      item("乙".repeat(chunk), 1),
    ];
    const result = appendUserSelectItem(current, item("丙".repeat(chunk), 2), keyOf);
    expect(result).toEqual({ ok: false, reason: "total" });
  });

  test("同段重复：带评论更新原条目，原子（不算新条目、不触限额）", () => {
    const current = [item("同一段", 3, "旧评论")];
    const result = appendUserSelectItem(current, item("同一段", 3, "新评论"), keyOf);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.duplicate).toBe(true);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]?.comment).toBe("新评论");
    }
  });

  test("同段重复：不带评论的重复不覆盖已有评论", () => {
    const current = [item("同一段", 3, "旧评论")];
    const result = appendUserSelectItem(current, item("同一段", 3), keyOf);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.items[0]?.comment).toBe("旧评论");
  });

  test("同段重复：相同评论原样保留（引用不换身份）", () => {
    const current = [item("同一段", 3, "same")];
    const result = appendUserSelectItem(current, item("同一段", 3, "same"), keyOf);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.items[0]).toBe(current[0]);
  });
});

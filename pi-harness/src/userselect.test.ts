/**
 * 对话批注尾块的宿主侧单测：标题取可见正文（尾块剥掉）、批注引用取形状
 * 校验过的数组、无尾块的消息两路都原样。runtime 的 prompt 道用同一取用面
 * （title.onPrompt(visiblePromptOf(...))）。模型边界投影
 * （projectUserSelectForModel）另验：材料块换框架、批注语义说明只在有
 * 批注时追加、无尾块/坏尾块原样、幂等。
 */
import { describe, expect, test } from "bun:test";
import { appendUserSelectTail, parseUserSelectTail } from "@steer/pi-contracts";
import { projectUserSelectForModel, quotesOfPrompt, visiblePromptOf } from "./userselect";

describe("visiblePromptOf", () => {
  test("剥掉尾块给标题", () => {
    const wire = appendUserSelectTail("修复登录超时", [{ text: "登录超时的堆栈", comment: "看这里" }]);
    expect(visiblePromptOf(wire)).toBe("修复登录超时");
  });

  test("没有尾块的消息原样", () => {
    expect(visiblePromptOf("普通消息")).toBe("普通消息");
    expect(visiblePromptOf("")).toBe("");
  });

  test("尾块坏了不剥（标题宁取原文不空手）", () => {
    const broken = '正文\n\n# userselect:\n```userselect\nnot-json\n```';
    expect(visiblePromptOf(broken)).toBe(broken);
  });
});

describe("quotesOfPrompt", () => {
  test("取回形状校验过的引用", () => {
    const wire = appendUserSelectTail("正文", [{ text: "引用一" }, { text: "引用二", comment: "  批注  " }]);
    expect(quotesOfPrompt(wire)).toEqual([{ text: "引用一" }, { text: "引用二", comment: "批注" }]);
  });

  test("没有尾块就是空数组", () => {
    expect(quotesOfPrompt("普通消息")).toEqual([]);
  });
});

describe("projectUserSelectForModel", () => {
  test("有批注：可见正文不动，尾块换成材料块＋语义说明", () => {
    const wire = appendUserSelectTail("我在哪里能看到计划？", [
      { text: "#3 实施", comment: "我在哪里能看到 #3 的实施计划？" },
    ]);
    const projected = projectUserSelectForModel(wire);
    expect(projected.startsWith("我在哪里能看到计划？\n\n")).toBe(true);
    expect(projected).toContain('<conversation_quote>\n[{"text":"#3 实施","comment":"我在哪里能看到 #3 的实施计划？"}]\n</conversation_quote>');
    expect(projected).toContain("treat the comment as the user's question or instruction about that passage");
    expect(projected).toContain("not selecting it, approving it, or a request to execute it");
    // 投影后不再是 userselect 尾块（UI 解析不吃投影，也不会二次投影）
    expect(parseUserSelectTail(projected).quotes).toEqual([]);
    expect(projectUserSelectForModel(projected)).toBe(projected);
  });

  test("纯引用（无批注）：只换框架，不加语义说明", () => {
    const wire = appendUserSelectTail("这段怎么理解？", [{ text: "被引用的原文" }]);
    const projected = projectUserSelectForModel(wire);
    expect(projected).toBe('这段怎么理解？\n\n<conversation_quote>\n[{"text":"被引用的原文"}]\n</conversation_quote>');
  });

  test("多条引用只要一条有批注就加说明，且只加一次", () => {
    const wire = appendUserSelectTail("正文", [{ text: "引用一" }, { text: "引用二", comment: "看这里" }]);
    const projected = projectUserSelectForModel(wire);
    expect(projected.split("treat the comment").length - 1).toBe(1);
    expect(projected).toContain('{"text":"引用一"}');
    expect(projected).toContain('{"text":"引用二","comment":"看这里"}');
  });

  test("quotes-only（可见正文为空）：材料块打头，不留悬空空行", () => {
    const wire = appendUserSelectTail("", [{ text: "#3 实施", comment: "这是什么？" }]);
    const projected = projectUserSelectForModel(wire);
    expect(projected.startsWith("<conversation_quote>")).toBe(true);
  });

  test("无尾块/坏尾块原样返回", () => {
    expect(projectUserSelectForModel("普通消息")).toBe("普通消息");
    expect(projectUserSelectForModel("")).toBe("");
    const broken = '正文\n\n# userselect:\n```userselect\nnot-json\n```';
    expect(projectUserSelectForModel(broken)).toBe(broken);
  });
});

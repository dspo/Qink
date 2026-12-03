/**
 * 对话批注尾块的宿主侧单测：标题取可见正文（尾块剥掉）、批注引用取形状
 * 校验过的数组、无尾块的消息两路都原样。runtime 的 prompt 道用同一取用面
 * （title.onPrompt(visiblePromptOf(...))）。
 */
import { describe, expect, test } from "bun:test";
import { appendUserSelectTail } from "@steer/pi-contracts";
import { quotesOfPrompt, visiblePromptOf } from "./userselect";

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

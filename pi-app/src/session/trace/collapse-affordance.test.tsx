/**
 * 可折叠行「去尖角」的回归钉（v2 交互定案）：行右侧不再有暗示展开/折叠的
 * chevron 图标——折叠暗示只有颜色语言（静默次要色，hover / 键盘聚焦提亮到
 * 前景色，transition-colors 纯颜色过渡、不带底色），开合状态仍由 aria-expanded
 * 表达并随开合变化。覆盖转录侧的四处触发器：工具行（Trace 通用行）、思考行、
 * ask 结果卡；装载块与上下文组成面板的同类钉分别在各自身上的
 * loadout.test.tsx / context-usage.test.tsx。
 *
 * 类名断言钉的是「暗示的机制」而不是具体像素：触发条必须带 transition-colors
 * 与 hover/focus-visible 的提亮，且不得带 hover 底色（bg-）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { AskResultCard } from "./ask-result-card";
import { ToolBlock } from "./tool-row";
import { ThinkingBlock } from "./thinking";
import { setLocale } from "@/ui/i18n";
import type { AssistantEntry, ToolEntry } from "@/store/transcript";

// happy-dom 下动画 promise 永不完成，Collapsible 的退出动画会卡住不卸载；
// BASE_UI_ANIMATIONS_DISABLED 是 Base UI 的官方开关，让开合动画立即结束。
const globalFlags = globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean };
globalFlags.BASE_UI_ANIMATIONS_DISABLED = true;

/** 触发器内暗示开合的 chevron 图标数（去尖角定案后必须恒为 0） */
function chevronCount(trigger: HTMLElement): number {
  return Array.from(trigger.querySelectorAll("svg")).filter((svg) => /chevron/i.test(svg.getAttribute("class") ?? "")).length;
}

/** 颜色暗示在类名上：颜色过渡 + hover/键盘聚焦提亮，且无 hover 底色 */
function expectColorAffordance(trigger: HTMLElement): void {
  expect(trigger.className).toContain("transition-colors");
  expect(trigger.className).toContain("hover:text-foreground");
  expect(trigger.className).toContain("focus-visible:text-foreground");
  expect(trigger.className).not.toMatch(/hover:bg-/);
}

beforeEach(() => setLocale("zh-CN"));
afterEach(() => cleanup());

describe("工具行触发条：无尖角，颜色暗示", () => {
  let seq = 0;
  function tool(): ToolEntry {
    seq += 1;
    return {
      kind: "tool",
      id: `tool:${seq}`,
      toolCallId: `call-${seq}`,
      title: "bash",
      name: "bash",
      toolKind: "execute",
      status: "completed",
      output: "ok",
      diffs: [],
      rawInput: { command: "echo ok" },
    };
  }

  test("触发条里没有 chevron svg；aria-expanded 随开合变化", () => {
    // entry 必须是同一个对象：开合位按 toolCallId 记在模块表里，每次调用
    // 新建对象会换键，点击就落不到同一行上
    const entry = tool();
    const page = render(<ToolBlock entry={() => entry} isLast={() => false} />);
    const toggle = page.getByTestId("tool-toggle");
    expect(chevronCount(toggle)).toBe(0);
    expectColorAffordance(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => fireEvent.click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("思考行触发条：无尖角，颜色暗示", () => {
  test("触发条里没有 chevron svg；aria-expanded 随开合变化", () => {
    const entry: AssistantEntry = { kind: "assistant", id: "assistant-pin", text: "", thoughts: "第一行\n第二行", pi: { settled: true } };
    const page = render(<ThinkingBlock entry={() => entry} streaming={() => false} />);
    const toggle = page.getByTestId("thinking-toggle-assistant-pin");
    expect(chevronCount(toggle)).toBe(0);
    expectColorAffordance(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => fireEvent.click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("ask 结果卡触发条：无尖角，颜色暗示", () => {
  const QUESTIONS = [
    {
      question: "v1 要覆盖哪些端？",
      header: "范围",
      multiSelect: false,
      options: [{ label: "桌面端", description: "" }],
    },
  ];

  function card() {
    return (
      <AskResultCard
        name="ask_user_question"
        entryId="ask-pin"
        rawInput={{ questions: QUESTIONS }}
        details={{ kind: "cancelled" }}
        status="completed"
        output=""
        isLast={false}
      />
    );
  }

  test("触发条里没有 chevron svg；aria-expanded 随开合变化", () => {
    const page = render(card());
    const toggle = page.getByTestId("ask-result-toggle");
    expect(chevronCount(toggle)).toBe(0);
    expectColorAffordance(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => fireEvent.click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

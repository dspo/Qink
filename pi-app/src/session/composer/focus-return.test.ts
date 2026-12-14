/**
 * 窗口重新获得焦点时输入框拿回焦点的判据：落点在鼠标点过的控件上或没有落点
 * 时拿回；别的文本输入处与键盘导航的落点不动。
 */
import { describe, expect, test } from "bun:test";
import {
  isTextEntry,
  lastInteractionWasKeyboard,
  resetInteractionModality,
  shouldReturnFocusToComposer,
  trackInteractionModality,
} from "./focus-return";
import { afterEach, beforeEach } from "bun:test";

function element(html: string): Element {
  const host = document.createElement("div");
  host.innerHTML = html;
  const el = host.firstElementChild!;
  document.body.append(host);
  return el;
}

const mouse: Probe = { keyboardInteraction: false };
const keyboard: Probe = { keyboardInteraction: true };
type Probe = { keyboardInteraction: boolean };

describe("shouldReturnFocusToComposer", () => {
  test("没有落点，或落回文档体：拿回", () => {
    expect(shouldReturnFocusToComposer({ activeElement: null, ...mouse })).toBe(true);
    expect(shouldReturnFocusToComposer({ activeElement: document.body, ...mouse })).toBe(true);
  });

  test("鼠标点过的按钮与展开过的工具行：拿回", () => {
    const button = element("<button type='button'>展开</button>");
    const toolToggle = element("<button type='button' data-testid='tool-toggle'>命令</button>");
    for (const el of [button, toolToggle]) {
      expect(shouldReturnFocusToComposer({ activeElement: el, ...mouse })).toBe(true);
    }
  });

  test("键盘导航落下的焦点（:focus-visible）：不动", () => {
    const option = element("<div role='option' tabindex='-1'>选项</div>");
    expect(shouldReturnFocusToComposer({ activeElement: option, ...keyboard })).toBe(false);
  });

  test("别的文本输入处：不动，无论是鼠标还是键盘落下的", () => {
    const input = element("<input type='text' />");
    const area = element("<textarea></textarea>");
    const editable = element("<div contenteditable='true'></div>");
    const select = element("<select><option>一</option></select>");
    for (const el of [input, area, editable, select]) {
      expect(shouldReturnFocusToComposer({ activeElement: el, ...mouse })).toBe(false);
    }
  });
});

describe("isTextEntry", () => {
  test("按钮型的 input 不算文本输入处", () => {
    for (const type of ["button", "checkbox", "radio", "file", "range", "color", "submit", "reset"]) {
      expect(isTextEntry(element(`<input type='${type}' />`))).toBe(false);
    }
    for (const type of ["text", "search", "email", "number", ""]) {
      expect(isTextEntry(element(`<input type='${type}' />`))).toBe(true);
    }
    expect(isTextEntry(element("<button>按钮</button>"))).toBe(false);
  });
});

describe("最近一次交互的输入方式", () => {
  beforeEach(() => {
    resetInteractionModality();
    trackInteractionModality();
  });
  afterEach(() => resetInteractionModality());

  test("按键算键盘，指针按下算鼠标；两种事件先后以后到的为准", () => {
    expect(lastInteractionWasKeyboard()).toBe(false);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(lastInteractionWasKeyboard()).toBe(true);
    document.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(lastInteractionWasKeyboard()).toBe(false);
  });
});


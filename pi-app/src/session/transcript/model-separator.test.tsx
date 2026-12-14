/**
 * 模型切换分隔行的组件测试（设计规格 §7）：居中细线 + 小 mono 标签
 * `→ provider/model`，可聚焦，title/aria 给完整名称；键盘聚焦时标签按 §9.5 的
 * 颜色过渡语言提亮；整行 select-none——选区批注锚不到它（浏览器选不中、
 * anchor.ts 的绘制跳过 user-select:none）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { setLocale } from "@/ui/i18n";
import type { ModelChangeEntry } from "@/store/transcript";
import { ModelSeparator } from "./model-separator";

const ENTRY: ModelChangeEntry = { kind: "model", id: "mc_1", provider: "anthropic", modelId: "claude-sonnet-4-5" };

function row(entryValue: ModelChangeEntry = ENTRY) {
  return render(<ModelSeparator entry={() => entryValue} />);
}

beforeEach(() => setLocale("zh-CN"));
afterEach(() => cleanup());

describe("呈现", () => {
  test("标签 `→ provider/model`（等宽、次级墨色），两侧细线", () => {
    const page = row();
    const separator = page.getByTestId("model-separator");
    const label = separator.querySelector("span.font-mono")!;
    expect(label.textContent).toBe("anthropic/claude-sonnet-4-5");
    expect(label.className).toContain("text-muted-foreground");
    expect(label.querySelector("svg")?.classList.contains("lucide-arrow-right")).toBe(true);
    // 居中细线：首尾两段 bg-line
    const rules = Array.from(separator.querySelectorAll(":scope > span")).filter((span) => span.className.includes("bg-line"));
    expect(rules.length).toBe(2);
    // role=separator
    expect(separator.getAttribute("role")).toBe("separator");
  });

  test("可聚焦，title/aria-label 给完整名称（悬停给完整名称）", () => {
    const page = row();
    const separator = page.getByTestId("model-separator");
    expect(separator.getAttribute("tabindex")).toBe("0");
    expect(separator.getAttribute("title")).toBe("→ anthropic/claude-sonnet-4-5");
    expect(separator.getAttribute("aria-label")).toBe("→ anthropic/claude-sonnet-4-5");
  });

  test("键盘聚焦可辨：标签从次要色提亮到前景色（§9.5 颜色过渡，reduce-motion 关过渡，不画描边）", () => {
    const page = row();
    const separator = page.getByTestId("model-separator");
    const label = separator.querySelector("span.font-mono")!;
    // 容器是聚焦源：group 供子元素判断 focus-visible；全局纪律不画描边
    expect(separator.classList.contains("group")).toBe(true);
    expect(separator.classList.contains("focus-visible:outline-none")).toBe(true);
    // 标签：静默次要色 → 聚焦前景色，纯颜色过渡
    expect(label.classList.contains("text-muted-foreground")).toBe(true);
    expect(label.classList.contains("group-focus-visible:text-foreground")).toBe(true);
    expect(label.classList.contains("transition-colors")).toBe(true);
    expect(label.classList.contains("motion-reduce:transition-none")).toBe(true);
    // 不带底色与阴影（颜色过渡语言不带底）
    for (const token of label.classList) {
      expect(token.startsWith("bg-") || token.startsWith("group-focus-visible:bg-")).toBe(false);
    }
  });

  test("整行 select-none：选区批注锚不到它（浏览器选不中、绘制跳过）", () => {
    const page = row();
    expect(page.getByTestId("model-separator").className).toContain("select-none");
  });

  test("换模型：标签跟着条目走", () => {
    const page = row({ kind: "model", id: "mc_2", provider: "openai", modelId: "gpt-5.2" });
    expect(page.getByTestId("model-separator").textContent).toContain("openai/gpt-5.2");
  });
});

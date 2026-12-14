/**
 * 助手回复行的组件测试（v1 的 session.test.tsx 相关用例移植）：单条上限的
 * 截断与「显示全部」（开合位活过行卸载）、错误行、settle 后的复制钮
 * （复制原文 + 闪成已复制）、流式光标内联在末块之后。行是普通组件：直接
 * render，条目手工构造。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { setLocale } from "@/ui/i18n";
import type { AssistantEntry } from "@/store/transcript";
import { AssistantRow } from "./assistant-row";

let seq = 0;

function entry(overrides: Partial<AssistantEntry> & { text: string }): AssistantEntry {
  seq += 1;
  return { kind: "assistant", id: `assistant:test-${seq}`, ...overrides } as AssistantEntry;
}

function row(entryValue: AssistantEntry, streaming = false) {
  return render(<AssistantRow entry={() => entryValue} streaming={() => streaming} copyable={() => true} />);
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 剪贴板桩：捕获写入文本 */
function stubClipboard(): { captured: { text: string | null }; restore: () => void } {
  const captured = { text: null as string | null };
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void (captured.text = text) },
  });
  return {
    captured,
    restore: () => {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    },
  };
}

beforeEach(() => setLocale("zh-CN"));
afterEach(() => cleanup());

describe("单条上限（Pi 上游 #12416）", () => {
  test("超长助手文本只渲染开头，「显示全部」展开", () => {
    const long = `${"开头标记。"}${"x".repeat(100_000)}结尾标记`;
    const page = row(entry({ text: long }));
    const markdown = page.getByTestId("assistant-markdown");
    // 量 Markdown 正文（容器里还有「显示全部」等 UI 文本，不算正文长度）
    const body = markdown.querySelector(".md-root")!;
    expect(body.textContent!.trim().length).toBeLessThanOrEqual(100_000);
    expect(body.textContent).toContain("开头标记。");
    expect(body.textContent).not.toContain("结尾标记");
    expect(page.queryByTestId("entry-capped")).not.toBeNull();
    // 提示带字符数
    expect(page.getByTestId("entry-capped").textContent).toContain("100");

    act(() => fireEvent.click(page.getByTestId("entry-show-all")));
    expect(page.getByTestId("assistant-markdown").textContent).toContain("结尾标记");
    expect(page.queryByTestId("entry-capped")).toBeNull();
  });

  test("不超长的文本没有上限行", () => {
    const page = row(entry({ text: "答复" }));
    expect(page.queryByTestId("entry-capped")).toBeNull();
    expect(page.queryByTestId("entry-show-all")).toBeNull();
  });

  test("开合位活过行卸载：展开后卸载重挂同一 id 仍是展开态（模块级表，不活在行里）", () => {
    const long = `${"x".repeat(100_001)}`;
    const shared = entry({ id: "assistant:capped-shared", text: long });
    const first = render(<AssistantRow entry={() => shared} streaming={() => false} copyable={() => true} />);
    act(() => fireEvent.click(first.getByTestId("entry-show-all")));
    expect(first.queryByTestId("entry-capped")).toBeNull();
    first.unmount();
    // 虚拟化重挂同一条消息（同 id）：展开位还在
    const second = render(<AssistantRow entry={() => shared} streaming={() => false} copyable={() => true} />);
    expect(second.queryByTestId("entry-capped")).toBeNull();
    expect(second.getByTestId("assistant-markdown").textContent).not.toContain("显示全部");
  });
});

describe("错误行", () => {
  test("错误行展示原因，颜色转红、刻度不变", () => {
    const page = row(entry({ text: "答复", pi: { settled: true, stopReason: "error", error: "Connection error." } }));
    const rowEl = page.getByTestId("entry-error");
    expect(rowEl.textContent).toContain("Connection error.");
    expect(rowEl.querySelector("span")!.className).toContain("text-destructive");
  });

  test("没有错误不画错误行", () => {
    const page = row(entry({ text: "答复", pi: { settled: true } }));
    expect(page.queryByTestId("entry-error")).toBeNull();
  });
});

describe("复制钮（settle 后）", () => {
  test("不是最终回复（copyable 为假）：中间文字 settle 后也不设复制钮", () => {
    const settled = entry({ text: "先看一眼文件", pi: { settled: true } as AssistantEntry["pi"] });
    const page = render(<AssistantRow entry={() => settled} streaming={() => false} copyable={() => false} />);
    expect(page.getByTestId("assistant-markdown").textContent).toContain("先看一眼文件");
    expect(page.queryByTestId("entry-copy")).toBeNull();
  });

  test("流式中不画，settle 后常在 DOM（悬停揭示），复制原始文本并闪成已复制", async () => {
    const shared = entry({ text: "## 答复正文", pi: undefined });
    const streamingPage = render(<AssistantRow entry={() => shared} streaming={() => true} copyable={() => true} />);
    expect(streamingPage.queryByTestId("entry-copy")).toBeNull();
    streamingPage.unmount();

    const settled = { ...shared, pi: { settled: true } as AssistantEntry["pi"] };
    const page = render(<AssistantRow entry={() => settled} streaming={() => false} copyable={() => true} />);
    const stub = stubClipboard();
    try {
      // 常在 DOM：操作钮悬停揭示靠透明度，不靠卸载
      const button = page.getByTestId("entry-copy");
      expect(button.className).toContain("opacity-0");
      expect(button.className).toContain("group-hover/message:opacity-100");
      fireEvent.click(button);
      await act(async () => {
        await tick();
      });
      expect(stub.captured.text).toBe("## 答复正文");
      expect(page.getByTestId("entry-copy").getAttribute("aria-label")).toBe("已复制");
    } finally {
      stub.restore();
    }
  });
});

describe("流式光标", () => {
  test("流式未 settle：光标内联在 Markdown 末块之后；settle 后没有", () => {
    const streaming = entry({ id: "assistant:draft-1", text: "正在出词" });
    const page = render(<AssistantRow entry={() => streaming} streaming={() => true} copyable={() => true} />);
    const carets = page.container.querySelectorAll('[data-testid="streaming-caret"]');
    expect(carets.length).toBe(1);
    expect(carets[0]!.closest(".md-caret-slot")).not.toBeNull();
    page.unmount();

    const settled = { ...streaming, pi: { settled: true } as AssistantEntry["pi"] };
    const after = render(<AssistantRow entry={() => settled} streaming={() => false} copyable={() => true} />);
    expect(after.container.querySelectorAll('[data-testid="streaming-caret"]').length).toBe(0);
  });

  test("流式中 settle 位未落（草稿行）同样不画复制钮，正文照出", () => {
    const draft = entry({ id: "assistant:draft-2", text: "答案" });
    const page = render(<AssistantRow entry={() => draft} streaming={() => true} copyable={() => true} />);
    expect(page.getByTestId("assistant-markdown").textContent).toContain("答案");
    expect(page.queryByTestId("entry-copy")).toBeNull();
  });
});

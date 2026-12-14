/**
 * 思考泳道的组件测试：流式默认展开、Markdown 管线（行内 code、列表、
 * breaks 换行）、settled 默认折叠与开合切换、小一档的换档变量。
 * v1 的 thinking-block 测试（tool-block.test.tsx 内）与 session.test.tsx 的
 * 「思考正文的排版」是行为规格——用例逐条移植，装配从 ChatView 换成手造
 * AssistantEntry 夹具直接渲染；排版基调从 v1 的内联样式断言换成 v2 的
 * markdown.css 级联断言（机制换了，可观察面等价）。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { K, t } from "@/ui/i18n";
import { ThinkingBlock } from "./thinking";
import type { AssistantEntry } from "@/store/transcript";

// happy-dom 下动画 promise 永不完成，Collapsible 的退出动画会卡住不卸载；
// BASE_UI_ANIMATIONS_DISABLED 是 Base UI 的官方开关，让开合动画立即结束。
const globalFlags = globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean };
globalFlags.BASE_UI_ANIMATIONS_DISABLED = true;

let seq = 0;

function renderThinking(
  thoughts: string,
  options: { streaming?: boolean; settled?: boolean; id?: string } = {},
): { page: ReturnType<typeof render>; id: string } {
  seq += 1;
  const base: AssistantEntry = {
    kind: "assistant",
    id: options.id ?? `assistant-${seq}`,
    text: "",
    thoughts,
    pi: options.settled ? { settled: true } : undefined,
  };
  const page = render(<ThinkingBlock entry={() => base} streaming={() => options.streaming ?? false} />);
  return { page, id: base.id };
}

afterEach(() => cleanup());

describe("思考块", () => {
  test("流式默认展开：首行触发条加其余行", () => {
    const { page, id } = renderThinking("先想一想\n再看 `code` 段", { streaming: true });
    expect(page.queryByTestId("thinking")).not.toBeNull();
    expect(page.queryByTestId("thinking-body")!.textContent).toContain("再看");
    // 流式中触发条保持展开（aria-expanded 由 Base UI 落）
    expect(page.queryByTestId(`thinking-toggle-${id}`)!.getAttribute("aria-expanded")).toBe("true");
  });

  test("思考正文走 markdown：行内 code 成 code 元素、列表成列表、换行保留", () => {
    const { page } = renderThinking("先想一想\n再看 `code` 段\n- 列表项", { streaming: true });
    const body = page.queryByTestId("thinking-body")!;
    expect(body.querySelector("code")).not.toBeNull();
    expect(body.querySelector("li")).not.toBeNull();
    expect(body.textContent).toContain("列表项");
    expect(body.textContent).toContain("再看");
  });

  test("行内 code 走 v2 的标准部件（inline-code 钩子）", () => {
    // v1 钉「无芯片 chrome」是 18px 行盒下的取舍；v2 的排版规格给全部
    // Markdown 的行内 code 一枚小芯片（markdown.css），20px 行盒装得下——
    // 这里改钉部件钩子在位，样式归 markdown.css 的统一规则
    const { page } = renderThinking("先想一想\n再看 `code` 段", { streaming: true });
    expect(page.queryByTestId("thinking-body")!.querySelector('[data-streamdown="inline-code"]')).not.toBeNull();
  });

  test("settled 默认折叠；点触发条展开（message_end 即定稿，无条目）", () => {
    const { page, id } = renderThinking("第一行\n第二行", { settled: true, id: "assistant:1764200000000" });
    expect(page.queryByTestId("thinking-body")).toBeNull();
    const toggle = page.queryByTestId(`thinking-toggle-${id}`)!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => fireEvent.click(toggle));
    expect(page.queryByTestId("thinking-body")!.textContent).toContain("第二行");
  });

  test("正文也可点击开合；首行为空时触发条落「思考…」占位", () => {
    const { page, id } = renderThinking("第一行\n第二行", { settled: true });
    const toggle = page.queryByTestId(`thinking-toggle-${id}`)!;
    // settled 默认折叠：先点触发条展开，再点正文本体收拢（v1 的 thinking-body role=button）
    act(() => fireEvent.click(toggle));
    expect(page.queryByTestId("thinking-body")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("thinking-body")!));
    expect(page.queryByTestId("thinking-body")).toBeNull();
    page.unmount();
    // 思考以空白开头：占位文案，正文仍渲染（空串不渲染 Markdown）
    const blank = renderThinking("   ", { streaming: true });
    expect(blank.page.queryByTestId("thinking")).not.toBeNull();
    expect(blank.page.queryByTestId(`thinking-toggle-${blank.id}`)!.textContent).toBe(t(K.session.thinkingCollapsed));
    // 只有空白：没有其余行，也就没有内容区
    expect(blank.page.queryByTestId("thinking-body")).toBeNull();
  });

  test("思考只有一行：没有内容区；收拢时首行截断，展开后首行在触发条里折行显示完整", () => {
    const { page, id } = renderThinking("只有一行，而且很长".repeat(20), { settled: true });
    const toggle = page.queryByTestId(`thinking-toggle-${id}`)!;
    const title = () => toggle.querySelector("[data-slot=trace-title]")!;
    expect(title().className).toContain("truncate");
    expect(title().className).not.toContain("whitespace-normal");
    act(() => fireEvent.click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(page.queryByTestId("thinking-body")).toBeNull();
    expect(title().className).toContain("whitespace-normal");
    expect(title().textContent).toBe("只有一行，而且很长".repeat(20));
  });
});

describe("思考正文的排版（v2：换档变量落根，样式经 markdown.css 级联）", () => {
  /** 把 markdown.css 注进文档取 computed（happy-dom 不自动加载样式表） */
  async function withMarkdownCss(run: () => void): Promise<void> {
    const css = await Bun.file(new URL("../../components/markdown/markdown.css", import.meta.url)).text();
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
    try {
      run();
    } finally {
      style.remove();
    }
  }

  const inline = (el: Element): string => (el.getAttribute("style") ?? "").replace(/\s+/g, "");

  test("小一档换档落根（13/20、mono 12）与次级墨色；li 继承；围栏在位、strong 的 500 经级联落到部件", async () => {
    await withMarkdownCss(() => {
      const { page } = renderThinking("想一想\n\n- 列表条目一\n- **粗体** 条目二\n\n```js\nconst n = 1;\n```", { streaming: true });
      const body = page.getByTestId("thinking-body");
      const root = body.querySelector(".md-root") as HTMLElement;
      expect(root).not.toBeNull();
      // 换档变量与墨色落内联：markdown.css 未分层，utilities 压不过它的根级基调
      const style = inline(root);
      expect(style).toContain("--md-size:13px");
      expect(style).toContain("--md-leading:20px");
      expect(style).toContain("--md-mono-size:12px");
      expect(style).toContain("color:var(--muted-foreground)");
      expect(getComputedStyle(root).fontSize).toBe("13px");
      expect(getComputedStyle(root).lineHeight).toBe("20px");
      // 没有部件级覆盖：字号字重不随 li 跳，全部继承 root
      const items = Array.from(body.querySelectorAll("li"));
      expect(items.length).toBe(2);
      for (const item of items) {
        expect(item.getAttribute("style")).toBeNull();
      }
      // 围栏代码块落标准部件
      expect(body.querySelector("pre")).not.toBeNull();
      // 粗体的 500 来自 markdown.css（v2 字重分层），级联到部件
      const strong = body.querySelector('[data-streamdown="strong"]');
      expect(strong).not.toBeNull();
      expect(Number(getComputedStyle(strong!).fontWeight)).toBe(500);
    });
  });
});

/**
 * 页面 chrome 硬规矩的回归测试（User 原话：「我讨厌滚动条」）。读 theme.css 与
 * session 文件的文本断言：全局滚动条隐藏（规则未分层，压过 utilities）；键盘
 * 焦点环写在 base 层（:focus-visible outline），既有自定义焦点视觉（输入框内联
 * outline:none、role=button 底色、md 链接下划线、ask-card ring 工具类）压过它、
 * 不叠加；session 界面文件不得写 focus-visible:outline 工具类（替代写法是
 * focus-visible:bg-hover）。
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const uiDir = import.meta.dir;

/** 本任务拥有的 session 界面文件（含 composer/** 模块——列宽/折叠节/输入道都在内） */
const OWNED_SESSION_FILES = [
  "tool-block.tsx",
  "thinking-block.tsx",
  "session-banner.tsx",
  "entry-row.tsx",
  "chat-view.tsx",
  "elicitation.tsx",
  "history-loading.tsx",
  "copy-button.tsx",
  "message-rail.tsx",
  "composer/dock.tsx",
  "composer/section.tsx",
  "composer/input.tsx",
  "composer/ask-card.tsx",
  "composer/bars/agent-plan.tsx",
  "composer/bars/queue.tsx",
];

/** 去空白后的样式表文本：断言规则形状，不受排版影响 */
async function themeCssFlat(): Promise<string> {
  const text = await Bun.file(join(uiDir, "theme.css")).text();
  return text.replace(/\s+/g, "");
}

describe("theme.css：滚动条全局隐藏（保留滚动能力）", () => {
  test("通配选择器 scrollbar-width:none；webkit 滚动条 display:none 且宽高为 0", async () => {
    const css = await themeCssFlat();
    // 全局规则（.menu-no-scrollbar 的特例类另算，保留不动）
    expect(css).toContain("*,*::before,*::after{scrollbar-width:none;");
    expect(css).toContain("*::-webkit-scrollbar{display:none;width:0;height:0;");
  });

  test("规则写在 @layer 之外：未分层作者样式压过一切 layer（含 Tailwind utilities）", async () => {
    const css = await themeCssFlat();
    // @theme inline 是最后一个主题块；chrome 规则（滚动条隐藏、role=button /
    // md-link 的自定义焦点视觉）整段落在它之后、不在任何 @layer 内——未分层
    // 作者样式在级联里压过 layer 内的（含 Tailwind utilities）
    const themeEnd = css.lastIndexOf("--easing-exit:var(--easing-exit);}");
    expect(themeEnd).toBeGreaterThan(0);
    expect(css.indexOf("*,*::before,*::after{scrollbar-width:none;")).toBeGreaterThan(themeEnd);
    expect(css.indexOf('[role="button"]:focus-visible{')).toBeGreaterThan(themeEnd);
    expect(css.indexOf(".md-roota:focus-visible{")).toBeGreaterThan(themeEnd);
  });
});

describe("theme.css：键盘焦点环 + 既有自定义焦点视觉不叠加", () => {
  test("全局 :focus-visible 焦点环写在 base 层（工具类/内联自定义视觉可压过它）", async () => {
    const css = await themeCssFlat();
    expect(css).toContain(":focus-visible{outline:2pxsolidvar(--primary);outline-offset:2px;}");
  });

  test("role=button 聚焦时用底色（--hover）高亮，outline:none 不叠全局环", async () => {
    const css = await themeCssFlat();
    expect(css).toContain('[role="button"]:focus-visible{background-color:var(--hover);outline:none;}');
  });

  test("Markdown 链接聚焦时用 2px 下划线高亮，outline:none 不叠全局环", async () => {
    const css = await themeCssFlat();
    expect(css).toContain(".md-roota:focus-visible{text-decoration:underline;text-decoration-thickness:2px;outline:none;}");
  });
});

describe("session 文件：不得再写 focus-visible:outline 工具类", () => {
  test("拥有的界面文件全部只以 focus-visible:bg-hover 表达键盘焦点", async () => {
    for (const name of OWNED_SESSION_FILES) {
      const text = await Bun.file(join(uiDir, "..", "session", name)).text();
      expect(text).not.toContain("focus-visible:outline");
      expect(text).not.toContain("focus:outline");
    }
  });
});

/**
 * 页面 chrome 的两条硬规矩的回归测试（User 原话：「我讨厌滚动条」「永远不要
 * 让用户感受到这里有个边框」）。读 theme.css 与 session 文件的文本断言：
 * 全局滚动条隐藏、任何聚焦态不画描边、键盘可达性的替代高亮（底色 / 链接
 * 下划线），以及 session 界面文件不得再写 focus-visible:outline 工具类
 * （它是 Tailwind utilities，会跟全局兜底打架；替代写法是 focus-visible:bg-hover）。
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
  "composer/bars/plan.tsx",
  "composer/bars/queue.tsx",
  "composer/bars/subagents.tsx",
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
    // 文件末尾的「转录区排版基线」是最后一个 @layer 块（去空白后唯一形如
    // 「@layerbase{html,body,#root{height:100%;}}」的收尾）；chrome 规则整段
    // 必须落在它之后——@layer 外的作者样式在级联里压过 layer 内的
    const lastLayerBlock = "@layerbase{html,body,#root{height:100%;}}";
    const blockEnd = css.lastIndexOf(lastLayerBlock) + lastLayerBlock.length;
    expect(css.lastIndexOf(lastLayerBlock)).toBeGreaterThan(0);
    expect(css.indexOf("*,*::before,*::after{scrollbar-width:none;")).toBeGreaterThan(blockEnd);
    expect(css.indexOf(":focus,:focus-visible{outline:none;")).toBeGreaterThan(blockEnd);
  });
});

describe("theme.css：聚焦态不画描边 + 键盘可达性的替代高亮", () => {
  test(":focus 与 :focus-visible 一律 outline:none", async () => {
    const css = await themeCssFlat();
    expect(css).toContain(":focus,:focus-visible{outline:none;");
  });

  test("role=button 聚焦时用底色（--hover）高亮，不丢键盘可达性", async () => {
    const css = await themeCssFlat();
    expect(css).toContain('[role="button"]:focus-visible{background-color:var(--hover);');
  });

  test("Markdown 链接聚焦时用 2px 下划线高亮", async () => {
    const css = await themeCssFlat();
    expect(css).toContain(".md-roota:focus-visible{text-decoration:underline;text-decoration-thickness:2px;");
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

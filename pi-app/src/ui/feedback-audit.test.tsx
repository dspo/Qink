/**
 * 全 app 点击反馈 + hover 揭示布局契约的通盘审计回归（issues-1208 issue_3 /
 * issues-1207 issue_6，审计清单见 docs/ui-feedback-audit.md）。
 *
 * 与 chrome.test / init-loadout.test 同纪律：happy-dom 无布局，断言走
 * CSS 审查（读样式表/组件源文本，断言规则与类名形状）——
 * 1. 可点控件必须有 hover/active 视觉响应（颜色/透明度类，不影响布局）；
 * 2. hover 揭示控件只允许 visibility/opacity 切换 + 绝对定位浮现，
 *    禁止 display:none↔flex 或任何尺寸/间距突变（契约 User 2026-12-04 定稿）。
 *
 * 例外登记（不在本测试断言范围，见审计清单）：
 * - ask-card.tsx / nsh.tsx 键盘道另分支在修（feat/pr_ui_ux_batch），视觉面
 *   结论只登记不改码；
 * - 只读展示件（ReadOnlyToggle 等）与非按钮面（dialog 遮罩、lightbox 舞台、
 *   markdown 根链接委托）无按钮语义，不适用本契约。
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const srcDir = join(import.meta.dir, "..");

async function readSource(rel: string): Promise<string> {
  return Bun.file(join(srcDir, rel)).text();
}

/** 包内文件直读（@steer/markdown 源树：pi-app/src → 仓根下 markdown/） */
async function cssFlatFromPackage(rel: string): Promise<string> {
  const text = await Bun.file(join(srcDir, "../../markdown", rel)).text();
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
}

/** @steer/ui 源树直读（共享组件实现：pi-app/src → 仓根下 ui/） */
async function uiPackageSource(rel: string): Promise<string> {
  return Bun.file(join(srcDir, "../../ui", rel)).text();
}

async function uiCssFlat(): Promise<string> {
  const text = await uiPackageSource("src/ui.css");
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
}

/** 去注释 + 收空白后的样式表文本：断言规则形状，不受排版影响 */
async function cssFlat(rel: string): Promise<string> {
  const text = await readSource(rel);
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
}

/** 取标记（testID/函数名）附近的源码窗口：类名属性与标记同在一个开标签内 */
function blockAround(src: string, marker: string, before = 200, after = 600): string {
  const idx = src.indexOf(marker);
  expect(idx, `源码里找不到标记 ${marker}`).toBeGreaterThanOrEqual(0);
  return src.slice(Math.max(0, idx - before), idx + after);
}

describe("theme.css：loadout 行内控件的点击反馈（issue_3）", () => {
  test("×/⟲/⚙ 控件钮（.loadout-op）有 hover 底色与 active 透明度", async () => {
    const css = await cssFlat("ui/theme.css");
    expect(css).toContain(".loadout-op:hover{background:var(--hover);}");
    expect(css).toContain(".loadout-op:active{opacity:0.7;}");
  });

  test("目录 caret（.loadout-caret）有 active 透明度（hover 由整行底色覆盖）", async () => {
    const css = await cssFlat("ui/theme.css");
    expect(css).toContain(".loadout-caret:active{opacity:0.6;}");
  });

  test("模型选项（.loadout-pop-opt）有 active 透明度（hover 底色既有）", async () => {
    const css = await cssFlat("ui/theme.css");
    expect(css).toContain(".loadout-pop-opt:active{opacity:0.7;}");
  });

  test("hover 揭示契约守恒：.loadout-ops 仅 visibility/opacity 切换、无 display 切换", async () => {
    const css = await cssFlat("ui/theme.css");
    const opsBlock = css.slice(css.indexOf(".loadout-ops{"), css.indexOf("}", css.indexOf(".loadout-ops{")));
    expect(opsBlock).toContain("position:absolute;");
    expect(opsBlock).toContain("visibility:hidden;");
    expect(opsBlock).not.toContain("display:none");
    expect(css).toContain(".loadout-row:hover.loadout-ops{visibility:visible;opacity:1;}");
  });
});

describe("markdown.css：正文链接的点击反馈（issue_3）", () => {
  test(".md-root a 有 hover/active 透明度（下划线常显是持久 affordance）", async () => {
    const css = await cssFlatFromPackage("src/markdown.css");
    expect(css).toContain(".md-roota:hover{opacity:0.8;}");
    expect(css).toContain(".md-roota:active{opacity:0.7;}");
  });
});

describe("组件源审查：可点控件的 hover/active 类（issue_3）", () => {
  test("init-loadout：保存钮 hover/active（primary 实心），重置/取消钮 active", async () => {
    const src = await readSource("session/init-loadout.tsx");
    const save = blockAround(src, "init-loadout-save-");
    expect(save).toContain("hover:bg-primary/90");
    expect(save).toContain("active:opacity-80");
    // 底色走 bg-primary 类而非内联 style（内联会压过 hover 变体）
    expect(save).not.toContain('background: token("primary")');
    expect(blockAround(src, "init-loadout-reset-")).toContain("active:opacity-70");
    expect(blockAround(src, "init-loadout-cancel-")).toContain("active:opacity-70");
  });

  test("chip-row：添加评论入口 active（hover:opacity-80 既有）", async () => {
    const src = await readSource("session/selection-comments/chip-row.tsx");
    expect(blockAround(src, "selection-chip-add-comment-")).toContain("active:opacity-60");
  });

  test("转录折叠 toggle 三件套（tool/thinking/ask-result）补 hover/active", async () => {
    for (const [file, marker] of [
      ["session/tool-block.tsx", 'testID={entry().toolKind === "execute" ? "tool-toggle"'],
      ["session/thinking-block.tsx", "thinking-toggle-"],
      ["session/ask-result-card.tsx", "ask-result-toggle"],
    ] as const) {
      const block = blockAround(await readSource(file), marker);
      expect(block, file).toContain("hover:bg-hover");
      expect(block, file).toContain("active:opacity-70");
    }
  });

  test("entry-row：用户附图缩略图 hover/active 透明度（图片面底色不可见）", async () => {
    const src = await readSource("session/entry-row.tsx");
    const block = blockAround(src, "function ImageThumb");
    expect(block).toContain("hover:opacity-80");
    expect(block).toContain("active:opacity-70");
  });

  test("elicitation：primary 钮 hover，选项行 active", async () => {
    const src = await readSource("session/elicitation.tsx");
    expect(blockAround(src, "function DialogButton")).toContain("hover:bg-primary/90");
    expect(blockAround(src, "elicit-option-")).toContain("active:opacity-70");
  });

  test("横幅/分区头/折叠节摘要：active 透明度", async () => {
    expect(blockAround(await readSource("session/session-banner.tsx"), "session-banner-toggle")).toContain("active:opacity-70");
    expect(blockAround(await readSource("session/collapsible-section-head.tsx"), "role=\"button\"")).toContain("active:opacity-70");
    expect(blockAround(await readSource("session/composer/section.tsx"), "props.summaryTestID")).toContain("active:opacity-70");
  });

  test("agent-plan：组头与组 caret active 透明度", async () => {
    const src = await readSource("session/composer/bars/agent-plan.tsx");
    expect(blockAround(src, "agent-head-")).toContain("active:opacity-70");
    expect(blockAround(src, "agent-caret-")).toContain("active:opacity-70");
  });

  test("context-composition-panel：类别行与「再显示」active 透明度", async () => {
    const src = await readSource("session/context-composition-panel.tsx");
    expect(blockAround(src, "context-category-")).toContain("active:opacity-70");
    expect(blockAround(src, "context-more-")).toContain("active:opacity-70");
  });

  test("queue：accent 态 DockButton 与条目文字编辑入口 active", async () => {
    const src = await readSource("session/composer/bars/queue.tsx");
    const dock = blockAround(src, "function DockButton");
    expect(dock).toContain("bg-accent hover:bg-accent/80 active:opacity-70");
    expect(blockAround(src, "hover:underline")).toContain("active:opacity-70");
  });
});

describe("hover 揭示布局契约（issue_6）：无 display 切换、无 hover 条件挂载", () => {
  // 全部交互面源文件：hover 揭示只许 visibility/opacity/绝对定位，
  // 禁止 display:none 与「hovered 才挂载」的条件渲染（布局突变源）
  const INTERACTIVE_FILES = [
    "session/selection-comments/chip-row.tsx",
    "session/selection-comments/marks.tsx",
    "session/selection-comments/tooltip.tsx",
    "session/composer/bars/queue.tsx",
    "session/composer/bars/agent-plan.tsx",
    "session/composer/bars/subagent-results.tsx",
    "session/composer/section.tsx",
    "session/composer/input.tsx",
    "session/init-loadout.tsx",
    "session/context-composition-panel.tsx",
    "session/session-banner.tsx",
    "session/banner-clamp.tsx",
    "session/tool-block.tsx",
    "session/thinking-block.tsx",
    "session/ask-result-card.tsx",
    "session/entry-row.tsx",
    "session/elicitation.tsx",
    "session/visualize-card.tsx",
    "session/message-rail.tsx",
    "session/image-lightbox.tsx",
    "session/chat-view.tsx",
    "session/copy-button.tsx",
  ];

  // 共享组件实现已收口 @steer/ui（pi 侧 ui/dialog|dropdown|toast 是门面）：
  // 契约审计跟着实现走，包内源文件同口径检查
  const UI_PACKAGE_FILES = ["src/dialog.tsx", "src/dropdown.tsx", "src/popover.tsx", "src/toast.tsx", "src/scroll-more.tsx"];

  test("交互面无 display:none 尺寸切换", async () => {
    for (const file of INTERACTIVE_FILES) {
      const src = await readSource(file);
      expect(src, file).not.toContain("display:none");
      expect(src, file).not.toContain('display: "none"');
    }
    for (const file of UI_PACKAGE_FILES) {
      const src = await uiPackageSource(file);
      expect(src, file).not.toContain("display:none");
      expect(src, file).not.toContain('display: "none"');
    }
  });

  test("交互面无 hover 条件挂载（<If when={hovered…}> / hovered && 渲染）", async () => {
    for (const file of INTERACTIVE_FILES) {
      const src = await readSource(file);
      expect(src, file).not.toMatch(/when=\{[^}]*hovered/i);
      expect(src, file).not.toMatch(/hovered(\.value)?\s*&&\s*</);
    }
    for (const file of UI_PACKAGE_FILES) {
      const src = await uiPackageSource(file);
      expect(src, file).not.toMatch(/when=\{[^}]*hovered/i);
      expect(src, file).not.toMatch(/hovered(\.value)?\s*&&\s*</);
    }
  });

  test("chip-row × 钮常挂载：hover 与否都在树里（非 hover 揭示）", async () => {
    const src = await readSource("session/selection-comments/chip-row.tsx");
    const remove = blockAround(src, "selection-chip-remove-");
    expect(remove).toContain("hover:bg-hover active:opacity-70");
    // × 不在任何 hover 条件分支里：remove 块前无 hovered 闸门
    expect(src).not.toMatch(/hovered\s*&&[\s\S]{0,200}selection-chip-remove/);
  });
});

describe("@steer/ui 共享组件规格（ui.css 单源，issue_3 同口径）", () => {
  test("菜单项：漫游焦点高亮（accent 底色）+ active 透明度 + 禁用降透明", async () => {
    const css = await uiCssFlat();
    expect(css).toContain(".steer-menu-item:focus{background:var(--accent);}");
    expect(css).toContain(".steer-menu-item:active{opacity:0.7;}");
    expect(css).toContain(".steer-menu-item[data-disabled]{pointer-events:none;opacity:0.5;}");
  });

  test("toast 动作钮：hover 底色 + active 透明度", async () => {
    const css = await uiCssFlat();
    expect(css).toContain(".steer-toast-action:hover{background:var(--hover);}");
    expect(css).toContain(".steer-toast-action:active{opacity:0.7;}");
  });

  test("对话框按钮三变体：hover/active 双态，只切颜色/透明度", async () => {
    const css = await uiCssFlat();
    expect(css).toContain(".steer-button-outline:hover:not(:disabled){background:var(--hover);}");
    expect(css).toContain(".steer-button-outline:active:not(:disabled){opacity:0.7;}");
    expect(css).toContain(".steer-button-primary:hover:not(:disabled){opacity:0.9;}");
    expect(css).toContain(".steer-button-primary:active:not(:disabled){opacity:0.8;}");
    expect(css).toContain(".steer-button-destructive:hover:not(:disabled){opacity:0.9;}");
    expect(css).toContain(".steer-button-destructive:active:not(:disabled){opacity:0.8;}");
  });

  test("菜单/弹层滚动条隐藏；渐隐层不吃指针事件", async () => {
    const css = await uiCssFlat();
    expect(css).toContain("scrollbar-width:none;");
    expect(css).toContain(".steer-menu-content::-webkit-scrollbar,.steer-popover-content::-webkit-scrollbar{display:none;width:0;height:0;}");
    expect(css).toContain(".steer-scroll-fade{position:sticky;z-index:10;height:24px;pointer-events:none;}");
  });
});
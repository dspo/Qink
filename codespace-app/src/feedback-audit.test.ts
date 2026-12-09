/**
 * codespace-app 点击反馈 + hover 揭示布局契约审计回归（issues-1208 issue_3 /
 * issues-1207 issue_6 返工补覆盖面；清单见 docs/ui-feedback-audit.md §8）。
 *
 * 与 pi-app feedback-audit.test 同纪律：happy-dom 无布局，断言走 CSS 审查
 * （读 app.css 与 @steer/ui ui.css 文本，断言规则形状）——可点面须 hover +
 * active 双态视觉响应，且只允许颜色/透明度等不影响布局的属性；hover 揭示禁
 * display:none 尺寸切换。共享组件（菜单/确认对话框）规格随包单源审计；
 * 手搓菜单退役与 destructive 确认闸门另有源审查断言。
 *
 * 原生 checkbox（.diff-check input / .hidden-toggle input / .amend-toggle input）
 * 由浏览器提供勾选态反馈，属合规面，不在本测试断言范围。
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

async function cssFlat(): Promise<string> {
  const text = await Bun.file(join(import.meta.dir, "app.css")).text();
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
}

/** Shared component spec (@steer/ui source tree: codespace-app/src → repo root ui/) */
async function uiCssFlat(): Promise<string> {
  const text = await Bun.file(join(import.meta.dir, "../../ui/src/ui.css")).text();
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
}

async function componentSource(name: string): Promise<string> {
  return Bun.file(join(import.meta.dir, "components", name)).text();
}

/** 可点面（按钮/可点行/切换）：须同时有 :hover 与 :active 规则 */
const CLICKABLE = [
  ".crumb",
  ".tree-row",
  ".tree-retry",
  ".notice-button",
  ".side-tab",
  ".icon-button",
  ".stage-button",
  ".tool-button",
  ".commit-submit",
  ".change-row",
  ".hunk-stage-button",
  ".blame-toggle",
  ".back-button",
  ".commit-button",
  ".search-toggle",
  ".search-row",
  ".merge-resolve-button",
  ".merge-choice",
  ".save-button",
  ".change-select",
  ".segment",
];

describe("codespace 点击反馈（issue_3）：可点面 hover + active 双态", () => {
  test("每个可点选择器都有 :hover 与 :active 规则", async () => {
    const css = await cssFlat();
    for (const sel of CLICKABLE) {
      expect(css, `${sel} 缺 :hover`).toContain(`${sel}:hover`);
      expect(css, `${sel} 缺 :active`).toContain(`${sel}:active`);
    }
  });

  test("active 反馈只切透明度（不影响布局）", async () => {
    const css = await cssFlat();
    // 抽取所有 :active 规则块，断言只含 opacity（不含尺寸/间距/display 属性）
    const re = /([^{}]*:active[^{}]*)\{([^}]*)\}/g;
    let m: RegExpExecArray | null;
    let count = 0;
    while ((m = re.exec(css)) !== null) {
      count++;
      const body = m[2];
      expect(body, `active 规则 ${m[1]} 含非透明度属性`).toMatch(/^opacity:0\.[0-9]+;?$/);
    }
    // back-button/commit-button 共享一条 :active 规则，故规则数 20（选择器 21）
    expect(count).toBeGreaterThanOrEqual(20);
  });
});

describe("@steer/ui 共享组件规格（codespace 消费面，单源 ui.css）", () => {
  test("菜单项：Radix 漫游焦点即 hover 高亮（accent 底色）+ active 透明度", async () => {
    const css = await uiCssFlat();
    expect(css).toContain(".steer-menu-item:focus{background:var(--accent);}");
    expect(css).toContain(".steer-menu-item:active{opacity:0.7;}");
    expect(css).toContain(".steer-menu-item[data-disabled]{pointer-events:none;opacity:0.5;}");
  });

  test("菜单/弹层不出现滚动条（渐隐提示是溢出 affordance）", async () => {
    const css = await uiCssFlat();
    expect(css).toContain(".steer-menu-content,.steer-popover-content{");
    expect(css).toContain("scrollbar-width:none;");
    expect(css).toContain(".steer-menu-content::-webkit-scrollbar,.steer-popover-content::-webkit-scrollbar{display:none;width:0;height:0;}");
  });

  test("菜单宽度自适应：内容驱动 + 下限 + Radix 视口上限（子菜单另档）", async () => {
    const css = await uiCssFlat();
    expect(css).toContain("width:max-content;min-width:10rem;max-width:min(20rem,var(--radix-dropdown-menu-content-available-width));");
    expect(css).toContain(".steer-menu-content.steer-menu-sub{min-width:12rem;max-width:min(16rem,var(--radix-dropdown-menu-content-available-width));}");
  });

  test("toast 动作钮与对话框按钮：hover + active 双态（只切颜色/透明度）", async () => {
    const css = await uiCssFlat();
    expect(css).toContain(".steer-toast-action:hover{background:var(--hover);}");
    expect(css).toContain(".steer-toast-action:active{opacity:0.7;}");
    expect(css).toContain(".steer-button-outline:hover:not(:disabled){background:var(--hover);}");
    expect(css).toContain(".steer-button-outline:active:not(:disabled){opacity:0.7;}");
    expect(css).toContain(".steer-button-destructive:active:not(:disabled){opacity:0.8;}");
    expect(css).toContain(".steer-button-primary:active:not(:disabled){opacity:0.8;}");
  });

  test("对话框海拔与遮罩：elevation-3 决策层 + scrim", async () => {
    const css = await uiCssFlat();
    expect(css).toContain("box-shadow:var(--elevation-3);");
    expect(css).toContain(".steer-dialog-backdrop{background:var(--scrim);}");
  });
});

describe("手搓菜单退役（row-menu/backdrop 不再存在）", () => {
  test("app.css 无手搓菜单/背板/内联确认行规则", async () => {
    const css = await cssFlat();
    for (const sel of [".row-menu", ".menu-backdrop", ".menu-anchor", ".menu-item", ".changelist-confirm"]) {
      expect(css, `${sel} 应已退役`).not.toContain(sel);
    }
  });

  test("组件源无手搓菜单残留；菜单走 @steer/ui dropdown", async () => {
    const changes = await componentSource("ChangesPanel.tsx");
    expect(changes).not.toContain("row-menu");
    expect(changes).not.toContain("menu-backdrop");
    expect(changes).toContain("@steer/ui/dropdown");
  });
});

describe("destructive 必须确认（共享 ConfirmDialog）", () => {
  test("删除分组 / 应用 rebase / 替换全部 / amend 都经 ConfirmDialog 闸门", async () => {
    const changes = await componentSource("ChangesPanel.tsx");
    const history = await componentSource("HistoryPanel.tsx");
    const search = await componentSource("SearchPanel.tsx");
    expect(changes).toContain("<ConfirmDialog");
    expect(history).toContain("<ConfirmDialog");
    expect(search).toContain("<ConfirmDialog");
    // amend rewrites HEAD: the commit click opens the confirmation, not gitAmend directly
    expect(changes).toContain("if (commit.amend) setAmendConfirmOpen(true);");
    expect(changes).toContain('testID="amend-commit"');
    expect(changes).toContain('testID="changelist-delete"');
    expect(history).toContain('testID="rebase-apply"');
    expect(search).toContain('testID="search-replace"');
  });
});

describe("codespace hover 揭示布局契约（issue_6）", () => {
  test("无 display:none 尺寸切换（hover 揭示禁 display 突变）", async () => {
    const css = await cssFlat();
    // Scrollbar hiding is app-wide chrome (user decision), not a hover
    // reveal — the pseudo-element rule is exempt from the display audit.
    const withoutScrollbar = css.replace(/\*::-webkit-scrollbar\{[^}]*\}/g, "");
    expect(withoutScrollbar).not.toContain("display:none");
  });

  test("滚动条全端隐藏（Zu chrome 契约，镜像 pi-app）", async () => {
    const css = await cssFlat();
    expect(css).toContain("*,*::before,*::after{scrollbar-width:none;}");
    expect(css).toContain("*::-webkit-scrollbar{display:none;width:0;height:0;}");
  });

  test("blame 占位 spacer 用 visibility:hidden 恒占宽（非 hover 切换、不抽布局）", async () => {
    const css = await cssFlat();
    const spacer = css.slice(css.indexOf(".cm-blame-spacer{"), css.indexOf("}", css.indexOf(".cm-blame-spacer{")));
    expect(spacer).toContain("visibility:hidden;");
    expect(spacer).toContain("min-width:2ch;");
    expect(spacer).not.toContain("display:none");
  });
});
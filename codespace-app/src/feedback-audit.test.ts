/**
 * codespace-app 点击反馈 + hover 揭示布局契约审计回归（issues-1208 issue_3 /
 * issues-1207 issue_6 返工补覆盖面；清单见 docs/ui-feedback-audit.md §8）。
 *
 * 与 pi-app feedback-audit.test 同纪律：happy-dom 无布局，断言走 CSS 审查
 * （读 app.css 文本，断言规则形状）——可点面须 hover + active 双态视觉响应，
 * 且只允许颜色/透明度等不影响布局的属性；hover 揭示禁 display:none 尺寸切换。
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
  ".menu-item",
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
    // back-button/commit-button 共享一条 :active 规则，故规则数 21（选择器 22）
    expect(count).toBeGreaterThanOrEqual(21);
  });
});

describe("codespace hover 揭示布局契约（issue_6）", () => {
  test("无 display:none 尺寸切换（hover 揭示禁 display 突变）", async () => {
    const css = await cssFlat();
    expect(css).not.toContain("display:none");
  });

  test("blame 占位 spacer 用 visibility:hidden 恒占宽（非 hover 切换、不抽布局）", async () => {
    const css = await cssFlat();
    const spacer = css.slice(css.indexOf(".cm-blame-spacer{"), css.indexOf("}", css.indexOf(".cm-blame-spacer{")));
    expect(spacer).toContain("visibility:hidden;");
    expect(spacer).toContain("min-width:2ch;");
    expect(spacer).not.toContain("display:none");
  });
});
/**
 * 横幅 20 行钳制（1207 issue_4）的组件测试：钳制结构、溢出判定（testHooks
 * 驱动＋mock 布局的真实测量道）、chip 二次交互（aria-expanded/tooltip 文案/
 * chevron 方向/键盘可达）、卸载复位、宽度临界点、全文 DOM 保留；CSS 审查
 * 断言（line-clamp:20、钳制道无固定高、contents 切换、渐隐 pointer-events:none、
 * 无过渡）。happy-dom 没有布局：跨块恰 20 渲染行的像素级断言留目视验收，
 * 不在此造假绿。集成面（图片/引用行在钳制区外、复制全文）在 session.test.tsx。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { join } from "node:path";
import { BannerClamp } from "./banner-clamp";
import { Markdown } from "@steer/markdown";
import { setLocale } from "../ui/i18n";

const LONG = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行`).join("\n");

function clampElement(overflow?: boolean) {
  return (
    <BannerClamp blockGap={10} testHooks={overflow === undefined ? undefined : { overflow }}>
      <Markdown markdown={LONG} options={{ breaks: true }} selectable styles={{ root: { gap: 10, lineHeight: "18px" } }} />
    </BannerClamp>
  );
}

/** happy-dom 没有布局：把钳制盒的 scrollHeight/clientHeight _mock 成给定值
 * （按类名 scoped，其余元素走原 getter——List 的贴底判定不受牵连）。
 * scrollHeight 在 Element.prototype、clientHeight 在 HTMLElement.prototype */
function withMockedClampLayout<T>(scroll: number, client: number, run: () => T): T {
  const shProto = Element.prototype;
  const chProto = HTMLElement.prototype;
  const sh = Object.getOwnPropertyDescriptor(shProto, "scrollHeight");
  const ch = Object.getOwnPropertyDescriptor(chProto, "clientHeight");
  if (!sh?.get || !ch?.get) throw new Error("happy-dom 的 scrollHeight/clientHeight getter 不在预期原型上");
  const scoped = (original: PropertyDescriptor, value: number): PropertyDescriptor => ({
    configurable: true,
    get(this: Element) {
      return this.classList.contains("banner-clamp-box") ? value : ((original.get!.call(this) as number) ?? 0);
    },
  });
  Object.defineProperty(shProto, "scrollHeight", scoped(sh, scroll));
  Object.defineProperty(chProto, "clientHeight", scoped(ch, client));
  try {
    return run();
  } finally {
    Object.defineProperty(shProto, "scrollHeight", sh);
    Object.defineProperty(chProto, "clientHeight", ch);
  }
}

beforeEach(() => setLocale("zh-CN"));
afterEach(() => {
  cleanup();
  setLocale("zh-CN");
});

describe("钳制结构与溢出判定", () => {
  test("溢出：钳制盒＋渐隐＋chip；全文 DOM 保留（钳制只作用于布局）", () => {
    const page = render(clampElement(true));
    const box = page.getByTestId("banner-clamp-box");
    expect(box.className).toContain("banner-clamp-box");
    expect(page.queryByTestId("banner-clamp-fade")).not.toBeNull();
    expect(page.queryByTestId("banner-clamp-chip")).not.toBeNull();
    // 第 30 行远超 20 行钳制，但 DOM 全文仍在（选择/复制/锚点可用）
    expect(box.textContent).toContain("第 30 行");
    expect(box.querySelector(".md-root")).not.toBeNull();
  });

  test("不溢出：撤钳（盒落回 contents）、无 chip 无渐隐——短消息现状零变化", () => {
    const page = render(clampElement(false));
    expect(page.getByTestId("banner-clamp-box").className).toContain("banner-clamp-plain");
    expect(page.queryByTestId("banner-clamp-fade")).toBeNull();
    expect(page.queryByTestId("banner-clamp-chip")).toBeNull();
    expect(page.getByTestId("banner-clamp-box").textContent).toContain("第 30 行");
  });

  test("真实测量道：scrollHeight>clientHeight 判溢出（mock 布局，不经 testHooks）", () => {
    withMockedClampLayout(900, 360, () => {
      const page = render(clampElement());
      expect(page.getByTestId("banner-clamp-box").className).toContain("banner-clamp-box");
      expect(page.queryByTestId("banner-clamp-chip")).not.toBeNull();
      expect(page.queryByTestId("banner-clamp-fade")).not.toBeNull();
    });
  });

  test("真实测量道：scrollHeight==clientHeight 不误画（≤20 行零变化）", () => {
    withMockedClampLayout(360, 360, () => {
      const page = render(clampElement());
      expect(page.getByTestId("banner-clamp-box").className).toContain("banner-clamp-plain");
      expect(page.queryByTestId("banner-clamp-chip")).toBeNull();
      expect(page.queryByTestId("banner-clamp-fade")).toBeNull();
    });
  });
});

describe("chip 二次交互（去文本化）", () => {
  test("钳制态：图标-only pill——双 chevron 下、stroke currentColor、tooltip/aria「展开全文」、aria-expanded=false", () => {
    const page = render(clampElement(true));
    const chip = page.getByTestId("banner-clamp-chip");
    // 去文本化：chip 里没有文字，只有图标
    expect(chip.textContent).toBe("");
    expect(chip.getAttribute("title")).toBe("展开全文");
    expect(chip.getAttribute("aria-label")).toBe("展开全文");
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    expect(chip.getAttribute("role")).toBe("button");
    const path = chip.querySelector("svg path");
    // 双 chevron 下：两条 M 子路径（lucide chevrons-down 风格）
    expect(path?.getAttribute("d")).toBe("M6 5.5 L10 9.5 L14 5.5 M6 10.5 L10 14.5 L14 10.5");
    expect(chip.querySelector("svg g")?.getAttribute("stroke")).toBe("currentColor");
  });

  test("点击展开：撤钳见全文、chip 变收起（双 chevron 上）、aria-expanded=true；再点回钳", () => {
    const page = render(clampElement(true));
    const chip = page.getByTestId("banner-clamp-chip");
    act(() => fireEvent.click(chip));
    expect(page.getByTestId("banner-clamp-box").className).toContain("banner-clamp-plain");
    expect(page.queryByTestId("banner-clamp-fade")).toBeNull();
    expect(chip.getAttribute("aria-expanded")).toBe("true");
    expect(chip.getAttribute("aria-label")).toBe("收起");
    expect(chip.getAttribute("title")).toBe("收起");
    expect(chip.querySelector("svg path")?.getAttribute("d")).toBe("M6 9.5 L10 5.5 L14 9.5 M6 14.5 L10 10.5 L14 14.5");
    expect(page.getByTestId("banner-clamp-box").textContent).toContain("第 30 行");
    // 再点回钳：钳制盒＋渐隐回来，aria-expanded 回落
    act(() => fireEvent.click(chip));
    expect(page.getByTestId("banner-clamp-box").className).toContain("banner-clamp-box");
    expect(page.queryByTestId("banner-clamp-fade")).not.toBeNull();
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    expect(chip.getAttribute("aria-label")).toBe("展开全文");
  });

  test("键盘可达：Enter 切换开合（role=button 的键盘道）", () => {
    const page = render(clampElement(true));
    const chip = page.getByTestId("banner-clamp-chip");
    expect(chip.getAttribute("tabindex")).toBe("0");
    act(() => fireEvent.keyDown(chip, { key: "Enter" }));
    expect(chip.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.keyDown(chip, { key: " " }));
    expect(chip.getAttribute("aria-expanded")).toBe("false");
  });

  test("en 文案：Expand full text / Collapse（i18n 键齐）", () => {
    setLocale("en");
    const page = render(clampElement(true));
    const chip = page.getByTestId("banner-clamp-chip");
    expect(chip.getAttribute("aria-label")).toBe("Expand full text");
    act(() => fireEvent.click(chip));
    expect(chip.getAttribute("aria-label")).toBe("Collapse");
  });
});

describe("状态纪律", () => {
  test("卸载复位：展开后卸载重挂回到钳制态（per-entry local，不跨挂载持久化）", () => {
    const first = render(clampElement(true));
    act(() => fireEvent.click(first.getByTestId("banner-clamp-chip")));
    expect(first.getByTestId("banner-clamp-chip").getAttribute("aria-expanded")).toBe("true");
    first.unmount();
    const second = render(clampElement(true));
    expect(second.getByTestId("banner-clamp-chip").getAttribute("aria-expanded")).toBe("false");
    expect(second.getByTestId("banner-clamp-box").className).toContain("banner-clamp-box");
  });

  test("宽度临界点：溢出重估驱动 chip 显隐（testHooks 模拟 resize 跨临界点）", () => {
    const page = render(clampElement(true));
    expect(page.queryByTestId("banner-clamp-chip")).not.toBeNull();
    // 拖宽到 ≤20 行：chip/渐隐消失，撤钳
    page.rerender(clampElement(false));
    expect(page.queryByTestId("banner-clamp-chip")).toBeNull();
    expect(page.queryByTestId("banner-clamp-fade")).toBeNull();
    expect(page.getByTestId("banner-clamp-box").className).toContain("banner-clamp-plain");
    // 拖窄回来 >20 行：chip/渐隐再现
    page.rerender(clampElement(true));
    expect(page.queryByTestId("banner-clamp-chip")).not.toBeNull();
    expect(page.getByTestId("banner-clamp-box").className).toContain("banner-clamp-box");
  });

  test("展开态不因 resize 复位；重新收起按新宽度再探（fits 则 chip 退场）", () => {
    const page = render(clampElement(true));
    act(() => fireEvent.click(page.getByTestId("banner-clamp-chip")));
    // 展开期间拖宽到 ≤20 行：展开态保持，chip 仍是收起
    page.rerender(clampElement(false));
    const chip = page.getByTestId("banner-clamp-chip");
    expect(chip.getAttribute("aria-expanded")).toBe("true");
    expect(chip.getAttribute("aria-label")).toBe("收起");
    // 收起：按新宽度再探 → 不溢出 → chip 退场
    act(() => fireEvent.click(chip));
    expect(page.queryByTestId("banner-clamp-chip")).toBeNull();
    expect(page.getByTestId("banner-clamp-box").className).toContain("banner-clamp-plain");
  });
});

describe("CSS 审查（banner-clamp.css）", () => {
  /** 去空白后的样式表文本：断言规则形状，不受排版影响（chrome.test 同款） */
  async function cssFlat(): Promise<string> {
    const text = await Bun.file(join(import.meta.dir, "banner-clamp.css")).text();
    return text.replace(/\s+/g, "");
  }

  test("钳制 = -webkit-box + line-clamp:20 + box-orient:vertical + overflow:hidden；钳制道无固定高度", async () => {
    const css = await cssFlat();
    expect(css).toContain(
      ".banner-clamp-box{display:-webkit-box;-webkit-line-clamp:20;-webkit-box-orient:vertical;overflow:hidden;min-width:0;}",
    );
    // 禁止固定 px 高度钳制：整道没有 max-height，钳制盒规则没有 height
    expect(css).not.toContain("max-height");
    const boxStart = css.indexOf(".banner-clamp-box{");
    const boxRule = css.slice(boxStart, css.indexOf("}", boxStart) + 1);
    expect(boxRule).not.toContain("height:");
  });

  test("contents 切换：钳制态 md-root/md-block 进 contents；不钳时盒落回 contents", async () => {
    const css = await cssFlat();
    expect(css).toContain(".banner-clamp-box.md-root,.banner-clamp-box.md-block{display:contents;}");
    expect(css).toContain(".banner-clamp-plain{display:contents;}");
  });

  test("块间距钳制态改 margin（值随 --banner-clamp-gap，flex gap 在 contents 下失效）", async () => {
    const css = await cssFlat();
    expect(css).toContain(".banner-clamp-box.md-block+.md-block>:first-child{margin-top:var(--banner-clamp-gap,10px);}");
  });

  test("代码块按行计数：钳制态解 pre 横向滚动（滚动容器在 line-clamp 行计数里是原子盒）", async () => {
    const css = await cssFlat();
    expect(css).toContain(
      ".banner-clamp-box.md-codeblock,.banner-clamp-box.md-fence>pre,.banner-clamp-box.md-fencepre.shiki{overflow-x:visible;}",
    );
    // 只钳制态解：平铺/展开态不碰 markdown.css 的横向滚动现状
    expect(css).not.toContain(".banner-clamp-plain.md-codeblock");
  });

  test("渐隐：底部 44px、到横幅底色 --muted（明暗随令牌）、pointer-events:none 不挡选择", async () => {
    const css = await cssFlat();
    const fadeRule = css.slice(css.indexOf(".banner-clamp-fade{"), css.indexOf("}", css.indexOf(".banner-clamp-fade{")) + 1);
    expect(fadeRule).toContain("position:absolute;");
    expect(fadeRule).toContain("bottom:0;");
    expect(fadeRule).toContain("height:44px;");
    expect(fadeRule).toContain("linear-gradient(tobottom,transparent,var(--muted))");
    expect(fadeRule).toContain("pointer-events:none;");
  });

  test("reduceMotion：整道无过渡（渐隐静态）", async () => {
    const css = await cssFlat();
    expect(css).not.toContain("transition");
    expect(css).not.toContain("animation");
  });

  test("app.css 接线 banner-clamp.css（与 markdown.css/message-rail.css 同列）", async () => {
    const text = await Bun.file(join(import.meta.dir, "..", "app.css")).text();
    expect(text).toContain('@import "./session/banner-clamp.css";');
  });
});

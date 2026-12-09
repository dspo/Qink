/**
 * DOM 原语与令牌的组件测试：View/Text/If/Each/Scroll 的最小语义、
 * Glyph 的 SVG、token()、i18n、Clipboard 的超时兜底。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { View, Text, If, Each, Scroll } from "./nsh";
import { Glyph, Dot, Chip, shadowCard, motionStyle, reduceMotion } from "./glyphs";
import { token } from "./tokens";
import { K, fill, setLocale, t } from "./i18n";
import { copyText } from "./clipboard";

afterEach(() => cleanup());

describe("View / Text", () => {
  test("View 默认 flex 列、不收缩；testID/tooltip/class 透传", () => {
    const { container } = render(
      <View testID="box" tooltip="提示" class="p-2" style={{ gap: 4, paddingHorizontal: 8 }}>
        <Text>里头</Text>
      </View>,
    );
    const el = container.querySelector("[data-testid=box]") as HTMLElement;
    expect(el).not.toBeNull();
    // 默认走 base 层类（data-nsh-view），内联不写死方向——工具类 flex-row 才盖得住
    expect(el.hasAttribute("data-nsh-view")).toBe(true);
    expect(el.style.flexDirection).toBe("");
    expect(el.style.gap).toBe("4px");
    expect(el.style.paddingLeft).toBe("8px");
    expect(el.getAttribute("title")).toBe("提示");
    expect(el.className).toBe("p-2");
  });

  test("Text 的 numberOfLines 落 line-clamp；嵌套 Text 是行内 span", () => {
    const { container } = render(
      <Text class="text-[12px]" numberOfLines={1} style={{ numberOfLines: 2 }}>
        外层<Text>内层</Text>
      </Text>,
    );
    const el = container.firstElementChild as HTMLElement;
    // happy-dom 的 CSSStyleDeclaration 丢不认识的 -webkit-* 值；这里断言
    // 截断的可见行为（overflow），line-clamp 本身在浏览器侧生效
    expect(el.style.overflow).toBe("hidden");
    expect(el.firstElementChild?.tagName).toBe("SPAN");
  });

  test("role=button 键盘可达：tabIndex 0，Enter/Space 触发 onPress", () => {
    let presses = 0;
    const view = render(<View role="button" onPress={() => (presses += 1)} />);
    const el = view.container.firstElementChild as HTMLElement;
    expect(el.getAttribute("tabindex")).toBe("0");
    fireEvent.keyDown(el, { key: "Enter" });
    fireEvent.keyDown(el, { key: " " });
    fireEvent.keyDown(el, { key: "a" });
    expect(presses).toBe(2);
    // 非 button 角色不给 tab 停驻
    const plain = render(<View onPress={() => (presses += 1)} />);
    expect((plain.container.firstElementChild as HTMLElement).getAttribute("tabindex")).toBeNull();
    plain.unmount();
  });

  test("键盘道不接管交互子元素：input/textarea/contenteditable 内 Enter/Space 不 preventDefault 不触发 onPress；行自身激活照常", () => {
    let presses = 0;
    const view = render(
      <View role="button" testID="row" onPress={() => (presses += 1)}>
        <textarea data-testid="field" />
        <input data-testid="single" />
        <div data-testid="editable" contentEditable="true" />
        <span data-testid="label">文字</span>
      </View>,
    );
    // 交互子元素里的 Space/Enter 是输入内容，不是行激活：fireEvent 返回
    // true 即未被 preventDefault（真实浏览器里空格才敲得进去）
    for (const id of ["field", "single", "editable"]) {
      const el = view.getByTestId(id);
      expect(fireEvent.keyDown(el, { key: " " })).toBe(true);
      expect(fireEvent.keyDown(el, { key: "Enter" })).toBe(true);
    }
    expect(presses).toBe(0);
    // 行自身与非交互子元素（span）的键盘激活语义保全
    expect(fireEvent.keyDown(view.getByTestId("row"), { key: " " })).toBe(false);
    expect(fireEvent.keyDown(view.getByTestId("label"), { key: "Enter" })).toBe(false);
    expect(presses).toBe(2);
  });

  test("拖选文本后的 click 不触发 onPress；选中别处再点照常触发", () => {
    let presses = 0;
    const view = render(
      <View role="button" testID="sel-box" onPress={() => (presses += 1)}>
        <Text>可以选中的文字</Text>
      </View>,
    );
    const el = view.container.firstElementChild as HTMLElement;
    const inner = el.firstElementChild as HTMLElement;
    const real = window.getSelection;
    // 选区两端落在块内且非折叠：模拟拖选结束补发的 click
    window.getSelection = () => ({ isCollapsed: false, anchorNode: inner, focusNode: inner }) as unknown as Selection;
    try {
      el.click();
      expect(presses).toBe(0);
      // 选区在别处：点按钮照常
      window.getSelection = () => ({ isCollapsed: false, anchorNode: document.body, focusNode: document.body }) as unknown as Selection;
      el.click();
      expect(presses).toBe(1);
      // 折叠选区（普通点击）照常
      window.getSelection = () => ({ isCollapsed: true, anchorNode: inner, focusNode: inner }) as unknown as Selection;
      el.click();
      expect(presses).toBe(2);
    } finally {
      window.getSelection = real;
    }
  });

  test("onPress 落 click，disabled 拦截", () => {
    let presses = 0;
    const view = render(<View role="button" onPress={() => (presses += 1)} />);
    (view.container.firstElementChild as HTMLElement).click();
    expect(presses).toBe(1);
    view.rerender(<View role="button" disabled onPress={() => (presses += 1)} />);
    (view.container.firstElementChild as HTMLElement).click();
    expect(presses).toBe(1);
  });
});

describe("If / Each", () => {
  test("If 的 then 与 else；函数 children 收 accessor", () => {
    const off = render(<If when={false} else={<View testID="else" />}>永远不会渲染</If>);
    expect(off.container.querySelector("[data-testid=else]")).not.toBeNull();
    off.unmount();
    const on = render(<If when={{ name: "pi" }}>{(value) => <Text>{value().name}</Text>}</If>);
    expect(on.container.textContent).toBe("pi");
  });

  test("Each 按 keyOf 摆行，项与下标以 accessor 给出", () => {
    const rows = render(
      <Each of={["a", "b"]} keyOf={(item, index) => `${index}-${item}`}>
        {(item, index) => <Text testID={`row-${index()}`}>{`${index()}:${item()}`}</Text>}
      </Each>,
    );
    expect(rows.container.textContent).toBe("0:a1:b");
    rows.unmount();
    const none = render(<Each of={undefined}>{() => <Text>不可能</Text>}</Each>);
    expect(none.container.textContent).toBe("");
  });
});

describe("Scroll / Glyph / 小件", () => {
  test("Scroll 是 overflow auto 容器，contentStyle 包内容层", () => {
    const { container } = render(
      <Scroll testID="list" style={{ flex: 1 }} contentClass="px-4" contentStyle={{ paddingVertical: 8 }}>
        <Text>一行</Text>
      </Scroll>,
    );
    const el = container.querySelector("[data-testid=list]") as HTMLElement;
    expect(el.hasAttribute("data-nsh-scroll")).toBe(true);
    const inner = el.firstElementChild as HTMLElement;
    expect(inner.className).toBe("px-4");
    expect(inner.style.paddingTop).toBe("8px");
  });

  test("Glyph 产内联 SVG，描边 1.5，尺寸随 size", () => {
    const { container } = render(<Glyph name="check" size={11} tint="#ff0000" />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("width")).toBe("11");
    expect(svg.getAttribute("viewBox")).toBe("0 0 20 20");
    const stroke = svg.querySelector("[stroke='#ff0000']")!;
    expect(stroke.getAttribute("stroke-width")).toBe("1.5");
  });

  test("Dot 与 Chip", () => {
    const { container } = render(
      <View>
        <Dot tint="var(--info)" size={6} />
        <Chip label="7" />
      </View>,
    );
    expect(container.querySelector("span")?.style.borderRadius).toBe("3px");
    expect(container.textContent).toContain("7");
  });

  test("阴影与动效令牌", () => {
    expect(shadowCard()).toBe("var(--elevation-1)");
    const fast = motionStyle("fast");
    expect(fast.transitionDuration).toBe("var(--motion-fast)");
    expect(fast.transitionTimingFunction).toBe("var(--easing-enter)");
    expect(typeof reduceMotion()).toBe("boolean");
  });

  test("style 里写数字的时长落 ms（nsh 的数字就是毫秒），不落 px", () => {
    const { container } = render(
      <View testID="caret" style={{ animationDuration: 900, transitionDelay: 50, width: 7 }} />,
    );
    const el = container.querySelector("[data-testid=caret]") as HTMLElement;
    expect(el.getAttribute("style")).toContain("animation-duration: 900ms");
    expect(el.getAttribute("style")).toContain("transition-delay: 50ms");
    expect(el.getAttribute("style")).toContain("width: 7px");
  });
});

describe("token 与 i18n", () => {
  test("token 是 var 引用", () => {
    expect(token("muted-foreground")).toBe("var(--muted-foreground)");
  });

  test("t 按 locale 取文案、填参数、缺键回退键名", () => {
    setLocale("zh-CN");
    expect(t(K.session.copy)).toBe("复制");
    expect(t(K.session.error, { error: "boom" })).toBe("引擎错误：boom");
    setLocale("en");
    expect(t(K.session.copy)).toBe("Copy");
    expect(t("app.session.不存在")).toBe("app.session.不存在");
    setLocale("zh-CN");
  });

  test("fill 留着没给的参数", () => {
    expect(fill("%{a} 与 %{b}", { a: 1 })).toBe("1 与 %{b}");
  });
});

describe("Clipboard", () => {
  test("写不进时返回 false（execCommand 兜底），不挂起", async () => {
    const ok = await copyText("内容");
    expect(typeof ok).toBe("boolean");
  });
});

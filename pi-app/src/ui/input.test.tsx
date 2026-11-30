/**
 * `Input` 的组件测试：受控值与 onChange、回车提交（submitBehavior 三档）、
 * IME 组合期间的回车不提交、masked/readonly/maxLength/placeholder、
 * placeholderColor（伪元素经页面级 style）/caretColor（内联）、ref 的
 * focus/blur。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { Input, type InputHandle } from "./input";

afterEach(() => cleanup());

describe("Input 基础", () => {
  test("受控值：输入经 onChange({value}) 回报，DOM 值跟随受控 value", () => {
    const seen: string[] = [];
    const view = render(<Input testID="in" value="ab" onChange={({ value }) => seen.push(value)} />);
    const el = view.container.querySelector("[data-testid=in]") as HTMLInputElement;
    expect(el.tagName).toBe("INPUT");
    expect(el.value).toBe("ab");
    fireEvent.input(el, { target: { value: "abc" } });
    expect(seen).toEqual(["abc"]);
  });

  test("multiline 落 textarea；placeholder/maxLength/readonly/autoComplete 属性透传", () => {
    const view = render(
      <Input
        testID="in"
        multiline
        placeholder="说点什么"
        maxLength={100}
        readonly
        autoComplete="off"
      />,
    );
    const el = view.container.querySelector("[data-testid=in]") as HTMLTextAreaElement;
    expect(el.tagName).toBe("TEXTAREA");
    expect(el.placeholder).toBe("说点什么");
    // happy-dom 的 textarea 不回读 maxLength 属性为数字，看属性本身
    expect(el.getAttribute("maxlength")).toBe("100");
    expect(el.readOnly).toBe(true);
    expect(el.getAttribute("autocomplete")).toBe("off");
  });

  test("masked 落 password；testID/tooltip/class/accessibilityLabel 透传", () => {
    const view = render(<Input testID="pw" masked class="flex-1" tooltip="口令" accessibilityLabel="口令" />);
    const el = view.container.querySelector("[data-testid=pw]") as HTMLInputElement;
    expect(el.type).toBe("password");
    expect(el.getAttribute("title")).toBe("口令");
    expect(el.getAttribute("aria-label")).toBe("口令");
    expect(el.className).toContain("flex-1");
  });

  test("ref：focus/blur/setSelection", () => {
    let handle: InputHandle | null = null;
    const view = render(
      <Input
        ref={(node) => {
          handle = node;
        }}
        testID="in"
      />,
    );
    const el = view.container.querySelector("[data-testid=in]") as HTMLInputElement;
    handle!.focus();
    expect(view.container.ownerDocument.activeElement).toBe(el);
    // happy-dom 不回读 setSelectionRange 后的 selectionStart：只断言调用不炸
    expect(typeof handle!.setSelection).toBe("function");
    handle!.setSelection(1);
    handle!.blur();
    expect(view.container.ownerDocument.activeElement).not.toBe(el);
  });
});

describe("Input 回车与 IME", () => {
  test("单行缺省 blurAndSubmit：回车提交且失焦", () => {
    const submits: string[] = [];
    const view = render(<Input testID="in" value="hi" onSubmit={({ text }) => submits.push(text)} />);
    const el = view.container.querySelector("[data-testid=in]") as HTMLInputElement;
    fireEvent.keyDown(el, { key: "Enter" });
    expect(submits).toEqual(["hi"]);
    expect(el.ownerDocument.activeElement).not.toBe(el);
  });

  test("submitBehavior=submit 保持焦点；newline 在单行按 blurAndSubmit 处理", () => {
    const submits: string[] = [];
    const view = render(
      <Input testID="a" submitBehavior="submit" onSubmit={({ text }) => submits.push(text)} />,
    );
    const a = view.container.querySelector("[data-testid=a]") as HTMLInputElement;
    a.focus(); // 「保持焦点」：先有焦点
    fireEvent.keyDown(a, { key: "Enter" });
    expect(submits).toEqual([""]);
    expect(a.ownerDocument.activeElement).toBe(a);

    const view2 = render(
      <Input testID="b" submitBehavior="newline" onSubmit={({ text }) => submits.push(text)} />,
    );
    const b = view2.container.querySelector("[data-testid=b]") as HTMLInputElement;
    fireEvent.keyDown(b, { key: "Enter" });
    expect(submits).toEqual(["", ""]); // 单行的 newline 按 blurAndSubmit：又提交一次""
  });

  test("multiline 缺省 newline：回车不提交；submitBehavior=submit 时回车提交、Shift+回车不提交", () => {
    let submits = 0;
    const view = render(<Input testID="a" multiline onSubmit={() => (submits += 1)} />);
    const a = view.container.querySelector("[data-testid=a]") as HTMLTextAreaElement;
    fireEvent.keyDown(a, { key: "Enter" });
    expect(submits).toBe(0);

    const view2 = render(<Input testID="b" multiline submitBehavior="submit" onSubmit={() => (submits += 1)} />);
    const b = view2.container.querySelector("[data-testid=b]") as HTMLTextAreaElement;
    fireEvent.keyDown(b, { key: "Enter" });
    expect(submits).toBe(1);
    fireEvent.keyDown(b, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(b, { key: "Enter", altKey: true });
    expect(submits).toBe(1); // Shift/Option+Return 仍是换行
  });

  test("IME 组合期间回车不提交；compositionend 之后回车提交，onCompositionChange 全程回报", () => {
    let submits = 0;
    const compositions: boolean[] = [];
    const view = render(
      <Input
        testID="in"
        submitBehavior="submit"
        onSubmit={() => (submits += 1)}
        onCompositionChange={({ composing }) => compositions.push(composing)}
      />,
    );
    const el = view.container.querySelector("[data-testid=in]") as HTMLInputElement;
    fireEvent.compositionStart(el, { data: "ni" });
    fireEvent.keyDown(el, { key: "Enter", nativeEvent: { isComposing: true } });
    expect(submits).toBe(0); // 组合中的回车是选字
    fireEvent.compositionEnd(el, { data: "你" });
    fireEvent.keyDown(el, { key: "Enter" });
    expect(submits).toBe(1);
    expect(compositions).toEqual([true, false]);
  });

  test("onKeyPress 在按键时回报；普通字符键不触发提交", () => {
    const keys: string[] = [];
    let submits = 0;
    const view = render(<Input testID="in" onKeyPress={({ key }) => keys.push(key)} onSubmit={() => (submits += 1)} />);
    const el = view.container.querySelector("[data-testid=in]") as HTMLInputElement;
    fireEvent.keyDown(el, { key: "a" });
    fireEvent.keyDown(el, { key: "Backspace" });
    expect(keys).toEqual(["a", "Backspace"]);
    expect(submits).toBe(0);
  });

  test("onKeyDown 收到合成键事件；preventDefault 接管的键（含 Enter）不走提交道", () => {
    const seen: string[] = [];
    let submits = 0;
    let takeover = false;
    const view = render(
      <Input
        testID="in"
        submitBehavior="submit"
        onSubmit={() => (submits += 1)}
        onKeyDown={(event) => {
          seen.push(event.key);
          if (takeover) event.preventDefault();
        }}
      />,
    );
    const el = view.container.querySelector("[data-testid=in]") as HTMLInputElement;
    fireEvent.keyDown(el, { key: "ArrowDown" });
    fireEvent.keyDown(el, { key: "Escape" });
    expect(seen).toEqual(["ArrowDown", "Escape"]);
    // 未被接管的 Enter 照常走 Input 的提交道
    fireEvent.keyDown(el, { key: "Enter" });
    expect(submits).toBe(1);
    // 接管 Enter（preventDefault）后不再走提交道
    takeover = true;
    fireEvent.keyDown(el, { key: "Enter" });
    expect(submits).toBe(1);
  });
});

describe("Input 样式", () => {
  test("聚焦后 outline 内联为 none（input 与 textarea 两种）：UA 默认描边被压掉", () => {
    const single = render(<Input testID="a" />);
    const input = single.container.querySelector("[data-testid=a]") as HTMLInputElement;
    input.focus();
    expect(input.ownerDocument.activeElement).toBe(input);
    // 真实 DOM 里内联是 outline:none；happy-dom 会展开成长属性
    // （outline-color/outline-style: none），断言两种序列化都认的形状
    expect(input.getAttribute("style")).toMatch(/outline(-color|-style)?:\s*none/);

    const multi = render(<Input testID="b" multiline />);
    const area = multi.container.querySelector("[data-testid=b]") as HTMLTextAreaElement;
    area.focus();
    expect(area.ownerDocument.activeElement).toBe(area);
    expect(area.getAttribute("style")).toMatch(/outline(-color|-style)?:\s*none/);
  });

  test("caretColor 内联；caret=false 落 transparent", () => {
    const view = render(<Input testID="a" style={{ caretColor: "#ff0000" }} />);
    expect((view.container.querySelector("[data-testid=a]") as HTMLElement).style.caretColor).toBe("#ff0000");
    const view2 = render(<Input testID="b" caret={false} style={{ caretColor: "#ff0000" }} />);
    expect((view2.container.querySelector("[data-testid=b]") as HTMLElement).style.caretColor).toBe("transparent");
  });

  test("placeholderColor/selectionColor 经页面级 style 的伪元素类生效；数字落 px", () => {
    const view = render(
      <Input testID="in" style={{ placeholderColor: "#808080", selectionColor: "#123456", minHeight: 48, fontSize: 14 }} />,
    );
    const el = view.container.querySelector("[data-testid=in]") as HTMLElement;
    expect(el.style.minHeight).toBe("48px");
    expect(el.style.fontSize).toBe("14px");
    const skin = view.container.querySelector("style[data-input-skin]") as HTMLStyleElement;
    expect(skin).not.toBeNull();
    expect(skin.textContent).toContain("::placeholder{color:#808080}");
    expect(skin.textContent).toContain("::selection{background:#123456}");
    expect(el.className).toContain(skin.dataset.inputSkin!);
  });

  test("multiline 自动增高：挂载后落高度（happy-dom 里 scrollHeight 为 0，断言写出了高度）", () => {
    const view = render(<Input testID="in" multiline value="内容" />);
    const el = view.container.querySelector("[data-testid=in]") as HTMLTextAreaElement;
    expect(el.style.height).toBe("0px");
    expect(el.style.resize).toBe("none");
  });
});

/**
 * 围栏层测试：注册表（接管/注销/覆盖内置/落 null 兜底）、svg 按图片嵌入、
 * mermaid 占位与主题重画、受信产物不可伪造。对应旧套件
 * markdown/src/markdown.test.tsx 的「SVG 按图片嵌入」与「围栏与扩展」两组，
 * 逐条映射见 markdown.test.tsx 头部的移植映射表。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { Markdown, registerFence } from "./index";
import { configureMarkdownHost, type MarkdownTheme } from "./host";
import { MermaidFence, setMermaidLoader } from "./mermaid";
import { setLazyLibsEnabled } from "./lazy-libs";
import { toSvgDocument, toSvgImage } from "./svg";
import type { FenceProps } from "./fences";

/**
 * mermaid fake 的画图放行阀：setMermaidLoader 注入的 fake render 不直接
 * resolve，flushDraw 才放行（第 n 次 gate 对应第 n 张图），主题重画测试据此
 * 控制「新图就位」的时机。真库从不被装载。
 */
const gates: Array<(svg: string) => void> = [];

beforeEach(() => {
  document.body.innerHTML = "";
});
afterEach(() => {
  // lazy 标志归位：任何测试把它打开又没关（或后续 notify 重渲染赶上）都会
  // 让内置 MermaidFence 真的去装载画图，堵住串行队列、污染后续用例
  setLazyLibsEnabled(false);
  cleanup();
});

/** 冲刷微任务/宏任务队列（画图走 promise 链） */
const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** 取出 <img> 的 data URL 里的 SVG 文档 */
function documentOf(img: Element): string {
  const src = img.getAttribute("src") ?? "";
  const prefix = "data:image/svg+xml;charset=utf-8,";
  expect(src.startsWith(prefix)).toBe(true);
  return decodeURIComponent(src.slice(prefix.length));
}

describe("围栏注册表", () => {
  test("注册渲染器接管：受信产物逐字进文档，meta 原样上报", () => {
    const off = registerFence("demo", ({ code, language, meta, incomplete }) => (
      <b data-demo={code} data-lang={language} data-meta={meta ?? ""} data-inc={incomplete ? "1" : "0"}>
        demo
      </b>
    ));
    const { container } = render(<Markdown markdown={"```demo a=1\nabc\n```"} />);
    // 应用注册的产物不经消毒：code/meta 逐字透传（属性值不做任何归一；
    // 渲染器的 code 保留原样含尾换行——裁尾换行发生在 CodeBlock 的渲染层）
    const slot = container.querySelector("[data-demo]");
    expect(slot?.getAttribute("data-demo")).toBe("abc\n");
    expect(slot?.getAttribute("data-lang")).toBe("demo");
    expect(slot?.getAttribute("data-meta")).toBe("a=1");
    expect(slot?.getAttribute("data-inc")).toBe("0");
    off();
  });

  test("注销后该语言回到普通代码块", () => {
    const off = registerFence("demo", ({ code }) => <b data-demo={code}>demo</b>);
    const view = render(<Markdown markdown={"```demo\nabc\n```"} />);
    expect(view.container.querySelector("[data-demo]")).not.toBeNull();
    off();
    view.rerender(<Markdown markdown={"```demo\nabc\n```"} />);
    expect(view.container.querySelector("[data-demo]")).toBeNull();
    expect(view.container.querySelector("pre")).not.toBeNull();
  });

  test("应用注册覆盖内置（mermaid），注销后回到内置占位", () => {
    const FakeMermaid = ({ code }: FenceProps) => <div data-fake>{code}</div>;
    const off = registerFence("mermaid", FakeMermaid);
    // lazy libs 关着（预载）：内置 MermaidFence 只会给代码块——fake 出图即
    // 证明应用注册优先于内置
    const view = render(<Markdown markdown={"```mermaid\ngraph TD; A-->B;\n```"} />);
    expect(view.container.querySelector("[data-fake]")?.textContent).toBe("graph TD; A-->B;\n");
    expect(view.container.querySelector(".md-fence-mermaid")).toBeNull();
    off();
    view.rerender(<Markdown markdown={"```mermaid\ngraph TD; A-->B;\n```"} />);
    expect(view.container.querySelector("[data-fake]")).toBeNull();
    expect(view.container.querySelector(".md-fence-mermaid")).not.toBeNull();
  });

  test("渲染器返回 null：退回普通代码块，代码不消失", () => {
    // 旧引擎的同名保证：不归它画的落回代码块。React 组件落 null 父层无从
    // 得知，壳层靠 FenceSlot 的 layout effect 观察落空
    const off = registerFence("maybe", () => null);
    const { container } = render(<Markdown markdown={"```maybe\nx\n```"} />);
    const block = container.querySelector('[data-streamdown="code-block"]');
    expect(block).not.toBeNull();
    expect(block?.hasAttribute("data-incomplete")).toBe(false);
    expect(container.querySelector("pre")?.textContent).toBe("x");
    off();
  });

  test("持续不接的渲染器：流式中退回的代码块不重挂（DOM 身份不变）", () => {
    // 落空之后兜底常驻、探针转 display:none——每来一段不先把代码块卸掉再装回
    // （流入中的围栏没闭合，代码带着尾换行）
    const off = registerFence("maybe", () => null);
    const view = render(<Markdown options={{ streaming: true }} markdown={"```maybe\nx"} />);
    const before = view.container.querySelector("pre");
    expect(before?.textContent).toBe("x\n");
    view.rerender(<Markdown options={{ streaming: true }} markdown={"```maybe\nxy"} />);
    const after = view.container.querySelector("pre");
    expect(after).toBe(before);
    expect(after?.textContent).toBe("xy\n");
    off();
  });

  test("先不接、后来落了内容：探针转回可见，兜底卸载", () => {
    let accept = false;
    const off = registerFence("later", ({ code }) => (accept ? <b data-later={code}>later</b> : null));
    const view = render(<Markdown markdown={"```later\nx\n```"} />);
    expect(view.container.querySelector("pre")?.textContent).toBe("x");
    expect(view.container.querySelector("[data-later]")).toBeNull();
    accept = true;
    view.rerender(<Markdown markdown={"```later\ny\n```"} />);
    expect(view.container.querySelector("[data-later]")?.getAttribute("data-later")).toBe("y\n");
    expect(view.container.querySelector("pre")).toBeNull();
    off();
  });

  test("流入状态上报：围栏闭合前后 incomplete 翻转", () => {
    const off = registerFence("flow", ({ incomplete }) => <b data-inc={incomplete ? "1" : "0"}>flow</b>);
    const view = render(<Markdown options={{ streaming: true }} markdown={"```flow\nstep"} />);
    expect(view.container.querySelector("[data-inc]")?.getAttribute("data-inc")).toBe("1");
    view.rerender(<Markdown options={{ streaming: true }} markdown={"```flow\nstep\n```"} />);
    expect(view.container.querySelector("[data-inc]")?.getAttribute("data-inc")).toBe("0");
    off();
  });
});

describe("svg 围栏", () => {
  test("整份文档进 <img>，文档 DOM 里没有内联 svg", () => {
    const { container } = render(
      <Markdown markdown={'```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle r="2"/></svg>\n```'} />,
    );
    const image = container.querySelector("img.md-svg-image");
    expect(image).not.toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    expect(documentOf(image!)).toContain("<circle");
    // viewBox 的宽成了显示宽度
    expect((image as HTMLElement).style.width).toBe("10px");
  });

  test("攻击向量原样留在图片里，文档 DOM 里一个都没有（靠沙箱，不靠过滤）", () => {
    const dirty =
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10">' +
      "<script>alert(1)</script>" +
      '<style>@import url(https://beacon.example/x); rect{fill:url(https://beacon.example/y)}</style>' +
      '<image href="https://beacon.example/px.png"/>' +
      '<a href="https://beacon.example/go"><text>x</text></a>' +
      '<rect onload="alert(1)" width="2" height="2"/></svg>';
    const { container } = render(<Markdown markdown={"```svg\n" + dirty + "\n```"} />);
    // 脚本、样式、外链、事件属性都不在文档里；唯一的元素是一个 img
    expect(container.querySelectorAll("script,style,image,a,[onload],[href],[src]:not(img)")).toHaveLength(0);
    const images = container.querySelectorAll("img");
    expect(images.length).toBe(1);
    // 它们逐样留在图片文档里：<img> 里的 SVG 不执行脚本、不加载外部资源
    const document = documentOf(images[0]!);
    expect(document).toContain("<script>");
    expect(document).toContain("beacon.example");
  });

  test("「内联才成立」的 SVG 也能出图：漏 xmlns、属性不带引号、裸 &", () => {
    const sloppy = '<svg viewBox="0 0 10 10" width=50><circle r=2 /><text>a & b</text></svg>';
    const normalized = toSvgDocument(sloppy);
    expect(normalized?.width).toBe(50);
    expect(normalized?.document).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(normalized?.document).toContain("a &amp; b");
    expect(normalized?.document).toContain('viewBox="0 0 10 10"');
  });

  test("良构的 XML 文档原样用：XML 声明、DOCTYPE、实体、注释都不被改写", () => {
    const wellFormed =
      '<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n' +
      '<svg xmlns="http://www.w3.org/2000/svg"><!-- 注释 --><text>a &amp; b</text></svg>';
    expect(toSvgDocument(wellFormed)?.document).toBe(wellFormed);
    // 没量纲信息的根元素：不写显示宽度，交给浏览器的图片默认尺寸
    expect(toSvgDocument(wellFormed)?.width).toBeUndefined();
    expect(toSvgImage("<svg/>")?.width).toBeUndefined();
    // CDATA 走的也是这条原样路径；测试环境的 XML 解析器不支持 CDATA，留给
    // 真浏览器验证（docs/pi-harness-frontend.md 的验证记录）
  });

  test("解析不出 <svg> 的退回普通代码块", () => {
    expect(toSvgImage("就是一段文字")).toBeNull();
    const { container } = render(<Markdown markdown={"```svg\n<rect/>\n```"} />);
    expect(container.querySelector("img")).toBeNull();
    // 尾部换行被 Streamdown 裁掉
    expect(container.querySelector("pre")?.textContent).toBe("<rect/>");
  });

  test("嵌套在列表与引用里的 svg 围栏同样成图", () => {
    const fence = (indent: string) => [`${indent}\x60\x60\x60svg`, `${indent}<svg viewBox="0 0 4 4"/>`, `${indent}\x60\x60\x60`].join("\n");
    const { container } = render(<Markdown markdown={"1. 步骤：\n\n" + fence("   ") + "\n\n> 引用：\n>\n" + fence("> ")} />);
    const images = container.querySelectorAll("img.md-svg-image");
    expect(images.length).toBe(2);
    expect(container.querySelector("li img.md-svg-image")).not.toBeNull();
    expect(container.querySelector("blockquote img.md-svg-image")).not.toBeNull();
  });

  test("显示宽度：width 的像素值优先，否则 viewBox 的宽", () => {
    expect(toSvgDocument('<svg width="50" viewBox="0 0 10, 10, 800, 400"/>')?.width).toBe(50);
    // 百分比宽度不是量纲，让位给 viewBox
    expect(toSvgDocument('<svg width="100%" viewBox="0 0 800 400"/>')?.width).toBe(800);
  });

  test("带 <style> 与 foreignObject 的文档（库类渲染产物的形状）同样整份进图片", () => {
    const produced =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="4 4 636 185" width="100%" style="max-width:636px">' +
      "<style>#m .edge{stroke:#333}</style>" +
      '<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">标签</div></foreignObject></svg>';
    const image = toSvgImage(produced);
    expect(image?.width).toBe(636);
    expect(image?.src).toContain("charset=utf-8,");
    const document = decodeURIComponent(image!.src.slice("data:image/svg+xml;charset=utf-8,".length));
    expect(document).toContain("<style>");
    expect(document).toContain("标签");
    // 组件面同样整份进图片：显示宽度落到 img 上
    const { container } = render(<Markdown markdown={"```svg\n" + produced + "\n```"} />);
    expect((container.querySelector("img.md-svg-image") as HTMLElement).style.width).toBe("636px");
  });

  test("流式：未闭合的 svg 围栏按已到的部分出图", () => {
    // svg 不欠图（与 mermaid 的「流入不画」不同）：沙箱里的 img 没有半渲染
    // 之说，已到的部分直接出图
    const { container } = render(<Markdown options={{ streaming: true }} markdown={'```svg\n<svg viewBox="0 0 4 4"><circle r="1"/>'} />);
    const image = container.querySelector("img.md-svg-image");
    expect(image).not.toBeNull();
    expect(documentOf(image!)).toContain("<circle");
  });
});

describe("mermaid 围栏（lazy libs 关闭：断结构，不拉真库）", () => {
  test("围栏落占位容器，原图代码在里面（语言 mermaid）", () => {
    const { container } = render(<Markdown markdown={"```mermaid\ngraph TD; A-->B;\n```"} />);
    const slot = container.querySelector(".md-fence-mermaid");
    expect(slot).not.toBeNull();
    // 画不出的（这里是被预载关掉的）留代码块；尾换行被 Streamdown 裁掉
    expect(slot?.hasAttribute("data-rendered")).toBe(false);
    expect(slot?.querySelector("pre")?.textContent).toBe("graph TD; A-->B;");
    expect(slot?.querySelector('[data-streamdown="code-block"]')?.getAttribute("data-language")).toBe("mermaid");
  });

  test("MermaidFence 流入中不画图：留代码块等闭合", async () => {
    setLazyLibsEnabled(true);
    const { container } = render(<MermaidFence code={"graph TD; A-->B;"} language="mermaid" incomplete />);
    await settle();
    expect(container.querySelector("pre")).not.toBeNull();
    expect(container.querySelector(".md-mermaid")).toBeNull();
    expect(container.querySelector(".md-fence-mermaid")?.hasAttribute("data-rendered")).toBe(false);
  });
});

describe("受信产物不可伪造", () => {
  test("模型写的 data-rendered/data-theme/<style> 落不了受信槽位", () => {
    // v2 的受信槽位：mermaid 产物由 React 部件经 dangerouslySetInnerHTML 注入
    // （fake 渲染器同形：外壳 + .md-mermaid），不来自 hast。模型正文里写的
    // 同形标记只能是文本
    const FakeMermaid = () => (
      <div className="md-fence md-fence-mermaid">
        <div
          className="md-mermaid"
          data-rendered="1"
          data-theme="dark"
          dangerouslySetInnerHTML={{ __html: '<svg><style>#s t{fill:red}</style><text>图</text></svg>' }}
        />
      </div>
    );
    const off = registerFence("mermaid", FakeMermaid);
    const { container } = render(
      <Markdown
        markdown={
          '<div data-rendered="1" data-theme="dark">假壳</div>\n\n<style>body{background:url(https://beacon.example/x)}</style>\n\n```mermaid\ngraph TD; A-->B;\n```'
        }
      />,
    );
    // 唯一携带受信标记的是 fake 注入的那一份
    const slots = container.querySelectorAll("[data-rendered]");
    expect(slots.length).toBe(1);
    expect(slots[0]?.closest(".md-fence-mermaid")).not.toBeNull();
    expect(container.querySelectorAll("[data-theme]")).toHaveLength(1);
    // 原始 <style> 落文本：文档里唯一的 style 元素在受信产物内部
    const styles = container.querySelectorAll("style");
    expect(styles.length).toBe(1);
    expect(styles[0]?.closest(".md-mermaid")).not.toBeNull();
    expect(container.textContent).toContain("假壳");
    expect(container.textContent).toContain("body{background:url(https://beacon.example/x)}");
    expect(container.querySelector("[src*='beacon.example']")).toBeNull();
    expect(container.querySelector("[href*='beacon.example']")).toBeNull();
    off();
  });
});

describe("MermaidFence 主题重画（fake mermaid，不拉真库）", () => {
  /** 主题源（生产接线形状：宿主配置后挂载，dark 变化推订阅者） */
  let theme: MarkdownTheme = "default";
  const themeListeners = new Set<() => void>();

  beforeEach(() => {
    gates.length = 0;
    theme = "default";
    themeListeners.clear();
    configureMarkdownHost({
      openLink: () => undefined,
      theme: {
        get: () => theme,
        subscribe: (cb) => {
          themeListeners.add(cb);
          return () => {
            themeListeners.delete(cb);
          };
        },
      },
    });
    setLazyLibsEnabled(true);
    // 画图的库装载换成 fake：render 不直接 resolve，走 gates 放行阀（第 n 次
    // 调用对应第 n 张图），主题重画测试据此控制就位时机；真库从不被装载
    setMermaidLoader(async () => ({
      initialize: () => undefined,
      render: (_id: string, _code: string) =>
        new Promise<{ svg: string }>((resolve) => {
          gates.push((svg) => resolve({ svg }));
        }),
    }));
  });

  afterEach(() => {
    setMermaidLoader(null);
    setLazyLibsEnabled(false);
    configureMarkdownHost({ openLink: () => undefined });
    cleanup();
  });

  function flushDraw(index: number, svg: string): void {
    gates[index]!(svg);
  }

  test("换主题重画：上一张图留到新图就位，data-theme 跟着走", async () => {
    const view = render(<MermaidFence code={"graph TD; A-->B;"} language="mermaid" incomplete={false} />);
    // 新图就位前是代码块
    await settle();
    expect(view.container.querySelector(".md-mermaid")).toBeNull();
    expect(gates.length).toBe(1);
    flushDraw(0, '<svg data-draw="v1"/>');
    await settle();
    expect(view.container.querySelector('[data-draw="v1"]')).not.toBeNull();
    expect(view.container.querySelector(".md-fence-mermaid")?.getAttribute("data-rendered")).toBe("1");
    expect(view.container.querySelector(".md-fence-mermaid")?.getAttribute("data-theme")).toBe("default");

    // 换主题：effect 按新主题重画，旧图留在位——不闪回代码
    theme = "dark";
    for (const listener of themeListeners) listener();
    await settle();
    expect(gates.length).toBe(2);
    expect(view.container.querySelector('[data-draw="v1"]')).not.toBeNull();
    flushDraw(1, '<svg data-draw="v2"/>');
    await settle();
    // 新图就位才换，主题值跟着新图走
    expect(view.container.querySelector('[data-draw="v2"]')).not.toBeNull();
    expect(view.container.querySelector('[data-draw="v1"]')).toBeNull();
    expect(view.container.querySelector(".md-fence-mermaid")?.getAttribute("data-theme")).toBe("dark");
  });

  test("lazy libs 关闭同样不画图：留代码块", async () => {
    setLazyLibsEnabled(false);
    const { container } = render(<MermaidFence code={"graph TD; B-->C;"} language="mermaid" incomplete={false} />);
    await settle();
    expect(gates.length).toBe(0);
    expect(container.querySelector("pre")).not.toBeNull();
    expect(container.querySelector(".md-mermaid")).toBeNull();
  });
});

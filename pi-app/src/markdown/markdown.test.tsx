/**
 * Markdown 管线的组件测试：安全（脚本/事件属性/javascript:/图片来源）、
 * 部件 classes/styles、块级 memo（追加时已渲染块的 DOM 身份不变）、
 * 围栏注册表、流式补全、alerts/表格/任务列表。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { Markdown } from "./index";
import { closeStreaming, parseBlocks, registerFence, renderBlockHtml, sanitizeHtml, svgImageMarkup, toSvgDocument } from "./render";

beforeEach(() => {
  document.body.innerHTML = "";
});
afterEach(() => cleanup());

describe("安全", () => {
  test("原始 HTML 不生效：script 与事件属性落为文本", () => {
    const { container } = render(<Markdown markdown={"<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>"} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
  });

  test("javascript: 链接不进 DOM", () => {
    const { container } = render(<Markdown markdown="[点我](javascript:alert(1))" />);
    // markdown-it 的 validateLink 先拦一道（不产 a），DOMPurify 兜底
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toContain("点我");
  });

  test("远程图片默认不发请求：src 删除、alt 保留", () => {
    const { container } = render(<Markdown markdown={"![备选](https://example.invalid/a.png)\n\n![图](data:image/svg+xml;base64,AAAA)"} />);
    const images = Array.from(container.querySelectorAll("img"));
    // svg 的 data URI 连 markdown-it 都不放行（BAD_DATA_URIS），只有一个 img
    expect(images.map((img) => img.getAttribute("src"))).toEqual([null]);
    expect(images[0]?.getAttribute("alt")).toBe("备选");
  });

  test("位图 data URI 放行；开关打开时放行 http(s)", () => {
    const { container } = render(<Markdown markdown="![图](data:image/png;base64,AAAA)" />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    const remote = render(<Markdown allowRemoteImages markdown="![图](https://example.invalid/a.png)" />);
    expect(remote.container.querySelector("img")?.getAttribute("src")).toBe("https://example.invalid/a.png");
    remote.unmount();
  });

  test("最终消毒不放行 <style>：文档级样式能改宿主界面、能经 url() 发请求", () => {
    const clean = sanitizeHtml('<style>body{background:url(https://beacon.example/x)}</style><p>文</p>');
    expect(clean.includes("style")).toBe(false);
    expect(clean).toContain("<p>文</p>");
  });
});

describe("部件样式", () => {
  test("classes 与 styles 落到对应部件", () => {
    const { container } = render(
      <Markdown
        markdown={"# 标题\n\n正文 `[code]` 与 [链接](https://example.invalid)\n\n```js\nvar x = 1\n```"}
        classes={{ heading1: "md-x-h1", code: "md-x-code", codeBlock: "md-x-block", link: "md-x-link" }}
        styles={{ root: { gap: 10, fontSize: 13 } }}
      />,
    );
    expect(container.querySelector("h1")?.classList.contains("md-x-h1")).toBe(true);
    expect(container.querySelector("code.md-code")?.classList.contains("md-x-code")).toBe(true);
    expect(container.querySelector("pre")?.classList.contains("md-x-block")).toBe(true);
    expect(container.querySelector("a")?.classList.contains("md-x-link")).toBe(true);
    const root = container.firstElementChild as HTMLElement;
    expect(root.style.gap).toBe("10px");
    expect(root.style.fontSize).toBe("13px");
  });

  test("styles.root 落在根元素，紧列表的 li 不挂部件样式（靠继承）", () => {
    const { container } = render(
      <Markdown markdown={"- 条目一\n- **粗体** 条目二"} styles={{ root: { fontSize: 13, fontStyle: "italic" } }} />,
    );
    const root = container.firstElementChild as HTMLElement;
    expect(root.style.fontSize).toBe("13px");
    expect(root.style.fontStyle).toBe("italic");
    const items = Array.from(container.querySelectorAll("li"));
    expect(items.length).toBe(2);
    // 未传 listItem：li 不出现内联样式，字号字重全部从 root 继承
    for (const item of items) expect(item.getAttribute("style")).toBeNull();
  });

  test("部件内联样式的数字字重不落 px：strong 拿到合法的 font-weight", () => {
    const { container } = render(<Markdown markdown="**粗**" styles={{ strong: { fontWeight: 600 } }} />);
    const style = container.querySelector("strong")!.getAttribute("style")!;
    // styleToCss 的 px 化曾产出 font-weight:600px 这种非法声明、被浏览器静默丢弃
    expect(style).toContain("font-weight:600");
    expect(style).not.toContain("px");
  });

  test("selectable 打开文本选择", () => {
    const { container } = render(<Markdown markdown="正文" selectable />);
    expect((container.firstElementChild as HTMLElement).style.userSelect).toBe("text");
  });
});

describe("块级 memo", () => {
  /** 块内的段落节点：外层 .md-block 由 React 持有、身份天然不变，innerHTML
   * 被重设时换掉的是里面的节点——memo 守的是它们 */
  const paragraphs = (view: { container: HTMLElement }) => Array.from(view.container.querySelectorAll(".md-block > p"));

  test("追加文本时已渲染块的 DOM 节点身份不变", () => {
    const view = render(<Markdown markdown={"第一段\n\n第二段"} />);
    const before = paragraphs(view);
    expect(before.length).toBe(2);
    view.rerender(<Markdown markdown={"第一段\n\n第二段\n\n第三段"} />);
    const after = paragraphs(view);
    expect(after.length).toBe(3);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).not.toBe(before[0]);
    // 末块内容变了：重渲染的是它自己
    expect(after[2]?.textContent).toContain("第三段");
  });

  test("调用方每次给新的内联 styles 对象：装饰按值比较，已渲染块的节点仍不变", () => {
    const view = render(<Markdown markdown={"第一段\n\n第二段"} styles={{ paragraph: { color: "red" } }} />);
    const before = paragraphs(view);
    // 同样的值、新的对象字面量（entry-row 就是每次渲染现写 styles）
    view.rerender(<Markdown markdown={"第一段\n\n第二段"} styles={{ paragraph: { color: "red" } }} />);
    const same = paragraphs(view);
    expect(same[0]).toBe(before[0]);
    expect(same[1]).toBe(before[1]);
    // 样式的值真的变了，块才重渲染
    view.rerender(<Markdown markdown={"第一段\n\n第二段"} styles={{ paragraph: { color: "blue" } }} />);
    const changed = paragraphs(view);
    expect(changed[0]).not.toBe(before[0]);
    expect((changed[0] as HTMLElement).style.color).toBe("blue");
  });
});

describe("SVG 按图片嵌入", () => {
  /** 取出 <img> 的 data URL 里的 SVG 文档 */
  function documentOf(img: Element): string {
    const src = img.getAttribute("src") ?? "";
    const prefix = "data:image/svg+xml;charset=utf-8,";
    expect(src.startsWith(prefix)).toBe(true);
    return decodeURIComponent(src.slice(prefix.length));
  }

  test("svg 围栏：整份文档进 <img>，文档 DOM 里没有内联 svg", () => {
    const { container } = render(
      <Markdown markdown={'```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle r="2"/></svg>\n```'} />,
    );
    const image = container.querySelector("img.md-svg-image");
    expect(image).not.toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    expect(documentOf(image!)).toContain("<circle");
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
    expect(svgImageMarkup("<svg/>")).not.toContain("style=");
    // CDATA 走的也是这条原样路径；测试环境的 XML 解析器不支持 CDATA，留给
    // 真浏览器验证（docs/pi-harness-frontend.md 的验证记录）
  });

  test("解析不出 <svg> 的退回普通代码块", () => {
    expect(svgImageMarkup("就是一段文字")).toBeNull();
    const { container } = render(<Markdown markdown={"```svg\n<rect/>\n```"} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toBe("<rect/>\n");
  });

  test("嵌套在列表与引用里的 svg 围栏同样成图", () => {
    const fence = (indent: string) => [`${indent}\x60\x60\x60svg`, `${indent}<svg viewBox="0 0 4 4"/>`, `${indent}\x60\x60\x60`].join("\n");
    const { container } = render(
      <Markdown markdown={"1. 步骤：\n\n" + fence("   ") + "\n\n> 引用：\n>\n" + fence("> ")} />,
    );
    const images = container.querySelectorAll("img.md-svg-image");
    expect(images.length).toBe(2);
    expect(container.querySelector("li img.md-svg-image")).not.toBeNull();
    expect(container.querySelector("blockquote img.md-svg-image")).not.toBeNull();
  });

  test("显示宽度：width 的像素值优先，否则 viewBox 的宽", () => {
    expect((svgImageMarkup('<svg width="50" viewBox="0 0 10, 10, 800, 400"/>') ?? "").includes('style="width:50px"')).toBe(true);
    // 百分比宽度不是量纲，让位给 viewBox
    expect((svgImageMarkup('<svg width="100%" viewBox="0 0 800 400"/>') ?? "").includes('style="width:800px"')).toBe(true);
  });

  test("带 <style> 与 foreignObject 的文档（库类渲染产物的形状）同样整份进图片", () => {
    const produced =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="4 4 636 185" width="100%" style="max-width:636px">' +
      "<style>#m .edge{stroke:#333}</style>" +
      '<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">标签</div></foreignObject></svg>';
    const markup = svgImageMarkup(produced) ?? "";
    expect(markup.startsWith('<img class="md-svg-image"')).toBe(true);
    expect(markup).toContain('style="width:636px"');
    const document = decodeURIComponent(markup.slice(markup.indexOf("charset=utf-8,") + "charset=utf-8,".length, -2));
    expect(document).toContain("<style>");
    expect(document).toContain("标签");
  });

  test("流式：未闭合的 svg 围栏按已到的部分出图", () => {
    const { container } = render(<Markdown options={{ streaming: true }} markdown={'```svg\n<svg viewBox="0 0 4 4"><circle r="1"/>'} />);
    const image = container.querySelector("img.md-svg-image");
    expect(image).not.toBeNull();
    expect(documentOf(image!)).toContain("<circle");
  });
});

describe("围栏与扩展", () => {
  test("注册表：按语言渲染、注销后回到普通代码块", () => {
    const off = registerFence("demo", (code) => `<b data-demo="${code}">demo</b>`);
    const first = render(<Markdown markdown={"```demo\nabc\n```"} />);
    // 受信产物逐字进文档：不经消毒，属性值不会被规范化（DOMPurify 会 trim 属性值）
    expect(first.container.querySelector("[data-demo]")?.getAttribute("data-demo")).toBe("abc\n");
    first.unmount();
    off();
    const second = render(<Markdown markdown={"```demo\nabc\n```"} />);
    expect(second.container.querySelector("[data-demo]")).toBeNull();
    expect(second.container.querySelector("pre")).not.toBeNull();
  });

  test("breaks 选项：单换行即 <br>（思考泳道用）；默认软换行按空格", () => {
    const withBreaks = render(<Markdown options={{ breaks: true }} markdown={"第一行\n第二行"} />);
    expect(withBreaks.container.querySelector("br")).not.toBeNull();
    withBreaks.unmount();
    const soft = render(<Markdown markdown={"第一行\n第二行"} />);
    expect(soft.container.querySelector("br")).toBeNull();
  });

  test("mermaid 占位带 data-md-code：换主题重画时装配 effect 从这里取回图源", () => {
    const { container } = render(<Markdown markdown={"```mermaid\ngraph TD; A-->B;\n```"} />);
    const slot = container.querySelector(".md-fence-mermaid") as HTMLElement;
    expect(slot.dataset.mdCode).toBe(encodeURIComponent("graph TD; A-->B;\n"));
    expect(decodeURIComponent(slot.dataset.mdCode!)).toBe("graph TD; A-->B;\n");
  });

  test("mermaid 围栏落占位容器，原图代码在里面", () => {
    const { container } = render(<Markdown markdown={"```mermaid\ngraph TD; A-->B;\n```"} />);
    const slot = container.querySelector(".md-fence-mermaid");
    expect(slot).not.toBeNull();
    expect(slot?.querySelector("pre")?.textContent).toBe("graph TD; A-->B;\n");
  });

  test("渲染器返回 null：不归它画的退回普通代码块", () => {
    const off = registerFence("maybe", () => null);
    const { container } = render(<Markdown markdown={"```maybe\nx\n```"} />);
    expect(container.querySelector("pre")).not.toBeNull();
    off();
  });

  test("受信产物不可伪造：模型正文里写的 data-md-slot 只是文本", () => {
    const { container } = render(
      <Markdown markdown={'<div data-md-slot="0">假壳</div>\n\n```svg\n<svg viewBox="0 0 4 4"/>\n```'} />,
    );
    // html:false——原始 HTML 落为文本；块里唯一的壳来自 fence 规则
    expect(container.querySelectorAll("[data-md-slot]").length).toBe(1);
    expect(container.textContent).toContain('<div data-md-slot="0">假壳</div>');
    expect(container.querySelectorAll("img.md-svg-image").length).toBe(1);
  });

  test("mermaid 的占位块与普通块同路：没有受信槽位，照常消毒", () => {
    const [block] = parseBlocks("```mermaid\ngraph TD; A-->B;\n```");
    expect(block?.slots).toEqual([]);
    const html = renderBlockHtml(block!);
    expect(html.includes("md-fence-mermaid")).toBe(true);
    expect(html).toContain("graph TD; A--&gt;B;");
  });

  test("数学落 MathML，不需要字体文件", () => {
    const { container } = render(<Markdown markdown="$x^2 + 1$" />);
    expect(container.querySelector("math")).not.toBeNull();
  });

  test("GFM alerts 抬成 alert 并剥前缀", () => {
    const { container } = render(<Markdown markdown={"> [!NOTE]\n> 提醒内容"} />);
    const box = container.querySelector(".md-alert-note");
    expect(box).not.toBeNull();
    expect(box?.textContent).not.toContain("[!NOTE]");
    expect(box?.textContent).toContain("提醒内容");
  });

  test("表格与任务列表", () => {
    const { container } = render(
      <Markdown markdown={"| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] 完成\n- [ ] 待办"} />,
    );
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelectorAll("input[type=checkbox]").length).toBe(2);
  });
});

describe("流式", () => {
  test("未闭合的代码栅栏按闭合显示", () => {
    const { container } = render(<Markdown options={{ streaming: true }} markdown={"```python\nprint(1)"} />);
    expect(container.querySelector("pre")).not.toBeNull();
    expect(container.textContent).not.toContain("```");
  });

  test("closeStreaming 不数栅栏内部的记号（评审 nit 5）", () => {
    // ```bash 里的 ~~~ 是内容，不是围栏记号：未闭合的 bash 补 ```，不补 ~~~
    expect(closeStreaming("```bash\n~~~\necho hi")).toBe("```bash\n~~~\necho hi\n```");
    // 已闭合的 bash 里夹 ~~~：什么都不补
    expect(closeStreaming("```bash\n~~~\necho hi\n```")).toBe("```bash\n~~~\necho hi\n```");
    // 栅栏内的 ** 与 ` 不算配平
    expect(closeStreaming("```\n** `\n```")).toBe("```\n** `\n```");
  });

  test("closeStreaming 补全围栏、粗体与数学块", () => {
    expect(closeStreaming("```js\nx")).toBe("```js\nx\n```");
    expect(closeStreaming("**加粗")).toBe("**加粗**");
    expect(closeStreaming("$$x")).toBe("$$x\n$$");
    expect(closeStreaming("完整的")).toBe("完整的");
  });

  test("链接点击只上报不导航", () => {
    let seen: string | undefined;
    const { container } = render(
      <Markdown markdown="[链接](https://example.invalid/x)" onLinkPress={(event) => (seen = event.url)} />,
    );
    const anchor = container.querySelector("a")!;
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(seen).toBe("https://example.invalid/x");
    expect(anchor.getAttribute("href")).toBe("https://example.invalid/x");
  });
});

describe("换行契约", () => {
  test("根容器声明 overflow-wrap anywhere：不可断行长 URL 在挂载面内折行", () => {
    const url = `https://example.invalid/${"a".repeat(240)}`;
    const { container } = render(<Markdown markdown={url} />);
    const root = container.querySelector<HTMLElement>(".md-root")!;
    // 契约钉在根容器（可继承，全挂载面一次生效）；happy-dom 不做布局，
    // 折行观感留目视验收，这里防「各挂载面单独补 break-words」式回归
    expect(root.style.overflowWrap).toBe("anywhere");
    expect(container.querySelector("a")?.getAttribute("href")).toBe(url);
  });

  test("调用方装饰可压过换行契约（styles.root 优先）", () => {
    const { container } = render(<Markdown markdown="x" styles={{ root: { overflowWrap: "normal" } }} />);
    expect(container.querySelector<HTMLElement>(".md-root")!.style.overflowWrap).toBe("normal");
  });
});

describe("链接打开（组件层默认，issue_3）", () => {
  // 通道夹具照 shell.test.ts / open-link.test.ts 同款：离开本 describe 时
  // 还原现场，不泄漏给别的用例与文件
  const objects: Record<string, unknown> = {};
  let calls: Array<[string, string]> = [];
  const realQWebChannel = window.QWebChannel;
  const realPlatform = Object.getOwnPropertyDescriptor(window.navigator, "platform");

  function setPlatform(value: string): void {
    Object.defineProperty(window.navigator, "platform", { value, configurable: true });
  }

  beforeEach(() => {
    calls = [];
    objects.shell = {
      openExternal: (url: string) => calls.push(["openExternal", url]),
      openFile: () => {},
      openBrowserSheet: (url: string) => calls.push(["openBrowserSheet", url]),
      closeSheet: () => {},
    };
    window.QWebChannel = (_transport, onReady) => {
      onReady({ objects });
    };
    window.qt = { webChannelTransport: {} };
    setPlatform("Linux x86_64");
  });

  afterEach(() => {
    if (realQWebChannel) window.QWebChannel = realQWebChannel;
    else delete window.QWebChannel;
    delete window.qt;
    delete objects.shell;
    if (realPlatform) Object.defineProperty(window.navigator, "platform", realPlatform);
    else delete (window.navigator as { platform?: string }).platform;
    cleanup();
  });

  /** 冲刷微任务队列：openLink → shell → connectChannel 是多拍 async 链 */
  function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  function press(anchor: Element, init: MouseEventInit = {}): void {
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
  }

  test("缺省 onLinkPress：单击 http(s) → 集成浏览器（openBrowserSheet）", async () => {
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    press(container.querySelector("a")!);
    await flush();
    expect(calls).toEqual([["openBrowserSheet", "https://example.invalid/x"]]);
  });

  test("mac ⌘+单击 → 系统默认浏览器（openExternal）", async () => {
    setPlatform("MacIntel");
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    press(container.querySelector("a")!, { metaKey: true });
    await flush();
    expect(calls).toEqual([["openExternal", "https://example.invalid/x"]]);
  });

  test("Linux Ctrl+单击 → 系统默认浏览器", async () => {
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    press(container.querySelector("a")!, { ctrlKey: true });
    await flush();
    expect(calls).toEqual([["openExternal", "https://example.invalid/x"]]);
  });

  test("Linux Meta+单击不算主修饰键：原始键位进 openLink，仍 integrated", async () => {
    // 回归防护：若把 nsh 融合语义（control = Ctrl 或 ⌘）喂给 openLink，
    // Linux/Win 的 Meta(Win)+单击会被误判成 Ctrl 而进系统浏览器
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    press(container.querySelector("a")!, { metaKey: true });
    await flush();
    expect(calls).toEqual([["openBrowserSheet", "https://example.invalid/x"]]);
  });

  test("mailto: 单击 → 系统默认处理，不进集成浏览器", async () => {
    const { container } = render(<Markdown markdown="[写信](mailto:a@example.invalid)" />);
    press(container.querySelector("a")!);
    await flush();
    expect(calls).toEqual([["openExternal", "mailto:a@example.invalid"]]);
  });

  test("危险 href（DOM 被改写/mermaid 产物）与相对引用：拒绝，零动作", async () => {
    const { container } = render(<Markdown markdown="[相对](./a.md)" />);
    const anchor = container.querySelector("a")!;
    press(anchor);
    // 模拟消毒后 DOM 被改写进危险 scheme：委托层照拒（open-link 的第一道闸）
    anchor.setAttribute("href", "javascript:alert(1)");
    press(anchor);
    anchor.setAttribute("href", "data:text/html,x");
    press(anchor, { metaKey: true });
    await flush();
    expect(calls).toHaveLength(0);
  });

  test("onLinkPress 覆盖默认：只上报，不经通道打开任何东西", async () => {
    let seen: string | undefined;
    const { container } = render(
      <Markdown markdown="[链接](https://example.invalid/x)" onLinkPress={(event) => (seen = event.url)} />,
    );
    press(container.querySelector("a")!);
    await flush();
    expect(seen).toBe("https://example.invalid/x");
    expect(calls).toHaveLength(0);
  });

  test("键盘可达：锚点保留 href 可聚焦，Enter 的 click 走单击语义", async () => {
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    const anchor = container.querySelector<HTMLAnchorElement>("a")!;
    // 原生可聚焦（href 在、无 tabindex=-1）；真实浏览器里 Enter 对聚焦锚点
    // 产生无修饰键的 click——这里按该事件形状验收委托层
    expect(anchor.getAttribute("href")).toBe("https://example.invalid/x");
    expect(anchor.tabIndex).toBe(0);
    anchor.focus();
    expect(document.activeElement).toBe(anchor);
    press(anchor);
    await flush();
    expect(calls).toEqual([["openBrowserSheet", "https://example.invalid/x"]]);
  });
});

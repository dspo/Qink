/**
 * Markdown v2 包装层（Streamdown 加固包装）的组件测试：安全基线、样式契约、
 * 块级 memo、读法选项、流式补全、换行契约、链接委托。引擎从 @steer/markdown
 * （markdown-it + DOMPurify 管线）换成 Streamdown，本文件逐条接住旧套件
 * markdown/src/markdown.test.tsx（8 组 42 条）的保证：机制换了的对齐新机制
 * 的等价保证，纯旧机制断言标 N/A。围栏（注册表 / svg / mermaid）与宿主接线
 * （真桥矩阵）分别在 fences.test.tsx 与 host.test.tsx。
 *
 * 移植映射（旧测试 → 新测试 / N.A.）：
 *
 * | 旧测试 | 去向 |
 * |---|---|
 * | 安全·原始 HTML 不生效 | 安全基线·原始 HTML 落为文本 |
 * | 安全·javascript: 链接不进 DOM | 安全基线·javascript: 链接不进 DOM |
 * | 安全·远程图片默认不发请求 | 安全基线·远程图片默认不发请求 |
 * | 安全·位图 data URI 放行 | 安全基线·位图 data URI 放行（并钉 svg data URI 不当图、allowRemoteImages 放行 http(s)） |
 * | 安全·消毒不放行 <style> | 安全基线·<style> 永不放行（旧走 sanitizeHtml 单测；v2 无消毒导出面，改钉 DOM：原始 HTML 落文本、无 style 元素） |
 * | 部件样式·classes/styles 落部件 | N/A——v2 无 classes/styles props，排版收进 markdown.css（data-streamdown 钩子）；可观察面由样式契约三条钉住 |
 * | 部件样式·styles.root 落根、li 不挂样式 | 样式契约·根上的 className/style/testID（root 半边）；li 内联样式半边 N/A——v2 部件样式全走 CSS 继承，li 无内联样式结构上成立 |
 * | 部件样式·strong 字重合法 | 样式契约·strong 落到合法字重（机制换：markdown.css 的 500 经级联落到部件） |
 * | 部件样式·selectable | 样式契约·selectable |
 * | 块级 memo·追加 DOM 身份不变 | 块级 memo·追加文本时段落的 DOM 身份不变 |
 * | 块级 memo·styles 按值比较 | 块级 memo·调用方每轮新 style 对象只动根（等价保证：装饰变化不 churn 块 DOM） |
 * | SVG·整份文档进 <img> | fences.test·svg 围栏 |
 * | SVG·攻击向量原样留在图片里 | fences.test·svg 围栏 |
 * | SVG·「内联才成立」也能出图 | fences.test·toSvgDocument |
 * | SVG·良构 XML 原样用 | fences.test·toSvgDocument |
 * | SVG·解析不出退回代码块 | fences.test·svg 围栏 |
 * | SVG·列表与引用内成图 | fences.test·svg 围栏 |
 * | SVG·显示宽度 | fences.test·svg 围栏 |
 * | SVG·<style>/foreignObject 整份进图 | fences.test·svg 围栏 |
 * | SVG·流式未闭合按部分出图 | fences.test·svg 围栏 |
 * | 围栏·注册表 | fences.test·围栏注册表 |
 * | 围栏·breaks 选项 | 读法选项·breaks |
 * | 围栏·mermaid 占位带 data-md-code | N/A——DOM 槽位机制没了，图源在 React 状态里；「换主题重画取回图源」由 fences.test·MermaidFence 主题重画钉住 |
 * | 围栏·mermaid 落占位原图在内 | fences.test·mermaid 围栏 |
 * | 围栏·渲染器返回 null 退回代码块 | fences.test·围栏注册表（移植暴露壳层缺陷：落 null 时内容消失，已修 FenceSlot 兜底） |
 * | 围栏·受信产物不可伪造 | fences.test·受信产物不可伪造（v2 钉 data-rendered / data-theme / <style>） |
 * | 围栏·mermaid 占位与普通块同路消毒 | N/A——v2 无受信槽位，产物经 React 注入、不来自 hast；伪造面由上一条覆盖 |
 * | 围栏·数学落 MathML | 读法选项·数学走 KaTeX（机制换：断 .katex 而非裸 math） |
 * | 围栏·GFM alerts | GFM 扩展·alerts 抬框剥前缀 |
 * | 围栏·表格与任务列表 | GFM 扩展·表格与任务列表（并钉 checked/disabled）；脚注 id 前缀并入安全基线 |
 * | 流式·未闭合栅栏按闭合显示 | 流式·未闭合围栏按闭合显示（v2 加钉 data-incomplete 与闭合转场） |
 * | 流式·closeStreaming 不数内部记号 | 流式·栅栏内的记号是内容（closeStreaming 不再导出，改经组件 options.streaming 钉） |
 * | 流式·closeStreaming 补全围栏/粗体/数学 | 流式·半开粗体与数学块按闭合显示（围栏半开由流式第一条钉） |
 * | 流式·链接点击只上报不导航 | 链接·onLinkPress 只上报不导航 |
 * | 换行契约·根容器 anywhere | 换行契约·根容器 anywhere |
 * | 换行契约·调用方可压过 | 换行契约·调用方 style 优先 |
 * | 宿主·单击委托原始键位 | 链接（宿主缺省打开）·单击委托 |
 * | 宿主·修饰键原样上报 | 链接（宿主缺省打开）·Meta 不融进 control |
 * | 宿主·危险 href 照样委托 | 链接（宿主缺省打开）·危险 href 照样委托 |
 * | 宿主·onLinkPress 覆盖缺省 | 链接（宿主缺省打开）·onLinkPress 覆盖 |
 * | 宿主·键盘可达 | 链接（宿主缺省打开）·键盘可达 |
 * | 宿主·未配置不抛错 | 链接（宿主缺省打开）·未配置降级（warn 一次的降级面在 host.test.tsx 用 fresh 模块钉） |
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { Markdown } from "./index";
import { configureMarkdownHost } from "./host";

beforeEach(() => {
  document.body.innerHTML = "";
});
afterEach(() => cleanup());

describe("安全基线", () => {
  test("原始 HTML 不生效：script 与事件属性落为文本", () => {
    const { container } = render(<Markdown markdown={"<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>"} />);
    // 不装 rehype-raw：原始 HTML 不进 hast，整个落为转义文本
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
    expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  test("javascript: 链接不进 DOM", () => {
    const { container } = render(<Markdown markdown="[点我](javascript:alert(1))" />);
    // 消毒 schema 先剥 href，harden 的 linkBlockPolicy 再兜一道：落成纯文本 span
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toContain("点我");
  });

  test("远程图片默认不发请求：alt 保留为文本，无 img", () => {
    const { container } = render(
      <Markdown markdown={"![备选](https://example.invalid/a.png)\n\n![图](data:image/svg+xml;base64,AAAA)"} />,
    );
    // harden 拦远程来源（落替代文字）；svg data URI 过得了消毒、过不了部件
    // 白名单（位图以外不放行），两处都不留 img、不发请求
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("备选");
    expect(container.querySelector('[data-streamdown="image-blocked"]')?.textContent).toBe("图");
  });

  test("位图 data URI 放行；svg data URI 不当图渲染；开关打开时放行 http(s)", () => {
    const png = render(<Markdown markdown="![图](data:image/png;base64,AAAA)" />);
    expect(png.container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    png.unmount();
    const webp = render(<Markdown markdown="![图](data:image/webp;base64,AAAA)" />);
    expect(webp.container.querySelector("img")?.getAttribute("src")).toBe("data:image/webp;base64,AAAA");
    webp.unmount();
    const remote = render(<Markdown allowRemoteImages markdown="![图](https://example.invalid/a.png)" />);
    expect(remote.container.querySelector("img")?.getAttribute("src")).toBe("https://example.invalid/a.png");
    remote.unmount();
  });

  test("<style> 永不放行：原始落文本，文档里没有 style 元素", () => {
    const { container } = render(
      <Markdown markdown={"<style>body{background:url(https://beacon.example/x)}</style>正文"} />,
    );
    // 旧套件在消毒导出面上钉；v2 的消毒在 hast 管线里——最终 observable 一致：
    // 文档级样式进不了 DOM，url() 的 beacon 无处可挂
    expect(container.querySelector("style")).toBeNull();
    expect(container.querySelector("[src*='beacon.example']")).toBeNull();
    expect(container.querySelector("[href*='beacon.example']")).toBeNull();
    expect(container.textContent).toContain("body{background:url(https://beacon.example/x)}");
    expect(container.textContent).toContain("正文");
  });

  test("锚点不落 target/rel：页面从不自导航，去向归根上的点击委托", () => {
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    const anchor = container.querySelector("a")!;
    // rehype-harden 会写 target=_blank 与 rel，包装层的部件把它们丢掉
    expect(anchor.hasAttribute("target")).toBe(false);
    expect(anchor.hasAttribute("rel")).toBe(false);
    expect(anchor.getAttribute("href")).toBe("https://example.invalid/x");
  });

  test("脚注 id 保留 user-content-fn- 前缀（DOM clobbering 防护）", () => {
    const { container } = render(<Markdown markdown={"正文[^1]\n\n[^1]: 注"} />);
    expect(container.querySelector("a")?.getAttribute("href")).toBe("#user-content-fn-1");
    expect(container.querySelector("#user-content-fn-1")).not.toBeNull();
    // 裸的 fn-1 会与页面自有 id 冲突（clobbering），GitHub 前缀必须留着
    expect(container.querySelector("[id='fn-1']")).toBeNull();
  });
});

describe("样式契约", () => {
  test("根上的 className / style / testID 落到根元素", () => {
    const { container } = render(
      <Markdown markdown="正文" className="md-x-here" style={{ gap: 10, fontSize: 13 }} testID="md-under-test" />,
    );
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toBe("md-root md-x-here");
    expect(root.style.gap).toBe("10px");
    expect(root.style.fontSize).toBe("13px");
    expect(root.dataset.testid).toBe("md-under-test");
  });

  test("strong 落到合法字重：markdown.css 的 500 真的级联到部件", async () => {
    // 旧套件钉的是「数字字重不落 px」；v2 字重来自 markdown.css（粗体靠字重
    // 分层）。把整份 css 注进文档取 computed——顺带钉住钩子配对：规则键在
    // data-streamdown="strong" 上，Streamdown 渲染的正是这个部件
    const css = await Bun.file(new URL("./markdown.css", import.meta.url)).text();
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
    try {
      const { container } = render(<Markdown markdown="**粗**" />);
      const strong = container.querySelector('[data-streamdown="strong"]');
      expect(strong).not.toBeNull();
      const weight = Number(getComputedStyle(strong!).fontWeight);
      expect(weight).toBe(500);
    } finally {
      style.remove();
    }
  });

  test("selectable 打开文本选择", () => {
    const { container } = render(<Markdown markdown="正文" selectable />);
    expect((container.firstElementChild as HTMLElement).style.userSelect).toBe("text");
    const plain = render(<Markdown markdown="正文" />);
    expect((plain.container.firstElementChild as HTMLElement).style.userSelect).toBe("");
    plain.unmount();
  });

  /**
   * 把 markdown.css 注进文档后跑断言，跑完移除。utilities 是 Streamdown 给部件
   * 挂的 Tailwind 类的替身（测试环境没有 Tailwind）——按真实的层序摆在前面：
   * 排版规则不在任何 @layer 里，必须压得过它们。
   */
  async function withMarkdownCss(run: () => void): Promise<void> {
    const css = await Bun.file(new URL("./markdown.css", import.meta.url)).text();
    const utilities = document.createElement("style");
    utilities.textContent = ".my-4 { margin: 16px; } .py-1 { padding-top: 4px; padding-bottom: 4px; }";
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(utilities, style);
    try {
      run();
    } finally {
      style.remove();
      utilities.remove();
    }
  }

  function box(el: Element, property: "margin" | "padding"): [string, string] {
    const cs = getComputedStyle(el);
    return [cs[`${property}Top` as "marginTop"], cs[`${property}Bottom` as "marginBottom"]];
  }

  test("根上的节奏：首块顶、末块底归零（末段留 4），段间 6", async () => {
    await withMarkdownCss(() => {
      const { container } = render(<Markdown markdown={"一\n\n二\n\n三"} />);
      const margins = Array.from(container.querySelectorAll("[data-md-root] > p")).map((p) => box(p, "margin").join("/"));
      expect(margins).toEqual(["0px/6px", "6px/6px", "6px/4px"]);
    });
  });

  test("引用块与分割线的外边距不被通配归零压掉，也压得过部件上的 utilities", async () => {
    // 回归防护：根上的通配归零早先写成 `.md-root > [data-md-root] > *`，
    // 优先级高过按标签名写的规则，引用块与分割线的留白被清成 0
    await withMarkdownCss(() => {
      const { container } = render(<Markdown markdown={"段落\n\n> 引用\n\n---\n\n段落"} />);
      expect(box(container.querySelector("blockquote")!, "margin")).toEqual(["6px", "6px"]);
      expect(box(container.querySelector("hr")!, "margin")).toEqual(["12px", "12px"]);
    });
  });

  test("表格的框由内层容器出：包裹层的底色、内边距与边框整层退掉（框外不再套框）", async () => {
    // 回归防护：部件默认给包裹层一圈底色加 8px 内边距，表格自己的框外面多一圈
    // 底纹。那三个 utilities 在这里用替身摆在排版规则前面：排版规则不在
    // @layer 里，必须压得过它们
    const utilities = document.createElement("style");
    utilities.textContent = ".bg-sidebar { background-color: rgb(244, 244, 246); } .p-2 { padding: 8px; } .border { border: 1px solid rgb(228, 228, 232); }";
    document.head.append(utilities);
    try {
      await withMarkdownCss(() => {
        const { container } = render(<Markdown markdown={"| 列 |\n| --- |\n| 值 |"} />);
        const wrapper = container.querySelector('[data-streamdown="table-wrapper"]')!;
        const style = getComputedStyle(wrapper);
        expect(box(wrapper, "padding")).toEqual(["0px", "0px"]);
        expect(style.borderTopWidth).toBe("0px");
        expect(["transparent", "rgba(0, 0, 0, 0)"]).toContain(style.backgroundColor);
      });
    } finally {
      utilities.remove();
    }
  });

  test("条目的间距只由 2 的外边距出：部件垫的 py 归零", async () => {
    await withMarkdownCss(() => {
      const { container } = render(<Markdown markdown={"- 一\n- 二"} />);
      for (const li of container.querySelectorAll("li")) {
        expect(box(li, "padding")).toEqual(["0px", "0px"]);
        expect(box(li, "margin")).toEqual(["2px", "2px"]);
      }
    });
  });

  test("flush：末段的底边距也归零（自带内边距的气泡面）", async () => {
    await withMarkdownCss(() => {
      const { container } = render(<Markdown markdown="一句话" flush />);
      expect(box(container.querySelector("[data-md-root] > p")!, "margin")).toEqual(["0px", "0px"]);
    });
  });
});

describe("块级 memo", () => {
  test("追加文本时段落的 DOM 身份不变", () => {
    const view = render(<Markdown markdown={"第一段\n\n第二段"} />);
    const before = Array.from(view.container.querySelectorAll("p"));
    expect(before.length).toBe(2);
    view.rerender(<Markdown markdown={"第一段\n\n第二段\n\n第三段"} />);
    const after = Array.from(view.container.querySelectorAll("p"));
    expect(after.length).toBe(3);
    // 恒为块模式：追加只重渲染末块，前面块的节点原封不动
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).not.toBe(before[0]);
    expect(after[2]?.textContent).toContain("第三段");
  });

  test("调用方每轮给新的 style 对象：装饰只动根，块 DOM 不 churn", () => {
    // 旧套件钉「styles 按值比较、块不重渲染」；v2 没有 styles props，根装饰
    // 与块内容彻底分路——每轮新的对象字面量（entry-row 的写法）也好、值变了
    // 也好，块节点身份都不变
    const view = render(<Markdown markdown={"第一段\n\n第二段"} style={{ color: "red" }} />);
    const before = Array.from(view.container.querySelectorAll("p"));
    view.rerender(<Markdown markdown={"第一段\n\n第二段"} style={{ color: "red" }} />);
    let after = Array.from(view.container.querySelectorAll("p"));
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    view.rerender(<Markdown markdown={"第一段\n\n第二段"} style={{ color: "blue" }} />);
    after = Array.from(view.container.querySelectorAll("p"));
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect((view.container.firstElementChild as HTMLElement).style.color).toBe("blue");
  });
});

describe("读法选项", () => {
  test("breaks 选项：单换行即 <br>（思考泳道用）；默认软换行", () => {
    const withBreaks = render(<Markdown options={{ breaks: true }} markdown={"第一行\n第二行"} />);
    expect(withBreaks.container.querySelector("br")).not.toBeNull();
    withBreaks.unmount();
    const soft = render(<Markdown markdown={"第一行\n第二行"} />);
    expect(soft.container.querySelector("br")).toBeNull();
    soft.unmount();
  });

  test("数学走 KaTeX：.katex 落 DOM，MathML 只是它的伴生层", () => {
    // 旧引擎落裸 MathML；v2 经 KaTeX 渲染——断 .katex（连同字体排版的
    // katex-html），不是只认 math 元素
    const { container } = render(<Markdown markdown="$x^2 + 1$" />);
    expect(container.querySelector(".katex")).not.toBeNull();
    expect(container.querySelector("math")).not.toBeNull();
  });
});

describe("GFM 扩展", () => {
  test("alerts 抬成提示框并剥前缀", () => {
    const { container } = render(<Markdown markdown={"> [!NOTE]\n> 提醒内容"} />);
    const box = container.querySelector(".md-alert-note");
    expect(box).not.toBeNull();
    expect(box?.tagName).toBe("BLOCKQUOTE");
    expect(box?.classList.contains("md-alert")).toBe(true);
    expect(box?.getAttribute("data-alert")).toBe("note");
    expect(box?.textContent).not.toContain("[!NOTE]");
    expect(box?.textContent).toContain("提醒内容");
  });

  test("表格与任务列表：checkbox 保留 checked/disabled", () => {
    const { container } = render(<Markdown markdown={"| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] 完成\n- [ ] 待办"} />);
    expect(container.querySelector("table")).not.toBeNull();
    const boxes = Array.from(container.querySelectorAll("input[type=checkbox]"));
    expect(boxes.length).toBe(2);
    // task-list 语义在 DOM 属性上：勾选态按标记保留、不可点一律保留（样式只管呈现）
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, false]);
    for (const box of boxes) expect((box as HTMLInputElement).disabled).toBe(true);
  });
});

describe("流式", () => {
  test("未闭合的代码栅栏按闭合显示：素代码块带 data-incomplete，闭合后转染色路径", () => {
    const view = render(<Markdown options={{ streaming: true }} markdown={"```python\nprint(1)"} />);
    // 半开的代码每来一段就染色是白花的开销：流入中只落素代码
    const block = view.container.querySelector('[data-streamdown="code-block"]');
    expect(block).not.toBeNull();
    expect(block?.hasAttribute("data-incomplete")).toBe(true);
    expect(view.container.textContent).not.toContain("```");
    expect(view.container.textContent).toContain("print(1)");
    // 围栏闭合那一刻：欠着的染色路径接手，data-incomplete 摘掉
    view.rerender(<Markdown options={{ streaming: true }} markdown={"```python\nprint(1)\n```"} />);
    expect(view.container.querySelector("[data-incomplete]")).toBeNull();
    expect(view.container.querySelector("pre")).not.toBeNull();
  });

  test("栅栏内部的记号是内容：```bash 里夹 ~~~，补全不数它", () => {
    // closeStreaming 的等价保证挪进组件：补全只认围栏本身，~~~/``` 在栅栏里
    // 都不算记号
    const open = render(<Markdown options={{ streaming: true }} markdown={"```bash\n~~~\necho hi"} />);
    expect(open.container.querySelector("[data-incomplete]")).not.toBeNull();
    expect(open.container.textContent).not.toContain("```");
    expect(open.container.querySelector("pre")?.textContent).toContain("~~~");
    expect(open.container.querySelector("pre")?.textContent).toContain("echo hi");
    open.unmount();
    // 已闭合的 bash 里夹 ~~~：原样是内容，不被补全扰动
    const closed = render(<Markdown options={{ streaming: true }} markdown={"```bash\n~~~\necho hi\n```"} />);
    expect(closed.container.querySelector("[data-incomplete]")).toBeNull();
    expect(closed.container.textContent).toContain("~~~");
    expect(closed.container.textContent).toContain("echo hi");
    closed.unmount();
  });

  test("栅栏内的 ** 与 ` 不被补全配平", () => {
    const { container } = render(<Markdown options={{ streaming: true }} markdown={"```\n** `\n```"} />);
    // 补全若数栅栏内部的记号，会把内容改写——这里钉住逐字保留
    expect(container.querySelector("pre")?.textContent).toBe("** `");
  });

  test("半开粗体按闭合显示", () => {
    const { container } = render(<Markdown options={{ streaming: true }} markdown="**加粗" />);
    expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe("加粗");
    expect(container.textContent).not.toContain("**");
  });

  test("半开数学块按闭合显示", () => {
    const { container } = render(<Markdown options={{ streaming: true }} markdown="$$x" />);
    expect(container.querySelector(".katex")).not.toBeNull();
    expect(container.textContent).not.toContain("$$");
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

  test("调用方装饰可压过换行契约（style 优先于组件契约）", () => {
    const { container } = render(<Markdown markdown="x" style={{ overflowWrap: "normal" }} />);
    expect(container.querySelector<HTMLElement>(".md-root")!.style.overflowWrap).toBe("normal");
  });
});

describe("链接", () => {
  /** 冲刷微任务队列 */
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  function press(anchor: Element, init: MouseEventInit = {}): MouseEvent {
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
    anchor.dispatchEvent(event);
    return event;
  }

  test("onLinkPress 只上报不导航：preventDefault、href 保留、不经宿主", async () => {
    const calls: Array<[string, { control: boolean; meta: boolean }]> = [];
    configureMarkdownHost({
      openLink: (url, modifiers) => {
        calls.push([url, modifiers]);
      },
    });
    let seen: { url: string; modifiers: { shift: boolean; control: boolean; alt: boolean; meta: boolean } } | undefined;
    const { container } = render(
      <Markdown markdown="[链接](https://example.invalid/x)" onLinkPress={(event) => (seen = event)} />,
    );
    const anchor = container.querySelector("a")!;
    const event = press(anchor);
    expect(seen?.url).toBe("https://example.invalid/x");
    // 点击委托在根上拦下：默认导航被取消，页面自己不跳
    expect(event.defaultPrevented).toBe(true);
    expect(anchor.getAttribute("href")).toBe("https://example.invalid/x");
    await flush();
    expect(calls).toHaveLength(0);
    configureMarkdownHost({ openLink: () => undefined });
  });

  test("# 锚点文档内跳转：scrollIntoView 到目标，不经宿主 openLink", async () => {
    const calls: Array<unknown> = [];
    configureMarkdownHost({
      openLink: (url) => {
        calls.push(url);
      },
    });
    const { container } = render(<Markdown markdown={"脚注[^1]\n\n[^1]: 注\n\n[跳](#user-content-fn-1)"} />);
    const target = container.querySelector("#user-content-fn-1") as HTMLElement;
    let scrolled = "";
    target.scrollIntoView = () => {
      scrolled = target.id;
    };
    press(container.querySelector('a[href="#user-content-fn-1"]')!);
    await flush();
    expect(scrolled).toBe("user-content-fn-1");
    expect(calls).toHaveLength(0);
    configureMarkdownHost({ openLink: () => undefined });
  });
});

describe("链接（宿主缺省打开）", () => {
  // 包内断言委托语义：组件把单击交给宿主配置的 openLink（原始键位、不改写）。
  // scheme 白名单/危险拒绝/平台分派是宿主实现的职责——真桥 + QWebChannel
  // 夹具的平台矩阵见 host.test.tsx。
  type Call = [string, { control: boolean; meta: boolean }];
  let calls: Call[] = [];

  beforeEach(() => {
    calls = [];
    configureMarkdownHost({
      openLink: (url, modifiers) => {
        calls.push([url, modifiers]);
      },
    });
  });

  afterEach(() => {
    configureMarkdownHost({ openLink: () => undefined });
    cleanup();
  });

  function press(anchor: Element, init: MouseEventInit = {}): void {
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
  }

  test("宿主已配置：单击委托宿主 openLink，原始键位不融合", () => {
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    press(container.querySelector("a")!);
    expect(calls).toEqual([["https://example.invalid/x", { control: false, meta: false }]]);
  });

  test("修饰键原样上报：Meta+单击不融进 control（平台分派归宿主）", () => {
    // 回归防护：包装层若做融合语义（control = Ctrl 或 ⌘），宿主桥在
    // Linux/Win 的 Meta(Win)+单击会被误判成主修饰键而进系统浏览器
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    press(container.querySelector("a")!, { metaKey: true });
    expect(calls).toEqual([["https://example.invalid/x", { control: false, meta: true }]]);
  });

  test("危险 href（DOM 被改写/mermaid 产物）同样委托：拒绝职责在宿主实现", () => {
    const { container } = render(<Markdown markdown="[相对](./a.md)" />);
    const anchor = container.querySelector("a")!;
    press(anchor);
    // 模拟消毒后 DOM 被改写进危险 scheme：委托层不判 scheme（第一道闸在宿主
    // openLink 内），三次全部交给宿主，由宿主拒绝
    anchor.setAttribute("href", "javascript:alert(1)");
    press(anchor);
    anchor.setAttribute("href", "data:text/html,x");
    press(anchor, { metaKey: true });
    expect(calls).toHaveLength(3);
    expect(calls[2]![0]).toBe("data:text/html,x");
  });

  test("onLinkPress 覆盖宿主缺省：只上报，不经宿主 openLink", () => {
    let seen: string | undefined;
    const { container } = render(
      <Markdown markdown="[链接](https://example.invalid/x)" onLinkPress={(event) => (seen = event.url)} />,
    );
    press(container.querySelector("a")!);
    expect(seen).toBe("https://example.invalid/x");
    expect(calls).toHaveLength(0);
  });

  test("键盘可达：锚点保留 href 可聚焦，Enter 的 click 走单击语义", () => {
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    const anchor = container.querySelector<HTMLAnchorElement>("a")!;
    // 原生可聚焦（href 在、无 tabindex=-1）；真实浏览器里 Enter 对聚焦锚点
    // 产生无修饰键的 click——这里按该事件形状验收委托层
    expect(anchor.getAttribute("href")).toBe("https://example.invalid/x");
    expect(anchor.tabIndex).toBe(0);
    anchor.focus();
    expect(document.activeElement).toBe(anchor);
    press(anchor);
    expect(calls).toHaveLength(1);
  });

  test("宿主未配置降级：点击不抛错（FALLBACK 面；warn 一次在 host.test.tsx 钉）", () => {
    configureMarkdownHost({ openLink: () => undefined });
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    expect(() => press(container.querySelector("a")!)).not.toThrow();
  });
});

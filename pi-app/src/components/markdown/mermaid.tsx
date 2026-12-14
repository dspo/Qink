/**
 * mermaid 围栏：围栏闭合后延迟装载库、串行画图，产物内联；画不出来的留
 * 代码块。主题跟随外壳的 dark（深色用 dark 主题初始化），dark 变化时按新
 * 主题重画——上一张图留到新图就位，不闪回代码。
 */
import { memo, useEffect, useState, useSyncExternalStore } from "react";
import { lazyLibsEnabled } from "./lazy-libs";
import { markdownThemeSource, type MarkdownTheme } from "./host";
import type { FenceProps } from "./fences";
import { CodeFence } from "./parts";

/** mermaid 对外用得到的两个方法（类型按需收窄，不把 mermaid 的类型面带进本模块） */
interface MermaidApi {
  initialize(options: Record<string, unknown>): void;
  render(id: string, code: string): Promise<{ svg: string }>;
}

/** 库装载器：缺省动态 import 真库。组件测试经 setMermaidLoader 注入 fake——
 * bun 的 mock.module 对组件模块里的动态 import 不可靠（按引用方分缓存，注册
 * 时机还有竞态），画图路径的换缝跟 lazy-libs 一样收在本模块 */
let loadMermaid: () => Promise<MermaidApi> = () =>
  import("mermaid").then((mod) => mod.default as unknown as MermaidApi);

/** 测试注入画图的库装载器（传 null 还原真库的动态 import）；应用代码不需要碰 */
export function setMermaidLoader(replace: (() => Promise<MermaidApi>) | null): void {
  loadMermaid = replace ?? (() => import("mermaid").then((mod) => mod.default as unknown as MermaidApi));
}

/**
 * 画图的串行队列：mermaid 的配置是模块级单例（initialize 改的是全局），
 * 几张图并发画会互相覆盖主题。排队执行，一个任务失败不挡后面的。
 */
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

/** 产物缓存（主题 + 源码 → SVG）：转录重挂载、流式结束前后不重画 */
const CACHE_MAX = 64;
const cache = new Map<string, string>();
let renderCount = 0;

async function renderMermaid(code: string, theme: MarkdownTheme): Promise<string | null> {
  const key = `${theme}\u0000${code}`;
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  // 一张图失败不挡后面的图：失败的留代码块
  const svg = await enqueue(async () => {
    const mermaid = await loadMermaid();
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      // 解析失败时 mermaid 默认会把一张「Syntax error」错误图插进
      // document.body（聊天页底下多出它）；失败由我们自己处理
      suppressErrorRendering: true,
      theme,
      fontFamily: '"Geist Variable", "Steer CJK Fallback", ui-sans-serif, system-ui, sans-serif',
    });
    renderCount += 1;
    return (await mermaid.render(`md-mermaid-${renderCount}`, code)).svg;
  }).catch(() => null);
  if (svg === null) return null;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, svg);
  return svg;
}

export const MermaidFence = memo(function MermaidFence({ code, incomplete }: FenceProps) {
  const source = markdownThemeSource();
  const theme = useSyncExternalStore(source.subscribe, source.get);
  // 画好的图：连同画它时的源码一起记——源码变了就回到代码块等新图
  const [drawn, setDrawn] = useState<{ code: string; svg: string } | null>(null);

  useEffect(() => {
    if (incomplete || !lazyLibsEnabled()) return;
    let cancelled = false;
    // 主题变了（effect 重跑）时旧图留在位，新图就位才换
    void renderMermaid(code, theme).then((svg) => {
      if (!cancelled && svg !== null) setDrawn({ code, svg });
    });
    return () => {
      cancelled = true;
    };
  }, [code, theme, incomplete]);

  const svg = drawn?.code === code ? drawn.svg : null;
  // 产物直接内联，不再过消毒器（生态的通行做法：mermaid 在 strict 级别自己
  // 处理标签与链接）。残余风险见 docs/pi-harness-pitfalls.md 第 11 条：图源里的
  // %%{init}%% 指令能把 CSS 写进产物的 <style>，mermaid 把它限定在图自己的
  // id 之下，够不到图外的宿主元素；但其中的 url() 仍会让页面发请求（渲染
  // 期间与内联之后都是如此）。这是「模型内容默认不出网」的已知缺口，逐条
  // 过滤堵不干净；结构性对策是给会话页加 CSP，尚待决策
  // （pi-harness-decisions.md）——宿主侧并没有拦远程访问的配置
  return (
    <div className="md-fence md-fence-mermaid" data-rendered={svg ? "1" : undefined} data-theme={svg ? theme : undefined}>
      {svg !== null ? (
        <div className="md-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <CodeFence code={code} language="mermaid" />
      )}
    </div>
  );
});

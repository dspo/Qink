/**
 * Markdown 组件：属性面对齐 nsh 的 TextView（base.d.ts 的 TextViewProps，
 * 用法对齐 entry-row.tsx）。`markdown` 是 CommonMark + GFM（表格、
 * 任务列表、脚注、alerts）+ 公式 + mermaid/svg 围栏；`options.streaming`
 * 时半开语法按闭合显示；块级 memo——追加文本时没变的块保持 DOM 身份，
 * 只有末尾正在增长的块重渲染（markdown.markdown.test.tsx 有证明）。
 * 链接页面自己不导航：缺省走宿主配置的 openLink（configureMarkdownHost：
 * pi-app 接桥单击集成浏览器新页签、主修饰键系统默认浏览器、危险 scheme
 * 拒绝）——契约钉在宿主配置层，用户横幅/回复/思考泳道等全挂载面一次
 * 生效；调用方给 onLinkPress 则只上报（覆盖默认）。
 */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import {
  highlighterReady,
  lazyLibsEnabled,
  loadMermaid,
  parseBlocks,
  renderBlockHtml,
  type MarkdownClasses,
  type MarkdownStyles,
} from "./render";
import { markdownOpenLink, markdownThemeSource } from "./host";

/**
 * highlighterReady 信号的 store 形状（useSyncExternalStore 直读包内信号；
 * 引用恒稳，包因此不背任何响应式库）。
 */
const subscribeHighlighter = (onStoreChange: () => void): (() => void) =>
  highlighterReady.subscribe(onStoreChange);
const getHighlighterSnapshot = (): boolean => highlighterReady.value;

/**
 * mermaid 渲染的串行队列：mermaid 的配置是模块级单例（initialize 改的是
 * 全局），几个 Markdown 组件同时装配时并发 render 会互相覆盖主题。排队
 * 执行，一个任务失败不挡后面的
 */
let mermaidQueue: Promise<unknown> = Promise.resolve();
function enqueueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
  const run = mermaidQueue.then(task, task);
  mermaidQueue = run.catch(() => undefined);
  return run;
}

/** 链接按下时按住的修饰键（TextViewLinkPressEvent 的 Modifiers） */
export interface Modifiers {
  shift: boolean;
  control: boolean;
  alt: boolean;
  meta: boolean;
}

export type { MarkdownClasses, MarkdownStyles };

export interface MarkdownProps {
  /** 文档本身（CommonMark + GFM）；null/undefined 渲染空根 */
  markdown?: string | null;
  /** 读法选项（nsh 的 MarkdownOptions 子集）：streaming 时补全半开语法；
   * breaks 时单换行即换行（思考泳道用；正文默认 CommonMark 的软换行） */
  options?: { streaming?: boolean; breaks?: boolean };
  /** 文本可选可复制 */
  selectable?: boolean;
  /** 按部件的 Tailwind 类（nsh 的 TextViewClasses 子集） */
  classes?: MarkdownClasses;
  /** 按部件的内联样式（压过 classes；nsh 的 TextViewStyles 子集） */
  styles?: MarkdownStyles;
  /** 流式光标：内联在最后一块的后面（nsh 的 streamingCaret） */
  streamingCaret?: ReactNode;
  /** 代码块要不要显示横向滚动条（属性面保留；本实现默认无滚动条） */
  codeBlockScrollbar?: boolean;
  /** 链接被按下：报 URL 与修饰键，不打开任何东西（覆盖宿主配置的缺省打开
   * 行为；缺省时单击进宿主配置的 openLink，见 host.ts） */
  onLinkPress?: (event: { url: string; modifiers: Modifiers }) => void;
  /** 放行远程图片（默认关：模型来源的内容不发网络请求） */
  allowRemoteImages?: boolean;
  /** 根容器的 Tailwind 类与内联样式（nsh 的 class/style） */
  class?: string;
  style?: CSSProperties;
  testID?: string;
}

/** 一块的 DOM：html 不变就不重渲染（React.memo 的浅比较），节点身份保持 */
const BlockView = memo(function BlockView(props: { html: string }) {
  return <div className="md-block" dangerouslySetInnerHTML={{ __html: props.html }} />;
});

export function Markdown(props: MarkdownProps) {
  const streaming = props.options?.streaming ?? false;
  const breaks = props.options?.breaks ?? false;
  // 高亮器就绪即重算一次：就绪前 fence 落普通 <pre>，就绪后 shiki 上色
  // （入口调 primeHighlighter，组件只订阅）
  const highlightReady = useSyncExternalStore(subscribeHighlighter, getHighlighterSnapshot);
  // mermaid 主题源（宿主配置；未配置恒 default 且不订阅）
  const theme = useSyncExternalStore(markdownThemeSource().subscribe, markdownThemeSource().get);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // 块缓存的键：块的源文本 + 装饰的值（部件类/样式/图片开关）。流式追加时
  // 前缀块的源文本不变，直接命中——只有末块重新解析、消毒、装饰。装饰按值
  // 比较：调用方每次渲染给新的内联 styles 对象，不该让缓存
  // 作废（否则所有块重渲染，DOM 身份保不住）。
  const cache = useRef(new Map<string, string>());
  const decorKey = `${JSON.stringify(props.classes ?? null)}\u0000${JSON.stringify(props.styles ?? null)}\u0000${String(props.allowRemoteImages ?? false)}`;

  const blocks = useMemo(() => parseBlocks(props.markdown ?? "", streaming, breaks), [props.markdown, streaming, breaks]);
  const rendered = useMemo(
    () =>
      blocks.map((block) => {
        const key = `${decorKey}\u0000${highlightReady ? "1" : "0"}\u0000${breaks ? "b" : "s"}\u0000${block.source}`;
        const cached = cache.current.get(key);
        if (cached !== undefined) return cached;
        if (cache.current.size > 1024) cache.current.clear();
        const html = renderBlockHtml(block, props.classes, props.styles, props.allowRemoteImages);
        cache.current.set(key, html);
        return html;
      }),
    // highlightReady 变化也要重算（fence 的高亮与它有关，走缓存反而错）
    [blocks, decorKey, highlightReady, breaks],
  );

  // 未画出的 mermaid 源码集合：装配 effect 的依赖。流式期间别的块在长，
  // 不该把已经在画的图取消掉重来（effect 没有依赖时每次渲染都会这样）
  const mermaidSources = useMemo(
    () =>
      blocks
        .filter((block) => block.html.includes("md-fence-mermaid"))
        .map((block) => block.source)
        .join("\u0000"),
    [blocks],
  );

  // 链接事件委托在根上，preventDefault 拦下页面自身导航：调用方给了
  // onLinkPress 就只上报；缺省走宿主配置的 openLink（configureMarkdownHost，
  // 全挂载面一次生效）。
  // 键盘可达：消毒后锚点保留 href，原生可聚焦，Enter 产生的 click 同样冒泡
  // 到这里——单击语义对鼠标与键盘一致。
  const onClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const anchor = (event.target as HTMLElement).closest("a");
      if (!anchor) return;
      event.preventDefault();
      const url = anchor.getAttribute("href") ?? "";
      if (props.onLinkPress) {
        // 上报保持 nsh 既有融合语义：control 位 = Ctrl 或 ⌘（主修饰键）
        props.onLinkPress({
          url,
          modifiers: {
            shift: event.shiftKey,
            control: event.ctrlKey || event.metaKey,
            alt: event.altKey,
            meta: event.metaKey,
          },
        });
      } else {
        // 默认打开走原始键位：平台判别在宿主 openLink 实现内做（mac 认 ⌘、
        // Linux/Win 认 Ctrl）。若在此把 ⌘ 融进 control，Linux/Win 的
        // Meta+单击会被误判成主修饰键而进系统浏览器
        void markdownOpenLink(url, { control: event.ctrlKey, meta: event.metaKey });
      }
    },
    [props.onLinkPress],
  );

  // mermaid 的延迟装配：代码块闭合后才进 DOM；动态加载库；画不出来的保留
  // 代码占位。主题跟随外壳的 dark（深色用 dark 主题初始化）；dark 变化时
  // 已画的图按新主题重画——槽位上记着画它时的主题（data-theme），对不上
  // 当前主题的已画槽位也进装配队列（评审②：原先只挑未画的槽位，切主题后
  // 旧图钉在旧配色上）
  useEffect(() => {
    if (!lazyLibsEnabled()) return;
    const root = rootRef.current;
    if (!root || !mermaidSources) return;
    const slots = Array.from(root.querySelectorAll<HTMLElement>(".md-fence-mermaid")).filter(
      (slot) =>
        (slot.dataset.rendered !== "1" && slot.querySelector("pre") !== null) ||
        (slot.dataset.rendered === "1" && slot.dataset.theme !== theme),
    );
    if (slots.length === 0) return;
    let cancelled = false;
    void (async () => {
      for (const [index, slot] of slots.entries()) {
        // 已画的槽位里 <pre> 已被 SVG 替掉，图源从占位时记的 data-md-code
        // 取（百分号编码，见 render.ts 的 fence 规则）
        const encoded = slot.dataset.mdCode;
        const code = encoded !== undefined ? decodeURIComponent(encoded) : (slot.querySelector("pre")?.textContent ?? "");
        if (!code) continue;
        const id = `md-mermaid-${index}-${Math.random().toString(36).slice(2)}`;
        // 一张图失败不挡后面的图：失败的留代码占位
        const svg = await enqueueMermaidRender(async () => {
          const mermaid = await loadMermaid();
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            // 解析失败时 mermaid 默认会把一张「Syntax error」错误图插进
            // document.body（聊天页底下多出它）；失败由我们自己处理——留代码占位
            suppressErrorRendering: true,
            theme,
          });
          return (await mermaid.render(id, code)).svg;
        }).catch(() => null);
        if (cancelled) return;
        if (svg === null) continue;
        // 产物直接内联，不再过消毒器（生态的通行做法：mermaid 在 strict 级别
        // 自己处理标签与链接）。曾经在外面再套一层 DOMPurify 的 SVG profile，
        // 而它把 <foreignObject> 整段剥掉——flowchart / class / state / ER /
        // mindmap 的节点标签全成了空盒子（真浏览器实测）。残余风险记在
        // docs/pi-harness-pitfalls.md：图源里的 %%{init}%% 指令能把 CSS 写进
        // 产物的 <style>，mermaid 把它限定在图自己的 id 之下，但其中的
        // url() 仍会让页面发请求
        slot.innerHTML = svg;
        slot.dataset.rendered = "1";
        slot.dataset.theme = theme;
      }
    })();
    return () => {
      cancelled = true;
    };
    // 装饰变了（部件样式换了）块会重渲染，已画的图回到占位，要重画；
    // 主题变了走上面的「主题对不上」分支重画
  }, [mermaidSources, decorKey, highlightReady, theme]);

  // 换行契约（组件级，一次声明全挂载面生效）：不可断行长 token（URL、长哈希、
  // 行内代码）必须在挂载面内折行——用户横幅/回复/思考泳道共用本根，缺这条时
  // 长 URL 会溢出气泡（各挂载面单独补 break-words 盖不住共用管线）。overflow-wrap
  // 可继承，根上声明即覆盖全部后代块；anywhere 还参与 min-content 计算，横排
  // flex 语境（chip、表格单元格）也不被长 token 撑开。代码块保持 white-space:
  // pre + 横向滚动，不受影响。调用方装饰可压过（与 userSelect 同序）。
  const rootStyle: CSSProperties = {
    overflowWrap: "anywhere",
    ...props.styles?.root,
    ...props.style,
    userSelect: props.selectable ? "text" : undefined,
  };
  return (
    <div
      ref={rootRef}
      data-testid={props.testID}
      className={["md-root", props.classes?.root, props.class].filter(Boolean).join(" ")}
      style={rootStyle}
      onClick={onClick}
    >
      {rendered.map((html, index) => (
        <BlockView key={index} html={html} />
      ))}
      {props.streamingCaret ? <span className="md-caret-slot">{props.streamingCaret}</span> : null}
    </div>
  );
}

// --- 包根导出面（消费契约；三档分层见包 exports 表） ---
// 根（消费）：组件、部件类型、宿主配置、primeHighlighter、registerFence
//           （设计上的扩展缝，async 渲染器如 A2UI 走它）。
// ./pipeline（高级用法）：parseBlocks/renderBlockHtml/closeStreaming/fenceLanguage/
//           sanitizeHtml/svgImageMarkup——消毒/切块/流式补全的实现细节，包内
//           由 render.ts 与测试使用，不进消费面。
// ./testing：bindPurifierToWindow / setLazyLibsEnabled（仅测试）。

export { configureMarkdownHost } from "./host";
export type { MarkdownHostConfig, MarkdownTheme, MarkdownThemeSource } from "./host";
export { primeHighlighter, registerFence } from "./render";

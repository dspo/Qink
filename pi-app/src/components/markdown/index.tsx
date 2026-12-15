/**
 * Markdown 组件：Streamdown 的加固包装，会话页的全部 Markdown 挂载面
 * （助手回复、用户横幅、思考泳道）共用。
 *
 * - 安全基线：不装 rehype-raw（原始 HTML 落为文本）；rehype-sanitize 之外
 *   再过一道收紧的 rehype-harden；链接只上报给宿主、页面自身从不导航。
 * - 块级 memo：流式时按块渲染，追加文本只重渲染末块，前面块的 DOM 身份
 *   不变。
 * - 流式：半开语法由 remend 补全后按闭合显示；末尾围栏未闭合时块内的
 *   染色与画图先欠着，闭合那一刻再做。
 * - 链接：页面自己不导航，缺省走宿主配置的 openLink（configureMarkdownHost）；
 *   调用方给 onLinkPress 则只上报。
 */
import {
  memo,
  useCallback,
  useContext,
  useMemo,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import {
  Block,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  parseMarkdownIntoBlocks,
  Streamdown,
  type BlockProps,
  type StreamdownProps,
} from "streamdown";
import { createMathPlugin } from "@streamdown/math";
import { cjk } from "@streamdown/cjk";
import { harden } from "rehype-harden";
import remarkBreaks from "remark-breaks";
import { rehypeAlerts } from "./alerts";
import { FenceOpenContext, OpenBlockContext, RemoteImagesContext } from "./context";
import { codePlugin, primeHighlighter } from "./code-plugin";
import { registerBuiltInFence } from "./fences";
import { markdownOpenLink } from "./host";
import { MermaidFence } from "./mermaid";
import { MARKDOWN_COMPONENTS, SvgFence, type Modifiers } from "./parts";
import "katex/dist/katex.min.css";
import "./markdown.css";

type PluggableList = NonNullable<StreamdownProps["rehypePlugins"]>;
type Pluggable = PluggableList[number];

/** 消毒器的 schema 里本包装读得到的形状 */
interface SanitizeSchema {
  protocols?: Record<string, readonly (string | undefined)[] | undefined>;
}

/**
 * 消毒：沿用 Streamdown 的 schema（它比 GitHub 默认多放 tel: 与流式占位的
 * streamdown:），只追加一条——图片的 data: 协议。位图 data URI 是模型
 * 内联图片的来路；放不放行具体类型由部件层的白名单定。
 */
function sanitizeStep(): Pluggable {
  const entry = defaultRehypePlugins.sanitize as unknown as Pluggable | [Pluggable, SanitizeSchema | undefined];
  if (!Array.isArray(entry)) return entry as Pluggable;
  const [plugin, schema] = entry;
  const src = schema?.protocols?.src;
  if (!schema || !src) return entry as unknown as Pluggable;
  return [
    plugin,
    { ...schema, protocols: { ...schema.protocols, src: [...src, "data"] } },
  ] as unknown as Pluggable;
}

const SANITIZE = sanitizeStep();

/**
 * 来源加固（rehype-harden）：链接一律放行到宿主——去向与危险 scheme 的终审
 * 在宿主的 openLink（javascript: 等已在上一步被消毒器剥掉）；图片默认只留
 * 内联的位图，远程来源要显式打开 allowRemoteImages（模型来源的内容不发
 * 网络请求）。被拦下的图片落成替代文字，不留破图标记。
 */
function rehypeChain(allowRemoteImages: boolean): PluggableList {
  return [
    SANITIZE,
    defaultRehypePlugins.undoubleClobberPrefix,
    [
      harden,
      {
        allowedLinkPrefixes: ["*"],
        allowedImagePrefixes: allowRemoteImages ? ["*"] : [],
        allowDataImages: true,
        imageBlockPolicy: "text-only",
        linkBlockPolicy: "text-only",
      },
    ],
    rehypeAlerts,
  ] as PluggableList;
}

const REHYPE_LOCAL = rehypeChain(false);
const REHYPE_REMOTE = rehypeChain(true);

/** remark 链：Streamdown 的缺省两项（GFM、围栏 meta），breaks 按需追加 */
const REMARK_PLAIN = [defaultRemarkPlugins.gfm, defaultRemarkPlugins.codeMeta] as PluggableList;
const REMARK_BREAKS = [...REMARK_PLAIN, remarkBreaks] as PluggableList;

/** 插件表：Shiki 染色（精选语言，见 code-plugin.ts）、KaTeX（行内 $ 也认）、
 * 中文强调与标点 */
const PLUGINS: NonNullable<StreamdownProps["plugins"]> = {
  code: codePlugin,
  math: createMathPlugin({ singleDollarTextMath: true }),
  cjk,
};

/** 关掉 Streamdown 自带的链接确认弹层：去向由宿主定 */
const LINK_SAFETY_OFF = { enabled: false } as const;
/** 双主题：浅色与深色各一套 token 色，切换靠 [data-theme=dark]（染色插件自管，
 * 这里给 Streamdown 上下文一份同名配置，保持一处定义） */
const SHIKI_THEMES: [string, string] = ["github-light", "github-dark"];

registerBuiltInFence("svg", SvgFence);
registerBuiltInFence("mermaid", MermaidFence);

export { configureMarkdownHost, type MarkdownHostConfig, type MarkdownTheme } from "./host";
export { registerFence, type FenceComponent, type FenceProps } from "./fences";
export { primeHighlighter } from "./code-plugin";
export { setLazyLibsEnabled } from "./lazy-libs";
export { imageSourceAllowed } from "./parts";
export type { Modifiers };

export interface MarkdownProps {
  /** 文档本身（CommonMark + GFM）；null/undefined/空串渲染空根 */
  markdown?: string | null;
  /** 读法选项：streaming 时补全半开语法；breaks 时单换行即换行（用户的话
   * 与思考泳道用；正文默认 CommonMark 的软换行） */
  options?: { streaming?: boolean; breaks?: boolean };
  /** 文本可选可复制 */
  selectable?: boolean;
  /** 流式光标：内联在最后一块的后面 */
  streamingCaret?: ReactNode;
  /** 链接被按下：报 URL 与修饰键，不打开任何东西（覆盖宿主配置的缺省打开） */
  onLinkPress?: (event: { url: string; modifiers: Modifiers }) => void;
  /** 放行远程图片（默认关：模型来源的内容不发网络请求） */
  allowRemoteImages?: boolean;
  /** 贴边挂载（自带内边距的面，如 user 气泡）：末段的底边距归零，内外留白不叠 */
  flush?: boolean;
  /** 根容器的类与内联样式 */
  className?: string;
  style?: CSSProperties;
  testID?: string;
}

/**
 * 末尾的围栏还没闭合吗：带「在栅栏里」状态扫一遍，栅栏内部的记号不算
 * （```bash 里夹的 ~~~ 是内容）。
 */
function hasOpenFence(src: string): boolean {
  let open: string | null = null;
  for (const line of src.split("\n")) {
    const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
    if (marker === null) continue;
    if (open === null) open = marker;
    else if (marker[0] === open[0]) open = null;
  }
  return open !== null;
}

/** 块包装器：根部算出「未闭合的围栏在第几块」，块内的围栏据此知道自己在流入 */
const MarkdownBlock = memo(function MarkdownBlock({ index, ...rest }: BlockProps) {
  const open = useContext(OpenBlockContext) === index;
  return (
    <FenceOpenContext.Provider value={open}>
      <Block index={index} {...rest} />
    </FenceOpenContext.Provider>
  );
});

/** 页面内的锚点跳转（脚注的来回）：不改正文外的任何状态 */
function jumpToAnchor(href: string): void {
  let id = "";
  try {
    id = decodeURIComponent(href.slice(1));
  } catch {
    return;
  }
  const target = id ? document.getElementById(id) : null;
  target?.scrollIntoView?.({ block: "start" });
}

export function Markdown(props: MarkdownProps) {
  const { streaming = false, breaks = false } = props.options ?? {};
  const text = props.markdown ?? "";

  // 末尾围栏未闭合时它所在的块的下标：只有流式中才需要算
  const openIndex = useMemo(() => {
    if (!streaming || !hasOpenFence(text)) return -1;
    return parseMarkdownIntoBlocks(text).length - 1;
  }, [text, streaming]);

  // 链接事件委托在根上：单击、键盘 Enter 的 click、中键的 auxclick 同一条路
  const activate = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const anchor = event.target instanceof Element ? event.target.closest("a") : null;
      if (!anchor) return;
      // 链接一律不交给页面自身：页内锚点自己滚（页面没有路由可冲，但转录里
      // 的 # 引用也不该改地址），其余去向由宿主定（外链白名单在宿主终审）
      event.preventDefault();
      const url = anchor.getAttribute("href") ?? "";
      if (url.startsWith("#")) {
        jumpToAnchor(url);
        return;
      }
      if (props.onLinkPress) {
        props.onLinkPress({
          url,
          modifiers: {
            shift: event.shiftKey,
            control: event.ctrlKey || event.metaKey,
            alt: event.altKey,
            meta: event.metaKey,
          },
        });
        return;
      }
      // 默认打开走原始键位：平台判别在宿主 openLink 实现内做（mac 认 ⌘、
      // Linux/Win 认 Ctrl）。若在此把 ⌘ 融进 control，Linux/Win 的
      // Meta+单击会被误判成主修饰键而进系统浏览器
      void markdownOpenLink(url, { control: event.ctrlKey, meta: event.metaKey });
    },
    [props.onLinkPress],
  );

  // 换行契约（组件级）：不可断行长 token（URL、长哈希、行内代码）必须在
  // 挂载面内折行。overflow-wrap 可继承，根上声明即覆盖全部后代块；
  // anywhere 还参与 min-content 计算，横排 flex 语境（chip、表格单元格）也不被
  // 长 token 撑开。代码块保持 white-space: pre + 横向滚动，不受影响。
  const rootStyle: CSSProperties = {
    overflowWrap: "anywhere",
    ...props.style,
    userSelect: props.selectable ? "text" : undefined,
  };

  return (
    <div
      data-testid={props.testID}
      data-md-flush={props.flush ? "" : undefined}
      className={props.className ? `md-root ${props.className}` : "md-root"}
      style={rootStyle}
      onClick={activate}
      onAuxClick={activate}
    >
      <RemoteImagesContext.Provider value={props.allowRemoteImages ?? false}>
        <OpenBlockContext.Provider value={openIndex}>
          <Streamdown
            // 块模式恒开：追加文本只动末块；消息收尾时整篇不重挂
            mode="streaming"
            parseIncompleteMarkdown={streaming}
            remarkPlugins={breaks ? REMARK_BREAKS : REMARK_PLAIN}
            rehypePlugins={props.allowRemoteImages ? REHYPE_REMOTE : REHYPE_LOCAL}
            plugins={PLUGINS}
            components={MARKDOWN_COMPONENTS}
            linkSafety={LINK_SAFETY_OFF}
            controls={false}
            shikiTheme={SHIKI_THEMES}
            codeBlockMaxHeight={0}
            tableMaxHeight={0}
            lineNumbers={false}
            BlockComponent={MarkdownBlock}
            className="md-stream"
            data-md-root=""
          >
            {text}
          </Streamdown>
        </OpenBlockContext.Provider>
      </RemoteImagesContext.Provider>
      {props.streamingCaret ? <span className="md-caret-slot">{props.streamingCaret}</span> : null}
    </div>
  );
}

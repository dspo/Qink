/**
 * Markdown 的部件替换。Streamdown 的默认部件管排版，这里只接管带行为的三处：
 * 链接（不自带 target，单击委托宿主）、图片（来源白名单）、代码围栏（注册表
 * 分派 + 染色代码块）。
 */
import {
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { CodeBlock, type Components } from "streamdown";
import { Button } from "@/components/ui/button";
import { copyText } from "@/ui/clipboard";
import { K, t } from "@/ui/i18n";
import { FenceOpenContext, RemoteImagesContext } from "./context";
import { useFenceRenderer, type FenceProps } from "./fences";
import { toSvgImage } from "./svg";

/** 链接按下时按住的修饰键 */
export interface Modifiers {
  shift: boolean;
  control: boolean;
  alt: boolean;
  meta: boolean;
}

/** hast 节点上本部件读得到的属性 */
interface HastNode {
  properties?: Record<string, unknown>;
}

// --- 链接 -------------------------------------------------------------------------

const MarkdownAnchor = memo(function MarkdownAnchor({
  node: _node,
  children,
  // rehype-harden 给放行的链接写上 target=_blank 与 rel：本页从不自己开窗口，
  // 去向一律由根上的点击委托交给宿主——两个属性不落到 DOM
  target: _target,
  rel: _rel,
  ...rest
}: ComponentProps<"a"> & { node?: unknown }) {
  return (
    <a {...rest} data-streamdown="link">
      {children}
    </a>
  );
});

// --- 图片 -------------------------------------------------------------------------

/** 允许内联的位图 data URI（远程来源另见 allowRemoteImages） */
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp|bmp|avif);/i;
const REMOTE_IMAGE = /^https?:\/\//i;

/** 图片来源是否放行：模型来源的内容默认不发网络请求 */
export function imageSourceAllowed(src: string | undefined, allowRemote: boolean): boolean {
  if (!src) return false;
  return DATA_IMAGE.test(src) || (allowRemote && REMOTE_IMAGE.test(src));
}

type ImageProps = ComponentProps<"img"> & { node?: unknown };

const MarkdownImage = memo(function MarkdownImage({ node: _node, src, alt, ...rest }: ImageProps) {
  const allowRemote = useContext(RemoteImagesContext);
  if (!imageSourceAllowed(src, allowRemote)) {
    // 被拦下的图片不留破图标记：有替代文字就落成文字
    return alt ? <span data-streamdown="image-blocked">{alt}</span> : null;
  }
  return <img {...rest} src={src} alt={alt ?? ""} data-streamdown="image" />;
});

// --- 代码围栏 ---------------------------------------------------------------------

const LANGUAGE_CLASS = /(?:^|\s)language-([^\s]+)/;

/** 复制后「已复制」停留的时长 */
const COPIED_FLASH_MS = 1500;

/** 代码块的复制钮：悬停或键盘聚焦才出现（见 markdown.css 的 .md-fence-copy） */
const FenceCopyButton = memo(function FenceCopyButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const label = t(K.markdown.copyCode);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className="md-fence-copy"
      aria-label={label}
      title={label}
      onClick={async () => {
        if (!(await copyText(code))) return;
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), COPIED_FLASH_MS);
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
});

/**
 * 普通代码块（也是各内置渲染器的回退面）。围栏闭合后交给 Streamdown 的
 * CodeBlock 染色；流入中只落素代码——半开的代码每来一段就染一遍是白花
 * 的开销，闭合那一刻再染。复制钮由本组件叠在块的右上角，不走 CodeBlock
 * 的 children 槽（那个槽自带一层带边框底的壳）。
 */
export const CodeFence = memo(function CodeFence({ code, language }: { code: string; language: string }) {
  const incomplete = useContext(FenceOpenContext);
  return (
    <div className="md-fence">
      {incomplete ? (
        <div data-streamdown="code-block" data-language={language} data-incomplete="">
          <div className="md-fence-header" data-streamdown="code-block-header">
            <span className="md-fence-lang">{language}</span>
          </div>
          <div className="md-fence-body" data-streamdown="code-block-body" data-language={language}>
            <pre>
              <code>{code}</code>
            </pre>
          </div>
        </div>
      ) : (
        <CodeBlock code={code} language={language} lineNumbers={false} />
      )}
      <FenceCopyButton code={code} />
    </div>
  );
});

/** svg 围栏：整份文档进 `<img>`（平台级沙箱）；解析不出 `<svg>` 退回代码块 */
export const SvgFence = memo(function SvgFence({ code }: FenceProps) {
  const image = useMemo(() => toSvgImage(code), [code]);
  if (!image) return <CodeFence code={code} language="svg" />;
  return (
    <img className="md-svg-image" alt="" src={image.src} style={image.width ? { width: image.width } : undefined} />
  );
});

/** 流入中的围栏：头部给语言名，正文是源码；类名与染色后的 CodeBlock 同一套 */
const MarkdownCode = memo(function MarkdownCode({
  node,
  className,
  children,
  ...rest
}: ComponentProps<"code"> & { node?: unknown }) {
  // 行内代码：`pre` 部件给块级代码打 data-block，没有它就是行内
  if (!("data-block" in rest)) {
    return (
      <code {...rest} className={className} data-streamdown="inline-code">
        {children}
      </code>
    );
  }
  const language = LANGUAGE_CLASS.exec(className ?? "")?.[1]?.toLowerCase() ?? "";
  return (
    <BlockCode language={language} meta={fenceMeta(node)}>
      {children}
    </BlockCode>
  );
});

/** 围栏语言标记之后的部分（Streamdown 的 codeMeta 插件挂在节点的 metastring 上） */
function fenceMeta(node: unknown): string | undefined {
  const metastring = (node as HastNode | undefined)?.properties?.metastring;
  return typeof metastring === "string" ? metastring : undefined;
}

/**
 * 应用渲染器的「不接」兜底：React 组件落 null 时父层无从得知——壳里什么都不
 * 落，这段代码就从界面上消失了（旧引擎的注册渲染器返回 null 会退回普通代码
 * 块）。壳是 display:contents 的 span：布局与无壳一致，只为给 layout effect
 * 一个可观察的落点。
 *
 * 落空之后兜底与探针并存：兜底常驻，探针转 display:none 继续接收每一轮渲染。
 * 否则流式中持续不接的渲染器会让兜底的代码块每来一段都先卸载再重挂（重染
 * 整块、丢内部状态）。渲染器哪一轮落了内容，探针转回可见、兜底卸载。
 */
const FenceSlot = memo(function FenceSlot({ fallback, children }: { fallback: ReactNode; children: ReactNode }) {
  const slot = useRef<HTMLSpanElement | null>(null);
  const [declined, setDeclined] = useState(false);
  useLayoutEffect(() => {
    const host = slot.current;
    if (!host) return;
    const empty = host.childElementCount === 0 && host.textContent === "";
    if (empty !== declined) setDeclined(empty);
  });
  return (
    <>
      <span ref={slot} style={{ display: declined ? "none" : "contents" }}>
        {children}
      </span>
      {declined ? fallback : null}
    </>
  );
});

const BlockCode = memo(function BlockCode({
  language,
  meta,
  children,
}: {
  language: string;
  meta: string | undefined;
  children: ReactNode;
}) {
  const incomplete = useContext(FenceOpenContext);
  const { component, fromApp } = useFenceRenderer(language);
  const code = typeof children === "string" ? children : "";
  if (component) {
    const Renderer = component;
    const output = <Renderer code={code} language={language} meta={meta} incomplete={incomplete} />;
    // 应用渲染器套「不接」兜底；内置的 svg/mermaid 各自带退路，不套（见
    // useFenceRenderer 的注释）
    if (fromApp) {
      return <FenceSlot fallback={<CodeFence code={code} language={language} />}>{output}</FenceSlot>;
    }
    return output;
  }
  return <CodeFence code={code} language={language} />;
});

/** 交给 Streamdown 的部件表（引用恒稳：块级 memo 靠它）。pre 用 Streamdown 的
 * 缺省实现——它是个 div 外壳，给里面的 code 部件打块级标记 */
export const MARKDOWN_COMPONENTS: Components = {
  a: MarkdownAnchor,
  img: MarkdownImage,
  code: MarkdownCode,
};

/**
 * Markdown 管线：markdown-it（html:false）→ 消毒 → 按部件装饰 → 块级 HTML。
 * 模型输出是不可信输入：原始 HTML 关闭，最终 HTML 过 DOMPurify；`<script>`、
 * 事件属性、javascript: 链接一律不生效；远程 `<img>` 默认不发网络请求
 * （src 只放行 data:image/(png|jpeg|gif|webp)，其余去掉 src 保留 alt）。
 *
 * 扩展缝：`registerFence(lang, renderer)` 按围栏语言注册渲染器——mermaid 与
 * svg 是两个内置实现，数学走 KaTeX 插件；新增一种围栏语言只需注册。渲染器
 * 的产物是受信内容：从不进入待消毒的字符串（块的 HTML 里只留一个空壳），
 * 消毒与图片过滤都做完之后才放回壳里（见 registerFence 与 decorateHtml）。
 * 代码高亮（shiki）不阻塞首屏：高亮器就绪前代码块先落普通 <pre>，就绪后
 * 由 Markdown 组件重渲染。
 *
 * 模型写的 SVG 文档（svg 围栏）按图片嵌入（svgImageMarkup），不内联进文档：
 * `<img>` 里的 SVG 文档是平台级沙箱——不执行脚本、不加载任何外部资源、不
 * 响应交互、样式不外泄、画不出自己的盒子。内联 SVG 的攻击面要靠逐条过滤去
 * 堵（`<style>` 与 style 属性里的 url()、href、position:fixed 的覆盖层、
 * foreignObject 里的 HTML……），既打不干净也难验证；图片嵌入一条规则了结。
 * mermaid 的产物是另一回事：库在 strict 级别自己处理标签与链接，按生态的
 * 通行做法直接内联（见 index.tsx 的装配）。
 */
/// <reference path="./third-party.d.ts" />
import MarkdownIt, { type MarkdownIt as MarkdownItInstance } from "markdown-it";
import DOMPurifyDefault from "dompurify";
import type { CSSProperties } from "react";
import { signal } from "@preact/signals-core";
import katexPluginModule from "@vscode/markdown-it-katex";
import taskListsPluginModule from "markdown-it-task-lists";
import footnotePluginModule from "markdown-it-footnote";

/** markdown-it 插件（取 use() 的首参类型；15 的类型包没有单独导出这个名字） */
type MarkdownItPlugin = Parameters<MarkdownItInstance["use"]>[0];

/**
 * 插件的默认导入在两种运行时下不一致：bun 的测试环境按 Babel 风格给
 * `exports.default`，打包器按 Node 语义给整个 exports 对象（`@vscode/markdown-it-katex`
 * 是 TS 编译出的 CommonJS，正是这种：它在 bun 里是函数，在 Qt WebEngine 的产物里
 * 是 `{ default: fn }`，markdown-it 的 `use()` 调 `plugin.apply` 当场抛错）。显式归一，
 * 两边一致；真拿不到函数就当场报清楚。
 */
function pluginOf(module: unknown): MarkdownItPlugin {
  const candidate = module as { default?: unknown } | ((...args: never[]) => unknown);
  const resolved = typeof candidate === "function" ? candidate : candidate?.default;
  if (typeof resolved !== "function") throw new TypeError("markdown-it 插件的默认导入不是函数");
  return resolved as MarkdownItPlugin;
}
const katexPlugin = pluginOf(katexPluginModule);
const taskListsPlugin = pluginOf(taskListsPluginModule);
const footnotePlugin = pluginOf(footnotePluginModule);

/**
 * DOMPurify 绑定全局 window 的时机问题：模块加载早于测试 preload 注册
 * window（import 提升），拿到的可能是未绑定的工厂——首次使用时惰性绑定。
 * 测试环境（happy-dom 的 DOM 实现与 DOMPurify 不全兼容，白名单匹配会坏）
 * 经 bindPurifierToWindow 换成 jsdom 的 window。
 */
type Purifier = { sanitize(source: string, config?: Record<string, unknown>): string };
let purifier: Purifier | null = null;
function purify(): Purifier {
  if (purifier) return purifier;
  const candidate = DOMPurifyDefault as unknown as Purifier & ((root?: unknown) => Purifier);
  purifier = typeof candidate === "function" ? candidate(window) : candidate;
  return purifier;
}

/** 给 DOMPurify 换一个根 window（生产不用；测试换 jsdom） */
export function bindPurifierToWindow(root: unknown): void {
  const factory = DOMPurifyDefault as unknown as (r?: unknown) => Purifier;
  purifier = factory(root);
}

// --- 部件（对齐 nsh TextViewClasses/TextViewStyles 的键） -----------------------

/** 按部件设样式；键对齐 nsh 的 TextViewClasses / TextViewStyles */
export interface MarkdownClasses {
  root?: string;
  paragraph?: string;
  heading?: string;
  heading1?: string;
  heading2?: string;
  heading3?: string;
  heading4?: string;
  heading5?: string;
  heading6?: string;
  blockquote?: string;
  /** GFM alerts（`> [!NOTE]`），压过 blockquote */
  alert?: string;
  list?: string;
  orderedList?: string;
  unorderedList?: string;
  listItem?: string;
  code?: string;
  codeBlock?: string;
  codeBlockCode?: string;
  link?: string;
  strong?: string;
  emphasis?: string;
  table?: string;
  image?: string;
  keyboard?: string;
}

/** 按部件的内联样式（CSS 属性式），压过 classes */
export type MarkdownStyles = { [P in keyof MarkdownClasses]?: CSSProperties };

// --- markdown-it 实例 ----------------------------------------------------------

/** 两个实例只差 breaks：正文软换行按空格（CommonMark），思考泳道要保留
 * 每一行（breaks:true，单换行即 <br>）。插件与围栏规则两边一致 */
function makeMd(breaks: boolean): MarkdownItInstance {
  const instance = new MarkdownIt({ html: false, linkify: true, breaks });
  // GFM 的其余件：任务列表与脚注（核心不带）；alerts 走 decorateHtml 的仓库内小规则
  instance.use(taskListsPlugin, { label: true });
  instance.use(footnotePlugin);
  // 公式：$…$ 行内、$$…$$ 块级；纯 MathML 输出，不需要随包带 KaTeX 字体
  instance.use(katexPlugin, { output: "mathml", throwOnError: false });
  return instance;
}
const md = makeMd(false);
const mdBreaks = makeMd(true);

const escapeHtml = md.utils.escapeHtml;

// --- 围栏渲染器注册表 -----------------------------------------------------------

/**
 * 一个围栏语言的渲染器：同步返回一段 HTML——**受信内容**，原样进文档；
 * 返回 null 表示「这段不归我画」，退回普通代码块。
 * 合同：产物不经过消毒，渲染器自己为它的安全性负责（svg 内置实现的做法是
 * 产物只是一个 `<img>`，把不可信内容关进图片沙箱，见 svgImageMarkup）。
 */
export type FenceRenderer = (code: string, lang: string) => string | null;

const fenceRenderers = new Map<string, FenceRenderer>();

/**
 * 按围栏语言注册渲染器；返回注销函数。注册即生效，无需改管线。
 * 产物是受信内容，所以它从不进待消毒的字符串：fence 规则把产物记进块的
 * 槽位表，HTML 里只留一个空壳（data-md-slot），最终消毒与图片过滤做完之后
 * 才由 decorateHtml 放回壳里——嵌套在列表、引用里的围栏同样成立。
 */
export function registerFence(lang: string, renderer: FenceRenderer): () => void {
  const key = lang.toLowerCase();
  fenceRenderers.set(key, renderer);
  return () => {
    if (fenceRenderers.get(key) === renderer) fenceRenderers.delete(key);
  };
}

/**
 * mermaid 的接缝：同步渲染拿不到异步 SVG，fence 先落一个带原图的占位容器，
 * Markdown 组件挂载后延迟加载 mermaid 装配（装配见 index.tsx 的 effect）。
 * A2UI 这类异步渲染器走同一模式：注册一个输出占位容器的 renderer，
 * 容器由组件侧（或自己的 effect）装配。
 */
const MERMAID_LANGS = new Set(["mermaid"]);

// --- SVG 按图片嵌入 ---------------------------------------------------------------

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/** 根元素的显示宽度：width 属性的像素值，否则 viewBox 的宽；都没有则交给浏览器默认 */
function svgDisplayWidth(root: Element): number | undefined {
  const declared = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(root.getAttribute("width") ?? "");
  // viewBox 是 min-x min-y width height
  const box = (root.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  const width = declared ? Number(declared[1]) : box.length === 4 && box.every(Number.isFinite) ? box[2] : undefined;
  return width !== undefined && width > 0 ? width : undefined;
}

/**
 * 把 SVG 源码规整成一份独立的 SVG 文档。`<img>` 里的 SVG 按严格的 XML 文档
 * 解析，而模型写的 SVG 常常是「内联才成立」的形态：漏 xmlns、属性不带引号、
 * 文本里裸 `&`、HTML 风格的未闭合标签——直接塞进 `<img>` 是一张空图。
 * 先按 XML 解析（良构的文档原样用，CDATA、XML 实体都在）；不成再按 HTML
 * 解析（宽容），取第一个 `<svg>` 用 XMLSerializer 重新序列化（补上 xmlns、
 * 转义该转义的）。两种解析都找不到 `<svg>` 返回 null。
 */
export function toSvgDocument(source: string): { document: string; width?: number } | null {
  const xml = new DOMParser().parseFromString(source, "image/svg+xml");
  const root = xml.documentElement;
  if (root && root.localName === "svg" && root.namespaceURI === SVG_NAMESPACE && !xml.querySelector("parsererror")) {
    return { document: source, width: svgDisplayWidth(root) };
  }
  const svg = new DOMParser().parseFromString(source, "text/html").querySelector("svg");
  if (!svg) return null;
  return { document: new XMLSerializer().serializeToString(svg), width: svgDisplayWidth(svg) };
}

/**
 * 模型写的 SVG → `<img>` 的标记（svg 围栏的内置实现；mermaid 的产物不走
 * 这里）：SVG 文档整段编进 data URL。图片里的 SVG 文档是平台级沙箱（不执行
 * 脚本、不加载任何外部资源、不响应交互、样式不外泄、画不出自己的盒子），所以
 * 这里不需要、也不做任何消毒——`<script>`、`<image href="https://…">`、
 * `<style>` 里的 url()、foreignObject 里的 HTML 原样留在图片里，出了图片什么
 * 都做不了（无头 Chrome 的网络事件实证：这些向量在 `<img>` 下零请求、零脚本
 * 执行）。
 * 尺寸：有 width 或 viewBox 就定显示宽度（CSS 的 max-width:100% 负责在窄处
 * 收缩、height:auto 保比例）；没有就交给浏览器的图片默认尺寸。
 */
export function svgImageMarkup(source: string): string | null {
  const svg = toSvgDocument(source);
  if (!svg) return null;
  const url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg.document);
  return `<img class="md-svg-image" alt="" src="${escapeHtml(url)}"${svg.width ? ` style="width:${svg.width}px"` : ""}>`;
}

// svg：按图片嵌入（svg fence 的内置实现）；解析不出 <svg> 的退回普通代码块
registerFence("svg", (code) => svgImageMarkup(code));
// mermaid 库的延迟装载：首次装配才 import（产物独立成 chunk）
interface MermaidApi {
  initialize(options: Record<string, unknown>): void;
  render(id: string, code: string): Promise<{ svg: string }>;
}
export function loadMermaid(): Promise<MermaidApi> {
  return (import("mermaid") as unknown as Promise<{ default: MermaidApi }>).then((mod) => mod.default);
}

// --- shiki 高亮（不阻塞首屏） ---------------------------------------------------

/**
 * 延迟装载的重依赖（shiki、mermaid）开关：组件测试在 preload 里关掉——
 * 测试断言的是结构（占位、普通代码块），不需要真的拉起这两个大库。
 */
const lazyLibs = { enabled: true };
export function setLazyLibsEnabled(enabled: boolean): void {
  lazyLibs.enabled = enabled;
}

/**
 * 高亮器就绪标志：就绪前 fence 落普通 <pre>，就绪后组件订阅重渲染。
 * 代码块闭合（fence token 成立）才会走到高亮——正在流入的块不受影响。
 */
export const highlighterReady = signal(false);

interface ShikiTheme {
  name: string;
  dark: boolean;
  type: string;
  colors: Record<string, string>;
}

interface ShikiCore {
  createHighlighter: (options: {
    themes: ShikiTheme[];
    langs: Array<{ name: string }>;
  }) => Promise<ShikiHighlighter>;
}

interface ShikiHighlighter {
  codeToHtml(code: string, options: Record<string, unknown>): string;
}

let highlighter: ShikiHighlighter | null = null;
let priming: Promise<void> | null = null;

/** 常用的编辑器语言集（shiki/core 细粒度导入，产物只含这些 grammar） */
const HIGHLIGHT_LANG_IMPORTS = [
  () => import("shiki/langs/bash.mjs"),
  () => import("shiki/langs/css.mjs"),
  () => import("shiki/langs/diff.mjs"),
  () => import("shiki/langs/go.mjs"),
  () => import("shiki/langs/html.mjs"),
  () => import("shiki/langs/javascript.mjs"),
  () => import("shiki/langs/json.mjs"),
  () => import("shiki/langs/jsx.mjs"),
  () => import("shiki/langs/markdown.mjs"),
  () => import("shiki/langs/python.mjs"),
  () => import("shiki/langs/rust.mjs"),
  () => import("shiki/langs/sql.mjs"),
  () => import("shiki/langs/toml.mjs"),
  () => import("shiki/langs/tsx.mjs"),
  () => import("shiki/langs/typescript.mjs"),
  () => import("shiki/langs/xml.mjs"),
  () => import("shiki/langs/yaml.mjs"),
];

/** 上面语言导入对应的别名（fence 的 lang 命中判断） */
const HIGHLIGHT_LANG_NAMES = [
  "bash",
  "css",
  "diff",
  "go",
  "html",
  "javascript",
  "json",
  "jsx",
  "markdown",
  "python",
  "rust",
  "sql",
  "toml",
  "tsx",
  "typescript",
  "xml",
  "yaml",
];

/**
 * 围栏语言名的别名表：模型输出里 `js`/`ts`/`sh`/`py`/`yml` 这类常见写法要能
 * 命中已装 grammar 的正式名。别名表覆盖常见扩展名→语言名，
 * 并兼顾 TextView 对语言名的处理；不在表里的名字原样参与命中，命中不了落普通
 * 代码块，不影响正文。
 */
const HIGHLIGHT_LANG_ALIASES: Record<string, string> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  node: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  shell: "bash",
  sh: "bash",
  zsh: "bash",
  console: "bash",
  shellsession: "bash",
  py: "python",
  python3: "python",
  py3: "python",
  yml: "yaml",
  md: "markdown",
  htm: "html",
  golang: "go",
  rs: "rust",
  patch: "diff",
  jsonc: "json",
  json5: "json",
};

/** 围栏语言名的归一（别名 → 正式名）；注册表与高亮共用这一次归一 */
export function fenceLanguage(info: string): string {
  const raw = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return HIGHLIGHT_LANG_ALIASES[raw] ?? raw;
}

/** 启动高亮器（幂等；应用入口调用一次。测试环境经 setLazyLibsEnabled(false) 关闭） */
export function primeHighlighter(): void {
  if (!lazyLibs.enabled || priming) return;
  priming = (async () => {
    try {
      const [core, light, dark, langs] = await Promise.all([
        import("shiki/core"),
        import("shiki/themes/github-light.mjs"),
        import("shiki/themes/github-dark.mjs"),
        Promise.all(HIGHLIGHT_LANG_IMPORTS.map((load) => load())),
      ]);
      const highlighterInstance = await (core as unknown as ShikiCore).createHighlighter({
        themes: [light.default as unknown as ShikiTheme, dark.default as unknown as ShikiTheme],
        langs: langs.map((lang) => lang.default as unknown as { name: string }),
      });
      highlighter = {
        codeToHtml: (code, options) => highlighterInstance.codeToHtml(code, options as never),
      };
      highlighterReady.value = true;
    } catch {
      // 高亮器装不上（离线等）：代码块保持普通 <pre>，不影响正文
    }
  })();
}

const HIGHLIGHT_THEMES = {
  light: "github-light",
  dark: "github-dark",
  defaultColor: "light",
};

// --- fence 的自定义 rule（注册表 + 高亮） ---------------------------------------

type FenceToken = { info: string; content: string };
/** renderer.render 的 env：围栏渲染器的受信产物记进 slots（见 registerFence） */
type RenderEnv = { slots?: string[] };

const fenceRule = (tokens: FenceToken[], index: number, _options: unknown, env: RenderEnv) => {
  const token = tokens[index];
  const lang = fenceLanguage(token.info || "");
  const code = token.content;
  // mermaid：占位容器里先显示原图代码，SVG 由组件侧延迟装配、画成后整体
  // 替换。源码另记一份 data-md-code：换主题重画时占位的 <pre> 已被 SVG
  // 替掉，装配 effect 从这里取回图源。百分号编码后入属性——DOMPurify 会
  // 剥掉解码后含 "-->" 的 data 属性（变异 XSS 防护），而 mermaid 源码里
  // 全是箭头；编码后的值是纯 ASCII，消毒放行 data-* 属性。
  // 注意 mermaid 没有注册渲染器，这个分支必须在注册表查找之前
  if (MERMAID_LANGS.has(lang)) {
    return (
      `<div class="md-fence md-fence-mermaid" data-md-code="${escapeHtml(encodeURIComponent(code))}">` +
      `<pre class="md-codeblock"><code class="md-codeblock-code">${escapeHtml(code)}</code></pre></div>`
    );
  }
  const renderer = fenceRenderers.get(lang);
  if (renderer) {
    const trusted = renderer(code, lang);
    // 产物不进这段 HTML：记进块的槽位表，这里只留一个空壳（消毒后由 decorateHtml
    // 放回）。没有槽位表（不是经 parseBlocks 渲染）时无处安放受信内容，按
    // 「不归我画」处理——退回普通代码块，不走内联
    if (trusted !== null && env.slots) {
      const slot = env.slots.push(trusted) - 1;
      return `<div class="md-fence md-fence-${escapeHtml(lang)}" data-md-slot="${slot}"></div>`;
    }
  }
  if (highlighter && HIGHLIGHT_LANG_NAMES.includes(lang)) {
    try {
      return `<div class="md-fence md-fence-${escapeHtml(lang)}">${highlighter.codeToHtml(code, {
        lang,
        themes: HIGHLIGHT_THEMES,
      })}</div>`;
    } catch {
      // 个别输入高亮失败：落普通代码块
    }
  }
  return (
    `<div class="md-fence md-fence-${escapeHtml(lang)}">` +
    `<pre class="md-codeblock"><code class="md-codeblock-code">${escapeHtml(code)}</code></pre></div>`
  );
};
md.renderer.rules.fence = fenceRule as unknown as typeof md.renderer.rules.fence;
mdBreaks.renderer.rules.fence = fenceRule as unknown as typeof mdBreaks.renderer.rules.fence;

// --- 流式补全 ------------------------------------------------------------------

function countOf(src: string, needle: string): number {
  let count = 0;
  let at = src.indexOf(needle);
  while (at >= 0) {
    count += 1;
    at = src.indexOf(needle, at + needle.length);
  }
  return count;
}

/**
 * 流式语法补全（MarkdownOptions.streaming 的语义：语法结尾未到时按闭合
 * 显示）：未闭合的围栏、行内代码、粗体/斜体定界符、数学块补上结尾，避免
 * 代码源文本在流入期间以纯文本闪现。不做链接与表格的补全——它们的半开
 * 形态 markdown-it 自己就渲染得体。
 */
export function closeStreaming(src: string): string {
  let out = src;
  // 一趟扫描，带「在栅栏里」状态：栅栏内部的 ``` / ~~~ / ** / ` / $$ 都不算
  // 配平记号（评审 nit 5：```bash 里的 ~~~ 曾被数进去，流式末尾多出空代码块）。
  // ``` 与 ~~~ 共用一个栅栏标志，闭合须同种记号
  let fenceMarker: string | null = null;
  let stars = 0;
  let ticks = 0;
  let dollars = 0;
  for (const line of src.split("\n")) {
    const fence = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const marker = fence[1]!;
      if (fenceMarker === null) fenceMarker = marker;
      else if (marker[0] === fenceMarker[0]) fenceMarker = null;
      continue;
    }
    if (fenceMarker !== null) continue; // 栅栏内部：内容不计
    stars += countOf(line, "**");
    ticks += countOf(line, "`");
    dollars += countOf(line, "$$");
  }
  if (fenceMarker !== null) out += "\n" + fenceMarker;
  // 数学块：$$ 配平（行内 $ 太易误伤，不补）
  if (dollars % 2 === 1) out += "\n$$";
  // 行内记号配平：粗略的 ** 与 ` 配平，够流式显示用
  if (stars % 2 === 1) out += "**";
  if (ticks % 2 === 1) out += "`";
  return out;
}

// --- 块切分 ---------------------------------------------------------------------

/** 一个顶层块：渲染好的原始 HTML（消毒前）与它的源文本（缓存的键） */
export interface Block {
  source: string;
  /** 消毒前的 HTML：只有不可信内容，围栏渲染器的产物不在其中（在 slots 里） */
  html: string;
  /** 围栏渲染器的受信产物，按文档顺序；html 里对应的空壳以 data-md-slot 记序号 */
  slots: string[];
}

/** markdown-it 的 token 需要的字段 */
interface TopToken {
  nesting: number;
  level: number;
  map: [number, number] | null;
  content?: string;
}

/**
 * 把 token 流切成顶层块：nesting=0 的 token 自成一块，容器开到闭为一块。
 * 流式追加只改最后一块——前面块的 token 序列不变，这是块级 memo 的依据。
 */
function splitTopLevel(tokens: TopToken[]): TopToken[][] {
  const groups: TopToken[][] = [];
  let group: TopToken[] = [];
  let depth = 0;
  for (const one of tokens) {
    group.push(one);
    if (one.nesting === 1) depth += 1;
    if (one.nesting === -1) {
      depth -= 1;
      if (depth === 0) {
        groups.push(group);
        group = [];
      }
    } else if (one.nesting === 0 && depth === 0) {
      groups.push(group);
      group = [];
    }
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/** 解析为顶层块（不消毒不装饰——那两步在缓存之后） */
export function parseBlocks(markdown: string, streaming = false, breaks = false): Block[] {
  const instance = breaks ? mdBreaks : md;
  const source = streaming ? closeStreaming(markdown) : markdown;
  const tokens = instance.parse(source, {}) as unknown as TopToken[];
  const lines = source.split("\n");
  const groups = splitTopLevel(tokens);
  return groups.map((group) => {
    const map = group[0]?.map ?? null;
    const from = map?.[0] ?? 0;
    const to = map?.[1] ?? lines.length;
    const slots: string[] = [];
    const html = instance.renderer.render(group as never, instance.options, { slots });
    return { source: lines.slice(from, to).join("\n"), html, slots };
  });
}

// --- 消毒 -----------------------------------------------------------------------

/** 允许内联的图片数据 URI（远程请求默认不发） */
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);/i;
const REMOTE_IMAGE = /^https?:\/\//i;

/** html profile 消毒：脚本、事件属性、javascript: URI 一律剥掉；
 * MathML（KaTeX 的输出）与 data-* 属性（围栏空壳的 data-md-slot）显式放行；
 * <style> 明确禁掉——html profile 默认放行它，而文档级样式能改宿主界面、
 * 能经 url() 发请求，管线里没有任何受信来源需要它 */
export function sanitizeHtml(html: string): string {
  return purify().sanitize(html, {
    USE_PROFILES: { html: true, mathMl: true },
    ALLOW_DATA_ATTR: true,
    FORBID_TAGS: ["style"],
  });
}

// --- 装饰（部件类 + 部件样式 + 图片来源过滤） -------------------------------------

/** 数值不落 px 的属性（React 的 unitless 清单里本管线用得到的子集）：部件
 * 内联样式走的是 styleToCss 而非 React 的 style path，fontWeight 这类属性
 * 若被 px 化会产出 `font-weight:400px` 的非法声明、被浏览器静默丢弃——
 * 字重例外（如思考块的 strong 500、围栏 400）全靠它可用 */
const UNITLESS_NUMBERS = new Set([
  "fontWeight",
  "lineHeight",
  "opacity",
  "zIndex",
  "flex",
  "flexGrow",
  "flexShrink",
  "order",
]);

/** style 对象 → 内联 CSS 文本（数字落 px，transitionDuration 落 ms，unitless 集合除外） */
function styleToCss(style: CSSProperties): string {
  return Object.entries(style)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => {
      const kebab = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
      const text =
        typeof value === "number"
          ? UNITLESS_NUMBERS.has(key)
            ? `${value}`
            : `${value}${key === "transitionDuration" ? "ms" : "px"}`
          : String(value);
      return `${kebab}:${text}`;
    })
    .join(";");
}

/** 延迟装载开关的读取口（index.tsx 的装配 effect 用它跳过测试环境） */
export function lazyLibsEnabled(): boolean {
  return lazyLibs.enabled;
}

/** 一个部件的类与内联样式（压在已有值之后） */
function decoratePart(els: ArrayLike<Element>, cls: string | undefined, style: CSSProperties | undefined): void {
  for (const el of Array.from(els)) {
    if (cls) el.classList.add(cls);
    if (style) {
      const css = styleToCss(style);
      const prior = el.getAttribute("style");
      el.setAttribute("style", prior ? `${prior};${css}` : css);
    }
  }
}

/**
 * 按部件加 md-* 类（CSS 的兜底排版挂这些类）与调用方的 classes/styles，并
 * 过滤图片来源。入参是**消毒后**的 HTML；slots 是围栏渲染器的受信产物，
 * 最后才放回各自的空壳——上面的装饰与过滤因此只作用于不可信内容。
 */
export function decorateHtml(
  html: string,
  classes?: MarkdownClasses,
  styles?: MarkdownStyles,
  allowRemoteImages = false,
  slots: string[] = [],
): string {
  const doc = new DOMParser().parseFromString(`<!DOCTYPE html><body>${html}</body>`, "text/html");
  const body = doc.body;
  const one = (selector: string, part: keyof MarkdownClasses): void =>
    decoratePart(body.querySelectorAll(selector), classes?.[part], styles?.[part]);
  one("p", "paragraph");
  one("h1", "heading1");
  one("h2", "heading2");
  one("h3", "heading3");
  one("h4", "heading4");
  one("h5", "heading5");
  one("h6", "heading6");
  one("blockquote", "blockquote");
  // GFM alerts（> [!NOTE] …）：仓库内的小规则——首段带 [!KIND] 的
  // blockquote 抬成 alert，剥掉前缀、挂上种类类
  for (const box of Array.from(body.querySelectorAll("blockquote"))) {
    const first = box.querySelector("p");
    if (!first) continue;
    const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i.exec(first.textContent ?? "");
    if (!match) continue;
    const kind = match[1].toLowerCase();
    box.classList.add("md-alert", `md-alert-${kind}`);
    if (classes?.alert) box.classList.add(classes.alert);
    const head = first.firstChild;
    if (head && head.nodeType === 3) head.nodeValue = (head.nodeValue ?? "").replace(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i, "");
  }
  one("ol", "orderedList");
  one("ul", "unorderedList");
  one("li", "listItem");
  one("table", "table");
  one("kbd", "keyboard");
  one("strong", "strong");
  one("em", "emphasis");
  // 代码：pre 里的 code 是代码块代码，其余是行内
  for (const el of Array.from(body.querySelectorAll("code"))) {
    const inBlock = el.closest("pre") !== null;
    const part = inBlock ? "codeBlockCode" : "code";
    decoratePart([el], classes?.[part], styles?.[part]);
    el.classList.add(inBlock ? "md-codeblock-code" : "md-code");
  }
  decoratePart(body.querySelectorAll("pre"), classes?.codeBlock, styles?.codeBlock);
  for (const el of Array.from(body.querySelectorAll("pre"))) el.classList.add("md-codeblock");
  decoratePart(body.querySelectorAll("a"), classes?.link, styles?.link);
  for (const el of Array.from(body.querySelectorAll("a"))) el.classList.add("md-link");
  // 图片来源过滤：只放行位图 data URI（远程内容默认不发请求），其余删 src 保留 alt
  for (const img of Array.from(body.querySelectorAll("img"))) {
    const src = img.getAttribute("src") ?? "";
    const allowed = DATA_IMAGE.test(src) || (allowRemoteImages && REMOTE_IMAGE.test(src));
    if (!allowed) img.removeAttribute("src");
    img.classList.add("md-image");
    if (classes?.image) img.classList.add(classes.image);
  }
  // 围栏渲染器的受信产物放回空壳。空壳只可能来自 fence 规则（html 里没有
  // 别的途径产生元素），序号越界的壳原样留空
  for (const shell of Array.from(body.querySelectorAll("[data-md-slot]"))) {
    const trusted = slots[Number(shell.getAttribute("data-md-slot"))];
    if (trusted !== undefined) shell.innerHTML = trusted;
  }
  return body.innerHTML;
}

/**
 * 一个块的成品 HTML：消毒 + 装饰 + 放回受信产物。顺序是有讲究的——部件
 * 样式注入在消毒之后（是自产受控内容），围栏渲染器的产物最后才回壳
 * （它不经过消毒与图片过滤）。
 */
export function renderBlockHtml(
  block: Block,
  classes?: MarkdownClasses,
  styles?: MarkdownStyles,
  allowRemoteImages = false,
): string {
  return decorateHtml(sanitizeHtml(block.html), classes, styles, allowRemoteImages, block.slots);
}

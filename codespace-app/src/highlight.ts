/**
 * shiki 高亮器：懒加载（primeHighlighter 后台装，不阻塞首屏），双主题
 * （github-light / github-dark，深色经 CSS 的 --shiki-dark 变量切换，
 * 镜像 pi-app/src/markdown 的用法）。就绪前文本预览落普通等宽 <pre>。
 */
import { languageForPath } from "./highlight-lang";

interface ShikiTheme {
  name: string;
  dark: boolean;
  type: string;
  colors: Record<string, string>;
}

interface ShikiHighlighter {
  codeToHtml(code: string, options: Record<string, unknown>): string;
}

interface ShikiCore {
  createHighlighter: (options: {
    themes: ShikiTheme[];
    langs: Array<{ name: string }>;
  }) => Promise<ShikiHighlighter>;
}

let highlighter: ShikiHighlighter | null = null;
let priming: Promise<void> | null = null;
const readyListeners = new Set<() => void>();

/** 高亮器是否就绪（useSyncExternalStore 的 getSnapshot） */
export function highlighterIsReady(): boolean {
  return highlighter !== null;
}

/** 订阅就绪通知（useSyncExternalStore 的 subscribe）；返回退订函数 */
export function onHighlighterReady(listener: () => void): () => void {
  readyListeners.add(listener);
  return () => readyListeners.delete(listener);
}

/** 常用的编辑器语言集（shiki/core 细粒度导入，产物只含这些 grammar） */
const HIGHLIGHT_LANG_IMPORTS = [
  () => import("shiki/langs/bash.mjs"),
  () => import("shiki/langs/c.mjs"),
  () => import("shiki/langs/cpp.mjs"),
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

/** 启动高亮器（幂等；应用入口调用一次）。装不上时预览保持普通 <pre>。 */
export function primeHighlighter(): void {
  if (priming) return;
  priming = (async () => {
    try {
      const [core, light, dark, langs] = await Promise.all([
        import("shiki/core"),
        import("shiki/themes/github-light.mjs"),
        import("shiki/themes/github-dark.mjs"),
        Promise.all(HIGHLIGHT_LANG_IMPORTS.map((load) => load())),
      ]);
      highlighter = await (core as unknown as ShikiCore).createHighlighter({
        themes: [light.default as unknown as ShikiTheme, dark.default as unknown as ShikiTheme],
        langs: langs.map((lang) => lang.default as unknown as { name: string }),
      });
      for (const listener of [...readyListeners]) listener();
    } catch {
      // 高亮器装不上：文本预览保持普通 <pre>，不影响阅读
    }
  })();
}

const HIGHLIGHT_THEMES = {
  light: "github-light",
  dark: "github-dark",
  defaultColor: "light",
};

/** 高亮预算：超此字符数落普通 <pre>，避免恰低于 2MB 上限的大文件主线程同步高亮冻结（I-301） */
const HIGHLIGHT_BUDGET = 256 * 1024;

/** 高亮一段代码；语言未装/高亮失败/超预算返回 null（调用方落普通 <pre>） */
export function highlightCode(code: string, lang: string | null): string | null {
  if (!highlighter || !lang || code.length > HIGHLIGHT_BUDGET) return null;
  try {
    return highlighter.codeToHtml(code, { lang, themes: HIGHLIGHT_THEMES });
  } catch {
    return null;
  }
}

/** 按路径高亮（扩展名 → 语言）；未命中/未就绪返回 null */
export function highlightPath(code: string, path: string): string | null {
  return highlightCode(code, languageForPath(path));
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * 普通（未高亮）代码的 HTML：与 shiki 输出同构——pre.code-plain > code >
 * span.line 每行一个，行号由 CSS counter 画（两种形态共用一套行号样式）。
 */
export function plainCodeHtml(code: string): string {
  const body = code.endsWith("\n") ? code.slice(0, -1) : code;
  const lines = body.split("\n").map((line) => `<span class="line">${escapeHtml(line)}</span>`);
  return `<pre class="code-plain"><code>${lines.join("\n")}</code></pre>`;
}

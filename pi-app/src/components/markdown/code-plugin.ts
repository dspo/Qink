/**
 * Streamdown 的代码高亮插件（CodeHighlighterPlugin 接口）。
 *
 * 高亮器（shiki/core + 精选语言）在 highlighter.ts 里，延迟装载成独立的
 * shiki.js：首个代码块出现才拉，应用入口也可以在首屏之后调
 * primeHighlighter() 提前后台装好。就绪前代码块先落素代码，就绪后回调
 * 重渲染。不引 @streamdown/code：它把全部 361 种语言各拆一个懒加载模块，
 * 产物文件数与 dist 的可枚举约定冲突。
 */
import type { CodeHighlighterPlugin, HighlightOptions, HighlightResult } from "streamdown";
import { lazyLibsEnabled } from "./lazy-libs";

type Highlighter = Awaited<ReturnType<typeof import("./highlighter").createHighlighter>>;

/** 双主题：浅深各一套 token 色，切换靠 [data-theme=dark] 下的 CSS 变量 */
const THEMES: ["github-light", "github-dark"] = ["github-light", "github-dark"];

let highlighter: Highlighter | null = null;
let supported: ReadonlySet<string> | null = null;
let loading: Promise<Highlighter> | null = null;

function load(): Promise<Highlighter> {
  loading ??= import("./highlighter")
    .then((module) => module.createHighlighter())
    .then((loaded) => {
      highlighter = loaded;
      supported = new Set(loaded.getLoadedLanguages());
      return loaded;
    })
    .catch((error: unknown) => {
      // 装不上（离线等）：代码块保持素代码；下一个代码块再试
      loading = null;
      console.error("[markdown] Shiki 高亮器装载失败，代码块保持素代码", error);
      throw error;
    });
  return loading;
}

/** 后台预热（应用入口在首屏之后调用）：首个代码块出现时已经就绪 */
export function primeHighlighter(): void {
  if (lazyLibsEnabled()) void load().catch(() => undefined);
}

/** 不染色的 token：语言不在精选集、或高亮器还没就绪时的回退 */
function plainTokens(code: string): HighlightResult {
  return { tokens: code.split("\n").map((content) => [{ content }]) };
}

function highlightSync(loaded: Highlighter, code: string, language: string): HighlightResult {
  if (!(supported?.has(language))) return plainTokens(code);
  try {
    return loaded.codeToTokens(code, { lang: language, themes: { light: THEMES[0], dark: THEMES[1] } });
  } catch {
    // 个别输入高亮失败：落素代码
    return plainTokens(code);
  }
}

export const codePlugin: CodeHighlighterPlugin = {
  name: "shiki",
  type: "code-highlighter",

  getSupportedLanguages: () => (supported ? Array.from(supported) : []),

  getThemes: () => THEMES,

  // 就绪前答「支持」：拦不拦由 highlight 决定（不支持的落素代码，不必回退到别的插件）
  supportsLanguage: (language) => supported?.has(language) ?? true,

  highlight({ code, language }: HighlightOptions, callback?: (result: HighlightResult) => void) {
    if (!lazyLibsEnabled()) return plainTokens(code);
    if (!highlighter) {
      void load()
        .then((loaded) => callback?.(highlightSync(loaded, code, language)))
        .catch(() => undefined);
      return null;
    }
    return highlightSync(highlighter, code, language);
  },
};

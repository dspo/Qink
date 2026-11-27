/**
 * 无类型声明的第三方件：@vscode/markdown-it-katex 的 options 全量透传给
 * katex.renderToString（dist/index.js 已核实），这里给最小声明。
 */
declare module "@vscode/markdown-it-katex" {
  import type { PluginWithOptions } from "markdown-it";

  interface KatexPluginOptions {
    /** KaTeX 的输出：mathml 不需要随包带字体 */
    output?: "html" | "mathml" | "htmlAndMathml";
    throwOnError?: boolean;
    errorColor?: string;
    [key: string]: unknown;
  }

  const markdownItKatex: PluginWithOptions<KatexPluginOptions>;
  export default markdownItKatex;
}

declare module "markdown-it-footnote" {
  import type { PluginSimple } from "markdown-it";

  const markdownItFootnote: PluginSimple;
  export default markdownItFootnote;
}

declare module "markdown-it-task-lists" {
  import type { PluginWithOptions } from "markdown-it";

  interface TaskListsOptions {
    /** 任务项里放可点的 checkbox（只作显示，不发请求） */
    label?: boolean;
    [key: string]: unknown;
  }

  const markdownItTaskLists: PluginWithOptions<TaskListsOptions>;
  export default markdownItTaskLists;
}

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, type UserConfig } from "vite";

/**
 * mermaid 的 npm 包自带预拆的图型 chunk（dist/chunks/…，包内部 import() 懒
 * 加载各图型）。manualChunks 把它们的模块指到 mermaid chunk 后，rolldown
 * 仍为每个动态入口留一个 facade（几十字节的 re-export），真代码（含
 * langium/cytoscape 等）全在 mermaid.js 里。facade 的名字带内容哈希——这里
 * 剥掉，产物文件名固定可枚举（宿主把 dist 逐文件嵌进 qrc）。
 */
function stableChunkBase(name: string): string {
  return name.replace(/-[A-Z0-9]{6,}$/, "");
}

type PostcssOptions = Exclude<NonNullable<NonNullable<UserConfig["css"]>["postcss"]>, string>;
type PostcssPlugin = NonNullable<PostcssOptions["plugins"]>[number];

/**
 * @font-face 的 woff / ttf 回退来源一律摘掉：产物嵌 qrc，WebEngine 只取
 * woff2（KaTeX 的样式表每个字型带三份，另两份约 900KB 是无人消费的死重）。
 * 走 PostCSS 的声明级改写，CSS 仍留在 rolldown 的原生管线里并成一个文件；
 * 用 transform 钩子改写会把那份 CSS 挤成单独的产物文件。
 */
const woff2Only: Extract<PostcssPlugin, { postcssPlugin: string }> = {
  postcssPlugin: "steer:woff2-only",
  AtRule: {
    "font-face"(rule) {
      rule.walkDecls("src", (decl) => {
        decl.value = decl.value.replace(/,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\([^)]*\)/g, "");
      });
    },
  },
};

export default defineConfig({
  // 宿主把 dist 逐文件嵌进 qrc，页面里的资源引用必须是相对路径
  base: "./",
  plugins: [react(), tailwindcss()],
  css: { postcss: { plugins: [woff2Only] } },
  resolve: {
    // shadcn 生成件与源码的路径别名（与 tsconfig paths 同步）
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    // 500kB 默认阈值是面向「网络加载」的通用启发式，对本架构不适用：dist 嵌进
    // qrc、WebEngine 从本地磁盘加载，无传输成本；真正重的 mermaid（~4.9MB）与
    // shiki（精选语言集，~3MB）都是动态 import（代码块出现才加载），不阻塞
    // 首屏。首屏只载 app.js + katex。故按本架构校准阈值消除重复噪音，而非硬
    // 拆——真正的护栏是懒加载本身。已知最大 chunk 是 mermaid（图型引擎，懒
    // 加载）。若日后要压首个图的解析开销，可放开下方 manualChunks 对 mermaid
    // 的归并，让 mermaid 自带的按图型懒拆分生效（代价：qrc 可枚举产物变多）。
    chunkSizeWarningLimit: 5000,
    // 资源一律落文件，不做 base64 内联：产物嵌 qrc，清单以文件为单位校验，
    // 小字体是否内联随体积阈值漂移会让清单无故变动
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        // 产物文件名由宿主约定：入口恒为 app.js，CSS 恒为 app.css
        entryFileNames: "app.js",
        // 重依赖各自成 chunk、文件名固定、可枚举：mermaid 与 shiki 是动态
        // import（代码块闭合后才加载），katex 由数学插件同步用——拆独立
        // 文件但随主包加载
        manualChunks: (id) => {
          // 只归并 JS 模块：CSS 模块被指到别的 chunk，样式会从入口的 app.css
          // 里分出去单成一个文件（katex 的样式表就落在 katex/ 目录下）
          if (!/\.[cm]?[jt]sx?$/.test(id.split("?")[0] ?? "")) return undefined;
          if (id.includes("node_modules/mermaid")) return "mermaid";
          // shiki 本体与其按语言/主题拆的包（@shikijs/*）
          if (id.includes("node_modules/shiki") || id.includes("node_modules/@shikijs/")) return "shiki";
          if (id.includes("node_modules/katex")) return "katex";
          return undefined;
        },
        chunkFileNames: (chunk) => {
          if (["mermaid", "shiki", "katex"].includes(chunk.name)) return `${chunk.name}.js`;
          return `chunk-${stableChunkBase(chunk.name)}.js`;
        },
        assetFileNames: (asset) => {
          const names = asset.names ?? [];
          // 输出预览终端的样式随 xterm 的 JS 一起懒加载（动态 import 带进来的
          // CSS 单独成文件、文件名固定）；其余 CSS 并成入口的 app.css
          if (names.some((name) => name === "xterm.css" || name.endsWith("/xterm.css"))) return "chunk-xterm.css";
          return names.some((name) => name.endsWith(".css")) ? "app.css" : "[name][extname]";
        },
      },
    },
  },
});

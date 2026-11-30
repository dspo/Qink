import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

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

export default defineConfig({
  // 宿主把 dist 逐文件嵌进 qrc，页面里的资源引用必须是相对路径
  base: "./",
  plugins: [react(), tailwindcss()],
  build: {
    // 500kB 默认阈值是面向「网络加载」的通用启发式，对本架构不适用：dist 嵌进
    // qrc、WebEngine 从本地磁盘加载，无传输成本；真正重的 mermaid（~4.9MB）与
    // shiki（~1.3MB）都是动态 import 懒加载（代码块出现才加载），不阻塞首屏。
    // 首屏只载 app.js + katex。故按本架构校准阈值消除重复噪音，而非硬拆——
    // 真正的护栏是懒加载本身。已知最大 chunk 是 mermaid（图型引擎，懒加载）。
    // 若日后要压首个图的解析开销，可放开下方 manualChunks 对 mermaid 的归并，
    // 让 mermaid 自带的按图型懒拆分生效（代价：qrc 可枚举产物变多）。
    chunkSizeWarningLimit: 5000,
    rollupOptions: {
      output: {
        // 产物文件名由宿主约定：入口恒为 app.js，CSS 恒为 app.css
        entryFileNames: "app.js",
        // 重依赖各自成 chunk、文件名固定、可枚举：mermaid 与 shiki 是动态
        // import（代码块闭合后才加载），katex 由数学插件同步用——拆独立
        // 文件但随主包加载
        manualChunks: (id) => {
          if (id.includes("node_modules/mermaid")) return "mermaid";
          if (id.includes("node_modules/shiki")) return "shiki";
          if (id.includes("node_modules/katex")) return "katex";
          return undefined;
        },
        chunkFileNames: (chunk) => {
          if (["mermaid", "shiki", "katex"].includes(chunk.name)) return `${chunk.name}.js`;
          return `chunk-${stableChunkBase(chunk.name)}.js`;
        },
        assetFileNames: (asset) =>
          asset.names?.some((name) => name.endsWith(".css")) ? "app.css" : "[name][extname]",
      },
    },
  },
});

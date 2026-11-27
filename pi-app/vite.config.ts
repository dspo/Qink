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

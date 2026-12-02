import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * rolldown 给动态入口留的 facade / 运行时胶水 chunk 名字带内容哈希——剥掉，
 * 产物文件名固定可枚举（宿主把 dist 逐文件嵌进 qrc）。镜像 pi-app 的做法。
 */
function stableChunkBase(name: string): string {
  return name.replace(/-[A-Z0-9]{6,}$/, "");
}

export default defineConfig({
  // 宿主把 dist 逐文件嵌进 qrc，页面里的资源引用必须是相对路径
  base: "./",
  plugins: [react()],
  build: {
    // dist 嵌 qrc、WebEngine 从本地加载，无传输成本；重的 shiki（~1MB 级）
    // 是动态 import 懒加载（primeHighlighter 后台装），不阻塞首屏。按本架构
    // 校准阈值消除噪音，真正的护栏是懒加载本身。
    chunkSizeWarningLimit: 5000,
    rollupOptions: {
      output: {
        // 产物文件名由宿主约定：入口恒为 app.js，CSS 恒为 app.css
        entryFileNames: "app.js",
        // shiki（core + themes + langs 全在 node_modules/shiki）归并成一个
        // 固定名 chunk，动态 import 时才加载
        manualChunks: (id) => {
          if (id.includes("node_modules/shiki")) return "shiki";
          return undefined;
        },
        chunkFileNames: (chunk) => {
          if (chunk.name === "shiki") return "shiki.js";
          return `chunk-${stableChunkBase(chunk.name)}.js`;
        },
        assetFileNames: (asset) =>
          asset.names?.some((name) => name.endsWith(".css")) ? "app.css" : "[name][extname]",
      },
    },
  },
});

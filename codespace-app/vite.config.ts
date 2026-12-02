import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * rolldown 给动态入口留的 facade / 运行时胶水 chunk 名字带内容哈希——剥掉，
 * 产物文件名固定可枚举（宿主把 dist 逐文件嵌进 qrc）。镜像 pi-app 的做法。
 */
function stableChunkBase(name: string): string {
  return name.replace(/-[A-Z0-9]{6,}$/, "");
}

/**
 * CM6 运行时内核（编辑器本体 + 语言基建 + 主题 + 它们的运行时依赖）归并成
 * 固定名 codemirror chunk，随主包加载；各语言 grammar（@codemirror/lang-*、
 * @lezer/<语言>）按包各自成 cm-* chunk——language-data 的动态 import 让它们
 * 按需懒加载，产物名按包名派生（固定可枚举）；legacy-modes 的各 mode 文件
 * 自带唯一名，走自动拆分 + 剥哈希。
 */
const CM_CORE = new Set([
  "@codemirror/autocomplete",
  "@codemirror/commands",
  "@codemirror/language",
  "@codemirror/language-data",
  "@codemirror/search",
  "@codemirror/state",
  "@codemirror/theme-one-dark",
  "@codemirror/view",
  "@lezer/common",
  "@lezer/highlight",
  "@lezer/lr",
  "@marijn/find-cluster-break",
  "crelt",
  "style-mod",
  "w3c-keyname",
]);

/** 模块路径 → 包名（scoped 两段；取最后一段 node_modules，bun 的 .bun 隔离层在前） */
function packageOf(id: string): string | null {
  const index = id.lastIndexOf("node_modules/");
  if (index < 0) return null;
  const match = /^(@[^/]+\/[^/]+|[^/]+)/.exec(id.slice(index + "node_modules/".length));
  return match ? match[1]! : null;
}

/** grammar 包（非内核）：@codemirror/lang-* 与 @lezer/<语言> */
function isGrammarPackage(pkg: string): boolean {
  return !CM_CORE.has(pkg) && (pkg.startsWith("@codemirror/lang-") || pkg.startsWith("@lezer/"));
}

/** 包名 → 固定 chunk 基名（@codemirror/lang-html → codemirror-lang-html） */
function packageBase(pkg: string): string {
  return pkg.replace("@", "").replace("/", "-");
}

export default defineConfig({
  // 宿主把 dist 逐文件嵌进 qrc，页面里的资源引用必须是相对路径
  base: "./",
  plugins: [react()],
  build: {
    // dist 嵌 qrc、WebEngine 从本地加载，无传输成本；CM6 内核是首屏编辑器
    // 本体（codemirror.js），grammar 按文件类型懒加载。按本架构校准阈值。
    chunkSizeWarningLimit: 5000,
    rollupOptions: {
      output: {
        // 产物文件名由宿主约定：入口恒为 app.js，CSS 恒为 app.css
        entryFileNames: "app.js",
        // rolldown 原生分组（manualChunks 兼容层会递归捕获依赖，grammar 组会把
        // CM 内核也吞进去）：includeDependenciesRecursively:false + 显式优先级，
        // 内核归内核、grammar 按包各自成 chunk，互不侵吞
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            {
              name: "codemirror",
              test: (id: string) => CM_CORE.has(packageOf(id) ?? ""),
              priority: 20,
            },
            {
              name: (id: string) => {
                const pkg = packageOf(id);
                return pkg && isGrammarPackage(pkg) ? `cm-${packageBase(pkg)}` : null;
              },
              test: (id: string) => isGrammarPackage(packageOf(id) ?? ""),
              priority: 10,
            },
          ],
        },
        chunkFileNames: (chunk) => {
          if (chunk.name === "codemirror") return "codemirror.js";
          if (chunk.name.startsWith("cm-")) return `${chunk.name}.js`;
          // 动态入口 facade（真代码已在 cm-* chunk 里）：按包名派生固定名
          //（chunk.name 对 dist/index.js 一律叫 dist，剥哈希会互相撞名）
          const pkg = chunk.facadeModuleId ? packageOf(chunk.facadeModuleId) : null;
          if (pkg && isGrammarPackage(pkg)) return `chunk-${packageBase(pkg)}.js`;
          return `chunk-${stableChunkBase(chunk.name)}.js`;
        },
        assetFileNames: (asset) =>
          asset.names?.some((name) => name.endsWith(".css")) ? "app.css" : "[name][extname]",
      },
    },
  },
});

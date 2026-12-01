/**
 * Vite overlay 配置：构建时由 script/build-openidea.sh 拷进上游 checkout 的
 * steer-glue/ 目录（未跟踪，.git/info/exclude 排除），因此这里的相对导入
 * （../vite.config、@/ alias）都按上游 checkout 解析。
 *
 * 只做两件事：继承上游配置 + 注入启动前导（preamble 先于 main.tsx 执行，
 * 装好 QWebChannel 版 __TAURI_INTERNALS__ shim）。不改上游任何源文件。
 */
import { mergeConfig } from "vite";
import upstreamConfig from "../vite.config";

const steerPreamble = {
  name: "steer-preamble",
  enforce: "pre" as const,
  // 实测 Vite 8/rolldown 不处理 transformIndexHtml 注入的脚本（inline 与 src
  // 都原样留在产物里）。改走模块图：给入口 main.tsx 前置 preamble import——
  // import 提升保证它先于入口其余 import 求值，preamble 的 TLA（等 QWebChannel
  // 连上）阻塞入口模块体，shim 一定先于应用代码装好
  transform(code: string, id: string) {
    if (id.endsWith("/src/main.tsx")) {
      return { code: 'import "../steer-glue/preamble.ts";\n' + code, map: null };
    }
    return null;
  },
};

const base =
  typeof upstreamConfig === "function"
    ? (upstreamConfig as (env: { command: string; mode: string }) => Record<string, unknown>)({
        command: "build",
        mode: "production",
      })
    : (upstreamConfig as Record<string, unknown>);

export default mergeConfig(base, {
  plugins: [steerPreamble],
  // sourcemap 不进 qrc（体积翻倍）；调试走 devtools 的 bundle 断点
  build: { sourcemap: false },
});
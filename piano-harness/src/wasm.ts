/**
 * wasm 资产定位：单文件编译产物里 pi-durable 的「installed 包」路径解析会失效
 * （`createRequire(import.meta.url).resolve(...)` 指向的是 $bunfs 虚拟路径），
 * 所以这里统一按「嵌入/运行时解析 → 开发树 require.resolve → 产物同目录旁件」的顺序找：
 *
 * 1. `import … with { type: "file" }`（specifier 为变量）：普通运行可用；但 bun 编译
 *    产物不会静态内嵌它，运行时仍按模块解析（cwd/node_modules 在场时可命中）——打包
 *    app 必须把 wasm 作为 bundle.files 放到可执行文件旁（subapps/piano.ts 声明）；
 * 2. 普通 `bun run` 开发直跑时 require.resolve 解析安装包内文件；
 * 3. `dist/` 同目录旁件兜底（build 的 copy-wasm 步骤拷贝，打包后即 Contents/Helpers/）。
 */

import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * 资产名 → 包内 specifier（必须能被 bun 以 `type: "file"` 导入）。
 *
 * 关键细节：specifier 要写成**安装包自己解析的那一条**——pi-durable 的
 * node 入口用 `createRequire(...).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm")`
 * （浏览器包 photon，不是 photon-node）。file 是随包旁件文件名（单源）：photon 在
 * pi-harness 已占用 `photon_rs_bg.wasm`，piano 侧改名避免 Helpers 平铺重名。
 *
 * 注意：type: "file" 导入成功只说明字节被解析到了（wasmHow 报 embedded），不代表
 * pi-durable installed 入口的 require.resolve 在 $bunfs 里能走通——实跑
 * pi-images 正是 embedded 却报 Cannot find module。消费方一律拿这里的 path 自己
 * 读字节（harness.ts 的 openPiImages / loadQuickJSWasm），不绕回 installed 入口。
 */
const ASSETS = {
  quickjs: { specifier: "quickjs-wasi/quickjs.wasm", file: "quickjs.wasm" },
  photon: { specifier: "@silvia-odwyer/photon/photon_rs_bg.wasm", file: "piano-photon_rs_bg.wasm" },
  piImages: { specifier: "@earendil-works/pi-images/pi-images.wasm", file: "pi-images.wasm" },
} as const;

export type WasmAsset = keyof typeof ASSETS;

/** 一次定位结果：路径 + 用的是哪条途径（selfcheck 汇报用） */
export interface WasmLocation {
  path: string;
  how: "embedded" | "installed" | "adjacent";
}

const resolved = new Map<WasmAsset, Promise<WasmLocation>>();

async function locate(asset: WasmAsset): Promise<WasmLocation> {
  const { specifier, file } = ASSETS[asset];
  // 1. 嵌入资产（编译产物与开发直跑都走这里；失败不致命，继续回落）
  try {
    const mod = (await import(specifier, { with: { type: "file" } })) as { default?: string };
    if (typeof mod.default === "string" && mod.default.length > 0) {
      return { path: mod.default, how: "embedded" };
    }
  } catch {
    // 嵌入不可用：回落开发树解析
  }
  // 2. 开发树 require.resolve（node_modules 在场时）
  try {
    return { path: createRequire(import.meta.url).resolve(specifier), how: "installed" };
  } catch {
    // 编译产物或无法解析：回落旁件
  }
  // 3. 产物同目录旁件（copy-wasm 拷的文件；开发直跑 execPath 是 bun 自己，同样试一下）
  return { path: join(dirname(process.execPath), file), how: "adjacent" };
}

/** 定位一个 wasm 资产，结果按资产缓存（失败也缓存，pi-codemode 的 loader 同款语义）。 */
export function locateWasm(asset: WasmAsset): Promise<WasmLocation> {
  let promise = resolved.get(asset);
  if (promise === undefined) {
    promise = locate(asset);
    resolved.set(asset, promise);
  }
  return promise;
}

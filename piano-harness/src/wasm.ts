/**
 * wasm 资产定位：单文件编译产物里 pi-durable 的「installed 包」路径解析会失效
 * （`createRequire(import.meta.url).resolve(...)` 指向的是 $bunfs 虚拟路径），
 * 所以这里统一按「嵌入文件 → 开发树 require.resolve → 产物同目录旁件」的顺序找：
 *
 * 1. `import … with { type: "file" }` 动态导入把 wasm 作为资产嵌进编译产物
 *    （bun 给出一个运行时可读的路径），二进制自包含；
 * 2. 普通 `bun run` 开发直跑时嵌入导入也可用；若失败（老版本 bun 等）回落
 *    require.resolve——开发树里 node_modules 在场，能解析到安装包内的文件；
 * 3. `dist/` 同目录旁件（build 的 copy-wasm 步骤拷贝）兜底，对齐 pi-harness
 *    的打包先例。
 */

import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * 资产名 → 包内 specifier（必须能被 bun 以 `type: "file"` 导入）。
 *
 * 关键细节：specifier 要写成**安装包自己解析的那一条**——pi-durable 的
 * node 入口用 `createRequire(...).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm")`
 * （浏览器包 photon，不是 photon-node）。
 *
 * 注意：type: "file" 导入成功只说明字节嵌进来了（wasmHow 报 embedded），不代表
 * pi-durable installed 入口的 require.resolve 在 $bunfs 里能走通——实跑
 * pi-images 正是 embedded 却报 Cannot find module。消费方一律拿这里的 path 自己
 * 读字节（harness.ts 的 openPiImages / loadQuickJSWasm），不绕回 installed 入口。
 */
const SPECIFIERS = {
  quickjs: "quickjs-wasi/quickjs.wasm",
  photon: "@silvia-odwyer/photon/photon_rs_bg.wasm",
  piImages: "@earendil-works/pi-images/pi-images.wasm",
} as const;

export type WasmAsset = keyof typeof SPECIFIERS;

/** 一次定位结果：路径 + 用的是哪条途径（selfcheck 汇报用） */
export interface WasmLocation {
  path: string;
  how: "embedded" | "installed" | "adjacent";
}

const resolved = new Map<WasmAsset, Promise<WasmLocation>>();

async function locate(asset: WasmAsset): Promise<WasmLocation> {
  const specifier = SPECIFIERS[asset];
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
  return { path: join(dirname(process.execPath), specifier.split("/").pop() ?? asset), how: "adjacent" };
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

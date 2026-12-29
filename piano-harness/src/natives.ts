/**
 * @oh-my-pi/pi-natives 适配层——Piano 对原生能力库的**唯一接触面**。
 *
 * 为什么要有这一层：pi-natives 是单一厂商、近乎逐日发版的 Bun-only 包，JS loader
 * 与原生 addon 之间有逐字相等的版本戳强校验；加载（dlopen 138 MiB）冷态 1.6–1.9 s、
 * 热态 13–49 ms。把它收口在一个模块里，上层工具只拿到 `Natives` 句柄或 `undefined`
 * （不可用→工具如实报错，而不是拖垮进程启动）。
 *
 * 加载路径：stock loader 用 `process.dlopen` 按磁盘路径找 addon，候选序
 * `<PI_NATIVES_DIR>/<version>/` → `~/.local/bin` → 包内 native/ → 可执行文件目录。
 * 我们把 `PI_NATIVES_DIR` 钉在**可执行文件同目录的 `natives/`**（macOS .app 打包后是
 * `Contents/Resources/natives/`：Contents/Helpers 下含点子目录会被 codesign 当嵌套
 * bundle；随包、只读、随包签名；piano-harness/scripts/build.mjs 把平台 leaf 的 .node
 * 拷到 `dist/natives/<version>/`），这样第一候选就是包内件，永不探用户 home 下的
 * `~/.omp/natives`（那是 oh-my-pi 自己的缓存目录，本机常有）与 `~/.local/bin`。
 * 开发直跑（非编译产物）时 loader 走 node_modules 的平台 leaf，这个目录只影响语法
 * 目录与过期清理（都是空操作）。
 *
 * 语法目录单独改写：loader 缺省把按需下载的 tree-sitter 语法 wasm 放在
 * `<PI_NATIVES_DIR>/grammars`——在包内是只读的，所以装载成功后用
 * `__ompSetGrammarDir` 改指可写的状态目录（configureNatives({ grammarDir })）。
 *
 * 版本戳：addon 自报 `__piNativesBuildVersion()`，必须与 PI_NATIVES_VERSION 逐字相等，
 * 否则视为不可用（stock loader 在编译产物模式下也会校验，这里是第二道）。
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** 我们锁定的 pi-natives 发布版（与 package.json 的 exact pin 同步）。 */
export const PI_NATIVES_VERSION = "19.8.15";

/** 原生能力库的模块句柄类型（全部导出）。 */
export type Natives = typeof import("@oh-my-pi/pi-natives");

export type NativesStatus =
  | { readonly state: "unloaded" }
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly version: string; readonly nativesDir: string; readonly grammarDir: string | undefined }
  | { readonly state: "failed"; readonly error: string };

let status: NativesStatus = { state: "unloaded" };
let natives: Natives | undefined;
/** 首次加载的 promise，成功与失败都缓存到进程结束（失败是结构性的：缺文件/版本不符）。 */
let loading: Promise<Natives | undefined> | undefined;
let grammarDir: string | undefined;

/**
 * 解析 natives 搜索根（PI_NATIVES_DIR）：
 * - 可执行文件旁 `natives/<version>/`：Flatpak / dist 自检 / 开发直跑布局；
 * - macOS .app：`Contents/Resources/natives/<version>/`（整目录旁件随包落 Resources——
 *   Contents/Helpers 下含点子目录会被 codesign 当嵌套 bundle，整包签不过）；
 * - 两处都没有时回落到可执行文件旁的 `natives/`（开发态空操作，loader 走 node_modules leaf）。
 */
export function resolveNativesDir(
  execDir: string,
  exists: (path: string) => boolean = existsSync,
): string {
  const adjacent = join(execDir, "natives");
  if (exists(join(adjacent, PI_NATIVES_VERSION))) return adjacent;
  const resources = join(execDir, "..", "Resources", "natives");
  if (exists(join(resources, PI_NATIVES_VERSION))) return resources;
  return adjacent;
}

/**
 * 钉住 loader 的搜索根：`<可执行文件目录>/natives`（macOS .app 为
 * `Contents/Resources/natives`，见 resolveNativesDir）。已显式设置的
 * `PI_NATIVES_DIR`（环境变量 / 测试注入）原样尊重。返回生效目录。
 */
export function pinNativesDir(env: NodeJS.ProcessEnv = process.env): string {
  const existing = env.PI_NATIVES_DIR;
  if (existing !== undefined && existing !== "") return existing;
  const dir = resolveNativesDir(dirname(process.execPath));
  env.PI_NATIVES_DIR = dir;
  return dir;
}

/** 进程级配置（openPianoHarness 调一次）：按需语法的下载目录（可写）。 */
export function configureNatives(options: { readonly grammarDir?: string } = {}): void {
  if (options.grammarDir !== undefined) grammarDir = options.grammarDir;
  // 已装载则立即改写语法目录；未装载则装载后由 loadNatives 应用
  natives?.__ompSetGrammarDir(grammarDir ?? join(pinNativesDir(), "grammars"));
}

/** 装载状态（selfcheck / 诊断用）。 */
export function nativesStatus(): NativesStatus {
  return status;
}

/**
 * 装载原生能力库（幂等、并发安全）。成功返回句柄；失败返回 `undefined` 并把原因
 * 记进 nativesStatus()——调用方据此让 native 工具如实报「不可用」。
 */
export function loadNatives(): Promise<Natives | undefined> {
  if (natives !== undefined) return Promise.resolve(natives);
  if (loading !== undefined) return loading;
  status = { state: "loading" };
  loading = (async () => {
    const nativesDir = pinNativesDir();
    try {
      const mod = await import("@oh-my-pi/pi-natives");
      const reported = mod.__piNativesBuildVersion();
      if (reported !== PI_NATIVES_VERSION) {
        throw new Error(`addon 版本戳 ${reported} ≠ 期望 ${PI_NATIVES_VERSION}`);
      }
      const dir = grammarDir ?? join(nativesDir, "grammars");
      mod.__ompSetGrammarDir(dir);
      natives = mod;
      status = { state: "ready", version: reported, nativesDir, grammarDir: dir };
      return mod;
    } catch (error) {
      status = { state: "failed", error: error instanceof Error ? error.message : String(error) };
      return undefined;
    }
  })();
  return loading;
}

/** 要求句柄：不可用时抛出模型可读的错误（工具 execute 里直接 throw → durable 记为错误结果）。 */
export function requireNatives(): Promise<Natives> {
  return loadNatives().then((loaded) => {
    if (loaded === undefined) {
      const current = nativesStatus();
      throw new Error(
        `原生能力库不可用：${current.state === "failed" ? current.error : "尚未装载"}。grep/glob/ast_* 与持久 shell 依赖 @oh-my-pi/pi-natives（${PI_NATIVES_VERSION}）。`,
      );
    }
    return loaded;
  });
}

/** 测试专用：清空进程级缓存（bun test 同进程多文件共享模块状态）。 */
export function resetNativesForTest(): void {
  status = { state: "unloaded" };
  natives = undefined;
  loading = undefined;
}

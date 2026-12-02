// 第三方插件作者 SDK（M7-c）。architecture.md §15.6：插件 = 不可信 JS，跑在独立
// harness-plugin-host 子进程；插件函数经稳定 SDK 暴露，核心经 RPC 调用，对 agent loop
// 形如本地 async 调用（engine:plugin.callPlugin）。
//
// 插件契约（宿主强制）：
//   - 入口是 ES module（manifest.entry，缺省 index.js），只接受 JavaScript 源码；
//   - 命名导出函数 = 可调用面（ready 帧只上报 function；default/常量不上报）；
//   - 可 import 的模块只有 engine:fs / engine:runtime（全部是回到核心的能力 RPC，
//     宿主进程自身没有 fs/net/process/timers；manifest.permissions 决定放行面）；
//   - 参数/返回值跨边界按 JSON 序列化（JSON.stringify/parse 语义：undefined → null，
//     不可序列化值（function/symbol/循环引用）会失败）；函数可 async（宿主泵微任务）；
//   - 无全局 eval / 无本地相对 import / 无字节码入口（不可信代码禁止 JS_ReadObject）。
//
// 工具桥（business/plugins.ts loadPluginTools）把一个导出函数变成一个模型可调用的
// tool：execute 收到 tool 参数对象，原样作为唯一的插件函数参数（`[args]`）下发。
// 因此插件工具函数推荐签名 `(args: Record<string, unknown>) => unknown | Promise<unknown>`。
// manifest 可用 `tools: { <functionName>: { description, input_schema } }` 提供工具元数据
// （description / 参数 schema），缺省为通用 object schema。
import type { ToolSchema } from "./tools.js";

/** manifest.tools 的条目：按导出函数名索引的工具元数据。 */
export interface PluginToolMetadata {
  /** 模型可见的工具描述（缺省自动生成）。 */
  description?: string;
  /** 模型可见的参数 schema（缺省 `{type:"object", properties:{}}`）。 */
  input_schema?: ToolSchema;
}

/** plugin.json（manifest）形状。权限/配额由核心解析并强制执行（本类型仅作者提示）。 */
export interface PluginManifest {
  id: string;
  version?: string;
  /** 入口源码（相对 manifest 目录；缺省 index.js；不得为 .qbc）。 */
  entry?: string;
  permissions?: {
    /** 允许访问的路径前缀（相对 manifest 目录归一为绝对路径）。 */
    fs?: string[];
    /** 允许访问的域名（含子域；精确匹配）。 */
    net?: string[];
    /** 允许的 engine:* 能力（精确名或 `engine:fs.*` 尾缀通配）。 */
    capabilities?: string[];
  };
  quotas?: {
    /** 宿主 JS 堆上限（8..4096 MB；缺省 128）。 */
    memoryMB?: number;
    /** 单次执行片墙钟上限（50..3600000 ms；缺省 30000）。 */
    wallMs?: number;
  };
  /** 工具元数据（loadPluginTools 消费；键 = 导出函数名）。 */
  tools?: Record<string, PluginToolMetadata>;
}

/**
 * 插件导出函数面。参数在 JS→JSON→JS 往返后为普通 JSON 值；`any` 在此交叉边界是
 * 刻意的（作者可自行收窄具体签名）。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PluginFunction = (...args: any[]) => unknown;

/** 插件模块形状：命名导出函数表（`export function foo(args) {...}`）。 */
export type PluginModule = Record<string, PluginFunction>;

/**
 * 可选的身份 helper：`export default` 或命名导出均可，宿主只认命名导出。用于让插件
 * 源码显式表达契约并获类型检查（运行期原样返回入参，无副作用）。
 */
export function definePlugin<M extends PluginModule>(plugin: M): M {
  return plugin;
}

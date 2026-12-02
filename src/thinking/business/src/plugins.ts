// 插件工具桥（M7-c）：把第三方插件导出的函数注册成本会话的 Tool（agent loop 的
// allTools()/dispatch 直接可见）。机制在 engine:plugin（C++ PluginManager：子进程隔离
// + 能力 RPC + manifest 权限 + 崩溃遏制）；本文件是业务策略：
//   - manifest 由 engine:fs 读取（tools 元数据 → description / input_schema）；
//   - 导出函数名由 ready 帧上报（engine:plugin.pluginExports，仅 function 类型）；
//   - 每个导出函数 defineTool：execute → engine:plugin.callPlugin(id, fn, [args])；
//     参数/结果按 JSON 过边界（结果 string 原样，其余 JSON.stringify 给模型）。
// 工具命名：缺省 `<pluginId>__<function>`，净化为模型 wire 允许的 [A-Za-z0-9_-]（≤64）。
// Anthropic/OpenAI 的 function name 均不允许 '.'，故不用点号分隔；调用方可用
// options.nameFor 自定义（如无约束的本地 wire）。
import * as fs from "engine:fs";
import * as plugin from "engine:plugin";
import { defineTool } from "./tools.js";
import type { ToolResult, ToolSchema } from "./tools.js";
import type { PluginToolMetadata } from "./plugin-sdk.js";

/** loadPluginTools 选项。 */
export interface LoadPluginToolsOptions {
  /** 自定义工具名（缺省 `<pluginId>__<function>` 并净化为 wire 安全字符集）。 */
  nameFor?: (pluginId: string, functionName: string) => string;
}

/** 单个 manifest 的装载结果。 */
export interface LoadedPluginTools {
  /** 插件 id（manifest.id / ready 后的引擎 id）。 */
  id: string;
  /** 已注册为 tool 的模型可见名（顺序 = 导出序）。 */
  tools: string[];
  /** 插件上报的导出函数名（含被过滤的 `_` 前缀/user 私有导出）。 */
  exports: string[];
}

const WIRE_NAME_INVALID = /[^A-Za-z0-9_-]/g;
const MAX_TOOL_NAME = 64;

// 模型 wire 安全名（Anthropic/OpenAI function name：^[a-zA-Z0-9_-]{1,64}$）。
function sanitizeToolName(name: string): string {
  const cleaned = name.replace(WIRE_NAME_INVALID, "_").slice(0, MAX_TOOL_NAME);
  return cleaned === "" ? "plugin_tool" : cleaned;
}

function defaultToolName(pluginId: string, functionName: string): string {
  return sanitizeToolName(pluginId + "__" + functionName);
}

interface ManifestShape {
  id?: unknown;
  tools?: unknown;
}

// 读 manifest 元数据（id + tools）。manifest 不可读/非 JSON → 抛可捕获异常（在 spawn
// 之前失败，不留下孤儿宿主进程）。
function readManifestMetadata(manifestPath: string): {
  id: string;
  tools: Record<string, PluginToolMetadata>;
} {
  const parsed = JSON.parse(fs.read_file(manifestPath)) as ManifestShape;
  const id = typeof parsed.id === "string" ? parsed.id : "";
  const tools: Record<string, PluginToolMetadata> = {};
  if (parsed.tools !== null && typeof parsed.tools === "object" && !Array.isArray(parsed.tools)) {
    for (const [name, raw] of Object.entries(parsed.tools as Record<string, unknown>)) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
      const spec = raw as { description?: unknown; input_schema?: unknown };
      const schema =
        spec.input_schema !== null && typeof spec.input_schema === "object" &&
        !Array.isArray(spec.input_schema)
          ? (spec.input_schema as ToolSchema)
          : undefined;
      tools[name] = {
        description: typeof spec.description === "string" ? spec.description : undefined,
        input_schema: schema,
      };
    }
  }
  return { id, tools };
}

// 插件返回值 → 模型可见文本：string 原样（插件可直接返回渲染好的文本），其余 JSON。
function renderPluginResult(value: unknown): string {
  if (typeof value === "string") return value;
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text;
}

/**
 * 加载一组插件 manifest，并把每个导出函数注册为工具（同名工具按 defineTool 语义覆盖）。
 * 同步（loadPlugin 等待 ready；工具注册是纯内存操作）；插件函数的执行仍异步。
 * 任一 manifest 失败 → 回滚该插件已加载的宿主并抛出可捕获异常。
 */
export function loadPluginTools(
  manifestPaths: string[],
  options: LoadPluginToolsOptions = {},
): LoadedPluginTools[] {
  const nameFor = options.nameFor ?? defaultToolName;
  const loaded: LoadedPluginTools[] = [];
  for (const manifestPath of manifestPaths) {
    const metadata = readManifestMetadata(manifestPath);
    const id = plugin.loadPlugin(manifestPath);
    try {
      const exports = plugin.pluginExports(id);
      const toolNames: string[] = [];
      for (const functionName of exports) {
        // `default` 不是命名导出；`_` 前缀视为插件私有（不暴露给模型）。
        if (functionName === "default" || functionName.startsWith("_")) continue;
        const spec = metadata.tools[functionName] ?? {};
        const toolName = nameFor(id, functionName);
        defineTool({
          name: toolName,
          description:
            spec.description ??
            "Plugin " + id + " function " + functionName +
              " (arguments are passed to the plugin as one JSON object).",
          input_schema: spec.input_schema ?? { type: "object", properties: {} },
          // 插件副作用不可知：按非只读、parallel 声明（DAG 可并发，宿主侧串行由
          // PluginManager 的 per-plugin 调用锁保证）。
          execute: async (args: unknown): Promise<ToolResult> => {
            try {
              const value = await plugin.callPlugin(id, functionName, [
                args === undefined ? {} : args,
              ]);
              return {
                output: renderPluginResult(value),
                details: { plugin: id, function: functionName },
              };
            } catch (e) {
              return { output: String(e), isError: true };
            }
          },
        });
        toolNames.push(toolName);
      }
      loaded.push({ id, tools: toolNames, exports });
    } catch (e) {
      plugin.unloadPlugin(id);  // 注册失败不留下孤儿宿主（已注册的工具无法撤销）
      throw e;
    }
  }
  return loaded;
}

/**
 * 官方 CLI 的内置扩展集，用公开的 SDK 工厂重建。
 *
 * `pi` 的 CLI 把 `llama.cpp`、`codemode`、`tool-search`、`mcp` 四条排在资源
 * 装载器的工厂列表最前（`dist/extensions/index.js`）。SDK 嵌入方拿不到这份
 * 列表，所以这里是对齐点：漂移门禁读安装物里 CLI 的列表，列表一变测试就红，
 * SDK 升级不会悄悄漏掉某个内置。
 *
 * 其中两条刻意不复刻，并各自登记，而不是假装列表已经完整：
 * - `llama.cpp`：工厂没有从包根导出，SDK 宿主没有公开途径注册它
 *   （KNOWN_UNEXPORTED_BUILTINS）。
 * - `codemode`：需要 QuickJS worker 与 wasm 的打包 seam，pi 只在自家 CLI
 *   里打包；第三方 SDK / Bun 单文件宿主没有这条路径，上游 1.7.0 仍未导出
 *   `setEmbeddedQuickJSWasmPath`，worker specifier 还指向 npm 包不发布的
 *   `src/extensions/codemode/worker.ts`。同类宿主同样不加载，Steer 也不支持
 *   （KNOWN_UNPACKAGED_BUILTINS，见 docs/pi-harness-decisions.md §2.6）。
 */

import {
  createMcpExtension,
  createToolSearchExtension,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";

/** 本发行版能用导出工厂复现的内置扩展。 */
export const OFFICIAL_BUILTIN_NAMES = ["tool-search", "mcp"] as const;

/** CLI 有、但公开 API 还提供不了的内置扩展。 */
export const KNOWN_UNEXPORTED_BUILTINS = ["llama.cpp"] as const;

/**
 * CLI 有、但第三方宿主没有打包 seam 的内置扩展：不注册、不声明。
 * 用户配置里出现 `+codemode` 时由会话的工具装载静默忽略。
 */
export const KNOWN_UNPACKAGED_BUILTINS = ["codemode"] as const;

/**
 * `builtin: true` 是承重字段：它换来与 CLI 相同的 `-builtin:<name>`、
 * `--no-extensions`、包替换与项目信任排序。普通 inline 工厂会绕开这一切。
 */
export const OFFICIAL_BUILTIN_EXTENSIONS: InlineExtension[] = [
  {
    name: "tool-search",
    factory: createToolSearchExtension(),
    replaceable: true,
    builtin: true,
  },
  {
    name: "mcp",
    factory: createMcpExtension(),
    replaceable: true,
    builtin: true,
  },
];

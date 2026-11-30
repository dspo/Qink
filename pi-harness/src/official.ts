/**
 * 官方 CLI 的内置扩展集，用公开的 SDK 工厂重建。
 *
 * `pi` 的 CLI 把 `llama.cpp`、`codemode`、`tool-search`、`mcp` 四条排在资源
 * 装载器的工厂列表最前（`dist/extensions/index.js`）。SDK 嵌入方拿不到这份
 * 列表，所以这里是对齐点：漂移门禁读安装物里 CLI 的列表，列表一变测试就红，
 * SDK 升级不会悄悄漏掉某个内置。
 *
 * `llama.cpp` 是已知缺口：它的工厂没有从包根导出，SDK 宿主没有公开途径
 * 注册它。漂移门禁把它显式登记进 KNOWN_UNEXPORTED_BUILTINS，而不是假装
 * 列表已经完整。
 */

import {
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";

/** 本发行版能用导出工厂复现的内置扩展。 */
export const OFFICIAL_BUILTIN_NAMES = ["codemode", "tool-search", "mcp"] as const;

/** CLI 有、但公开 API 还提供不了的内置扩展。 */
export const KNOWN_UNEXPORTED_BUILTINS = ["llama.cpp"] as const;

/**
 * `builtin: true` 是承重字段：它换来与 CLI 相同的 `-builtin:<name>`、
 * `--no-extensions`、包替换与项目信任排序。普通 inline 工厂会绕开这一切。
 */
export const OFFICIAL_BUILTIN_EXTENSIONS: InlineExtension[] = [
  {
    name: "codemode",
    factory: createCodemodeExtension(),
    replaceable: true,
    builtin: true,
  },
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

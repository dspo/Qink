// quickidea 子应用 manifest（正式版）：Steer 宿主子应用，QML 原生 Sheet 承载；
// 一项目/工作树一 Sheet、可多开；后端 sidecar 由 QuickIdea 应用层单进程多
// window 管理，宿主只当 native 应用（协议不进宿主核心）。
import type { SubAppManifest } from "@steer/protocol";

const primaryModifier = process.platform === "darwin" ? "Meta" : "Ctrl";
const primaryShortcut = (suffix: string) => `${primaryModifier}+${suffix}`;
const defaultCompletionShortcut = primaryShortcut("Space");

export default {
  schemaVersion: 1,
  id: "quickidea",
  version: "0.1.0",
  surfaces: [
    {
      kind: "quickidea",
      hosting: "qml",
      restore: "auto",
      // 关闭/归档/退出前 flush 全部在途自动保存（无保存确认），宽限 2s。
      termination: "graceful",
      graceMs: 2000,
      title: "QuickIdea",
      glyph: "braces",
    },
  ],
  // sidecar 协议由 QuickIdea 应用层单进程多 window 管理；不走 qink-plugin-shell。
  runtime: { type: "native" },
  capabilities: [],
  settings: {
    sections: [
      {
        id: "quickidea",
        title: "QuickIdea",
        fields: [
          {
            key: "editorFontSize",
            type: "number",
            label: "编辑器字号",
            description: "代码编辑区字体像素大小（8–48）",
            default: 13,
            min: 8,
            max: 48,
          },
          {
            key: "editorLineHeight",
            type: "number",
            label: "编辑器行高",
            description: "行高倍率（1.0–3.0）",
            default: 1.55,
            min: 1,
            max: 3,
          },
          {
            key: "gutterVisible",
            type: "boolean",
            label: "显示行号栏",
            default: true,
          },
          {
            key: "inlayHintsEnabled",
            type: "boolean",
            label: "Inlay hints",
            default: true,
          },
          {
            key: "gitAutoRefresh",
            type: "boolean",
            label: "Git 自动刷新",
            default: true,
          },
          {
            key: "gitStashIncludeUntracked",
            type: "boolean",
            label: "Stash 包含未跟踪文件",
            default: true,
          },
          {
            key: "searchDefaultCaseSensitive",
            type: "boolean",
            label: "搜索默认区分大小写",
            default: false,
          },
          {
            key: "searchDefaultRegex",
            type: "boolean",
            label: "搜索默认正则",
            default: false,
          },
          {
            key: "searchDefaultWholeWord",
            type: "boolean",
            label: "搜索默认全词匹配",
            default: false,
          },
          {
            key: "binding.completion.manual",
            type: "string",
            label: "快捷键：手动补全",
            description: "留空可禁用该命令",
            default: defaultCompletionShortcut,
          },
          {
            key: "binding.hover",
            type: "string",
            label: "快捷键：悬浮提示",
            default: "F1",
          },
          {
            key: "binding.goto.definition",
            type: "string",
            label: "快捷键：跳转定义",
            default: "F12",
          },
          {
            key: "binding.goto.declaration",
            type: "string",
            label: "快捷键：跳转声明",
            default: primaryShortcut("F12"),
          },
          {
            key: "binding.goto.implementation",
            type: "string",
            label: "快捷键：跳转实现",
            default: primaryShortcut("Shift+F12"),
          },
          {
            key: "binding.references",
            type: "string",
            label: "快捷键：查找引用",
            default: "Shift+F12",
          },
          {
            key: "binding.symbols.workspace",
            type: "string",
            label: "快捷键：工作区符号",
            default: primaryShortcut("T"),
          },
          {
            key: "binding.symbols.document",
            type: "string",
            label: "快捷键：文档符号",
            default: primaryShortcut("Shift+O"),
          },
          {
            key: "binding.hierarchy.call",
            type: "string",
            label: "快捷键：调用层级",
            default: primaryShortcut("Shift+H"),
          },
          {
            key: "binding.hierarchy.type",
            type: "string",
            label: "快捷键：类型层级",
            default: primaryShortcut("Shift+T"),
          },
          {
            key: "binding.codeActions",
            type: "string",
            label: "快捷键：代码操作",
            default: primaryShortcut("."),
          },
          {
            key: "binding.rename",
            type: "string",
            label: "快捷键：重命名符号",
            default: "Shift+F6",
          },
          {
            key: "binding.format",
            type: "string",
            label: "快捷键：格式化文档",
            default: "Shift+Alt+F",
          },
          {
            key: "binding.inlay.toggle",
            type: "string",
            label: "快捷键：切换 inlay hints",
            default: "Shift+Alt+I",
          },
          {
            key: "binding.inline.manual",
            type: "string",
            label: "快捷键：手动 inline completion",
            default: "Alt+\\",
          },
          {
            key: "binding.search.files",
            type: "string",
            label: "快捷键：查找文件",
            default: primaryShortcut("N"),
          },
          {
            key: "binding.search.symbols",
            type: "string",
            label: "快捷键：查找符号",
            default: primaryShortcut("Shift+N"),
          },
          {
            key: "binding.search.recent",
            type: "string",
            label: "快捷键：最近文件",
            default: primaryShortcut("E"),
          },
        ],
      },
    ],
  },
} satisfies SubAppManifest;

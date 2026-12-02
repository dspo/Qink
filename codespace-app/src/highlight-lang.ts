/**
 * 扩展名/文件名 → shiki 语言名的纯映射。语言集与 highlight.ts 的
 * HIGHLIGHT_LANG_IMPORTS 一一对应；不在表里的落普通 <pre>。bun test 直接测。
 */
import { baseName } from "./tree";
import { fileExtension } from "./preview";

const EXTENSION_LANG: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  json5: "json",
  md: "markdown",
  markdown: "markdown",
  py: "python",
  pyi: "python",
  rs: "rust",
  go: "go",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  css: "css",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  sql: "sql",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  diff: "diff",
  patch: "diff",
};

/** 无扩展名但名字确定的文件 */
const FILENAME_LANG: Record<string, string> = {
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
};

/** 路径 → 已装 grammar 的语言名；未命中返回 null（普通 <pre>） */
export function languageForPath(path: string): string | null {
  const byName = FILENAME_LANG[baseName(path).toLowerCase()];
  if (byName) return byName;
  return EXTENSION_LANG[fileExtension(path)] ?? null;
}

/**
 * 文件类型 → 图标形状键 + 配色的纯映射。Tree.tsx renders the key through
 * the shared @steer/icons registry. Colors are community-conventional
 * fixed values (material-icon-theme convention, clean-room — no assets
 * copied): file-type brand identity is domain color, deliberately outside
 * the Zu palette; color null = currentColor (follows text color / theme).
 *
 * 规则：目录恒 folder；符号链接按名取型；特殊整名
 * 优先（.gitignore / CMakeLists.txt / package-lock.json / bun.lock 等）；
 * 否则取扩展名最后一段（tsconfig.base.json → json），大小写不敏感；
 * 未知回默认 file。bun test 直接测。
 */

export interface FileIconSpec {
  /** 形状键：Tree.tsx 的语义字形分派（KEY_GLYPH） */
  key: string;
  /** 定值配色；null = currentColor（跟随文本色 / 主题） */
  color: string | null;
}

const DEFAULT_ICON: FileIconSpec = { key: "file", color: null };
const FOLDER_ICON: FileIconSpec = { key: "folder", color: null };

/** 特殊整名（小写对账）：整名优先于扩展名 */
const SPECIAL_NAMES: Readonly<Record<string, FileIconSpec>> = {
  ".gitignore": { key: "git", color: "#f05133" },
  ".gitattributes": { key: "git", color: "#f05133" },
  ".gitmodules": { key: "git", color: "#f05133" },
  "cmakelists.txt": { key: "config", color: "#6d8086" },
  makefile: { key: "config", color: "#6d8086" },
  dockerfile: { key: "config", color: "#0db7ed" },
  "package-lock.json": { key: "lock", color: "#cbcb41" },
  "bun.lock": { key: "lock", color: "#cbcb41" },
  "yarn.lock": { key: "lock", color: "#cbcb41" },
  "pnpm-lock.yaml": { key: "lock", color: "#cbcb41" },
  ".env": { key: "config", color: "#faf743" },
  ".editorconfig": { key: "config", color: "#6d8086" },
  ".npmrc": { key: "config", color: "#cb3837" },
  license: { key: "text", color: "#cbcb41" },
};

/** 扩展名（最后一段，小写）→ 形状键 + conventional 配色 */
const EXTENSIONS: Readonly<Record<string, FileIconSpec>> = {
  // 代码尖括号
  ts: { key: "code", color: "#3178c6" },
  mts: { key: "code", color: "#3178c6" },
  cts: { key: "code", color: "#3178c6" },
  tsx: { key: "code", color: "#3178c6" },
  cpp: { key: "code", color: "#5c6bc0" },
  cc: { key: "code", color: "#5c6bc0" },
  cxx: { key: "code", color: "#5c6bc0" },
  hpp: { key: "code", color: "#5c6bc0" },
  hh: { key: "code", color: "#5c6bc0" },
  hxx: { key: "code", color: "#5c6bc0" },
  h: { key: "code", color: "#5c6bc0" },
  c: { key: "code", color: "#0277bd" },
  rs: { key: "code", color: "#ff7043" },
  go: { key: "code", color: "#00add8" },
  py: { key: "code", color: "#3572a5" },
  java: { key: "code", color: "#cc3e44" },
  kt: { key: "code", color: "#7f52ff" },
  swift: { key: "code", color: "#f05138" },
  rb: { key: "code", color: "#cc342d" },
  php: { key: "code", color: "#777bb3" },
  lua: { key: "code", color: "#000080" },
  // 花括号（JS 系 / 数据对象）
  js: { key: "braces", color: "#cbcb41" },
  mjs: { key: "braces", color: "#cbcb41" },
  cjs: { key: "braces", color: "#cbcb41" },
  jsx: { key: "braces", color: "#cbcb41" },
  json: { key: "braces", color: "#cbcb41" },
  jsonc: { key: "braces", color: "#cbcb41" },
  map: { key: "braces", color: "#cbcb41" },
  // Q 记号（Qt Quick）
  qml: { key: "qml", color: "#43a047" },
  qmltypes: { key: "qml", color: "#43a047" },
  qrc: { key: "qml", color: "#43a047" },
  pro: { key: "qml", color: "#43a047" },
  pri: { key: "qml", color: "#43a047" },
  // </> 标记
  html: { key: "markup", color: "#e44d26" },
  htm: { key: "markup", color: "#e44d26" },
  xml: { key: "markup", color: "#e37933" },
  svg: { key: "markup", color: "#ffb300" },
  vue: { key: "markup", color: "#41b883" },
  // # 记号（样式选择器）
  css: { key: "hash", color: "#7e57c2" },
  scss: { key: "hash", color: "#ec407a" },
  sass: { key: "hash", color: "#ec407a" },
  less: { key: "hash", color: "#563d7c" },
  // yaml 列表
  yaml: { key: "yaml", color: "#ef5350" },
  yml: { key: "yaml", color: "#ef5350" },
  // 文本行
  md: { key: "text", color: "#519aba" },
  markdown: { key: "text", color: "#519aba" },
  txt: { key: "text", color: null },
  log: { key: "text", color: null },
  rst: { key: "text", color: null },
  // 配置滑杆
  toml: { key: "config", color: "#6d8086" },
  ini: { key: "config", color: "#6d8086" },
  cfg: { key: "config", color: "#6d8086" },
  conf: { key: "config", color: "#6d8086" },
  cmake: { key: "config", color: "#6d8086" },
  // 挂锁
  lock: { key: "lock", color: "#cbcb41" },
  pem: { key: "lock", color: "#f9a825" },
  key: { key: "lock", color: "#f9a825" },
  crt: { key: "lock", color: "#f9a825" },
  // 终端
  sh: { key: "terminal", color: "#89e051" },
  bash: { key: "terminal", color: "#89e051" },
  zsh: { key: "terminal", color: "#89e051" },
  fish: { key: "terminal", color: "#89e051" },
  bat: { key: "terminal", color: "#89e051" },
  ps1: { key: "terminal", color: "#4273ca" },
  // 相框山形
  png: { key: "image", color: "#26a69a" },
  jpg: { key: "image", color: "#26a69a" },
  jpeg: { key: "image", color: "#26a69a" },
  gif: { key: "image", color: "#26a69a" },
  webp: { key: "image", color: "#26a69a" },
  bmp: { key: "image", color: "#26a69a" },
  ico: { key: "image", color: "#26a69a" },
};

/**
 * 文件名 + 条目类型 → 图标规格。kind 与 FsEntry.kind 同域；
 * symlink 按名取型（Tree 另画右下角箭头），dir 恒 folder。
 */
export function fileIconFor(name: string, kind: "dir" | "file" | "symlink"): FileIconSpec {
  if (kind === "dir") return FOLDER_ICON;
  const lower = name.toLowerCase();
  const special = SPECIAL_NAMES[lower];
  if (special) return special;
  const dot = lower.lastIndexOf(".");
  if (dot > 0 && dot < lower.length - 1) {
    const byExt = EXTENSIONS[lower.slice(dot + 1)];
    if (byExt) return byExt;
  }
  return DEFAULT_ICON;
}

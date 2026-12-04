/**
 * 平台探测（环境探针叶子模块）：不依赖组件与 store，bridge 与 UI 都可引用。
 * 从 ui/input.tsx 抽出——链接打开语义（bridge/open-link）也要判主修饰键，
 * 不能为拿一个探针把整个输入组件拉进 bridge 的模块图。
 */

/** 主修饰键是否 mac（⌘）：决定 mod 取 metaKey 还是 ctrlKey。 */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform ?? "");
}

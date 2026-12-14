/**
 * 对话链接的打开语义（issue_3）：单击进集成浏览器（宿主 WebSheet，每链接
 * 新页签，不丢正在看的页）；主修饰键（macOS ⌘ / Linux·Windows Ctrl）进系统
 * 默认浏览器；非 http(s) 的安全 scheme（mailto: 等）直接交系统默认处理。
 * 危险 scheme（javascript:/data:/vbscript:/file:/blob:）与解析不出 scheme 的
 * 引用（相对路径/纯锚点）直接拒绝——不导航、不上报。
 *
 * 通道复用 Q37 外壳桥（shell.ts，宿主 ShellBridge）：integrated =
 * openBrowserSheet（ShellStore.openBrowserWithUrl 每次铸新页签），system =
 * openExternal（QDesktopServices）。不造新命令体系——zu.ts 是页面→harness
 * 的 RPC 面，开页签/开系统浏览器是外壳动作，归外壳通道。
 *
 * 页面侧判别是第一道闸（危险 scheme 不出页面），宿主 ShellBridge 的 scheme
 * 白名单是终审（isAllowedExternalUrl / isAllowedSheetUrl）——两道都收口，
 * 与 Markdown 管线的消毒纪律同向：模型可控的 URL 永远过白名单。
 */
import { isMacPlatform } from "../ui/platform";
import { openBrowserSheet, openExternal } from "./shell";

/** 链接的目标浏览器：集成（宿主 WebEngine 页签）/ 系统默认 */
export type LinkTarget = "integrated" | "system";

/** 判别只用得到主修饰键两位（markdown 的 Modifiers 结构兼容） */
export interface LinkPressModifiers {
  control: boolean;
  meta: boolean;
}

/**
 * 直接拒绝的 scheme：javascript:/vbscript: 是脚本执行，data:/blob: 是内联
 * 载荷，file: 是本地文件暴露（外链白名单不含它；工作区文件走 visualize 卡的
 * openFileInBrowser 显式入口，不走对话链接）。
 */
const DENIED_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:"]);

/**
 * 判别链接去向；null = 拒绝（不导航、不上报）。
 *
 * scheme 用 WHATWG URL 解析取（不是手写前缀匹配）：解析器会剥掉 scheme 里
 * 混入的 tab/换行（`java\tscript:` 这类混淆照拒），大小写归一；解析不出
 * 绝对 URL 的（相对路径、`#锚点`、空串）没有可判的 scheme，一律拒绝。
 */
export function resolveLinkTarget(
  url: string,
  modifiers: LinkPressModifiers,
  isMac: boolean,
): LinkTarget | null {
  const trimmed = url.trim();
  if (trimmed === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.toLowerCase();
  if (DENIED_SCHEMES.has(scheme)) return null;
  if (scheme === "http:" || scheme === "https:") {
    const primary = isMac ? modifiers.meta : modifiers.control;
    return primary ? "system" : "integrated";
  }
  // mailto: 等其余 scheme：归 system。注意这只是页面侧第一道闸——非拒绝集
  // scheme 归 system 后仍受宿主 ShellBridge 白名单终审（当前放
  // http/https/mailto/tel/sms，tel/sms 系用户拍板扩入，2026-12-04；见
  // src/backend/ShellBridge.cpp 的 isAllowedExternalUrl），其余 scheme 实际
  // 被终审静默拒绝（qWarning），不会真的打开。扩宿主白名单属安全面变更，
  // 须另行拍板，这里不放宽。
  return "system";
}

/**
 * 打开一条对话链接：判别后分发给外壳通道。拒绝时静默返回——危险引用
 * 不值得一条日志轰炸（每次点击都可能触发），也不给任何导航机会。
 * 判别与分发同口径用 trimmed url，不带首尾空白进通道。
 */
export async function openLink(url: string, modifiers: LinkPressModifiers): Promise<void> {
  const trimmed = url.trim();
  const target = resolveLinkTarget(trimmed, modifiers, isMacPlatform());
  if (target === null) return;
  if (target === "integrated") {
    await openBrowserSheet(trimmed);
    return;
  }
  await openExternal(trimmed);
}

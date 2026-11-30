/**
 * 同名工具优先级修正（搬自  的 pi/services.ts:77-85）。
 *
 * pi 1.5.0 按扩展装载顺序解析工具名：同名先注册者赢（`ExtensionRunner`
 * 对每个名字保留第一个）。扩展文件先于 inline 工厂装载，所以 `~/.pi` 里
 * 一个注册了同名工具的包会赢过宿主。宿主把部分工具名绑到界面（dispatch，
 * 以及后续的 ask/todos 等），因此把宿主 inline 扩展整体前移、保持相对序。
 *
 * 这是实证出来的结论，不是猜的：`precedence.test.ts` 用真资源装载器 + 真
 * 会话各注册一个同名工具，断言会话看到的是宿主那份。
 */

import type { Extension, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";

/** inline 工厂的路径形态：`<inline:name>` 或 `<inline:N>`。 */
export const HOST_INLINE_PATH = "<inline:";

/**
 * 把 `<inline:` 开头的宿主扩展整体移到列表最前，其余保持原相对序。
 * 没有宿主扩展时原样返回。
 */
export function hostExtensionsFirst(result: LoadExtensionsResult): LoadExtensionsResult {
  const host: Extension[] = [];
  const rest: Extension[] = [];
  for (const extension of result.extensions) {
    (extension.path.startsWith(HOST_INLINE_PATH) ? host : rest).push(extension);
  }
  if (host.length === 0) return result;
  return { ...result, extensions: [...host, ...rest] };
}

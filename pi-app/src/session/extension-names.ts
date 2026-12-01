/**
 * 扩展路径的显示名（issue #12）：启动清单与横幅明细只画人能读的名字，
 * Pi 的内部路径形态不外泄。
 *
 * 线上 extensions 是 Pi 资源装载器给的 extension.path，三种形态：
 * - `builtin:codemode`：随包内置的扩展，去掉命名空间前缀；
 * - `<inline:zu:visualize>`：宿主 inline 工厂，取最后一段名字；
 * - `<inline:N>`：Pi 按装载序号铸造的匿名路径（N 是数字），没有可读名字，
 *   过滤掉——它只是占位，不是给用户看的清单项；
 * - 其余是扩展文件路径，取 basename（Windows 分隔符一并认）。
 *
 * 纯函数（不读 store、不碰 DOM）：history-loading 的启动清单与
 * session-banner 的扩展明细共用同一份归一规则。
 */

/** 匿名的 inline 工厂：`<inline:N>`（整段只有数字，Pi 按装载序号铸造） */
const ANONYMOUS_INLINE = /^<inline:\d+>$/;

/** 一条扩展路径 → 显示名；匿名 inline 没有可读名字，返回 null */
export function extensionLabel(path: string): string | null {
  const value = path.trim();
  if (!value) return null;
  if (ANONYMOUS_INLINE.test(value)) return null;
  const inline = /^<inline:(.+)>$/.exec(value);
  if (inline) {
    const name = inline[1]
      .split(":")
      .map((part) => part.trim())
      .filter(Boolean)
      .pop();
    return name ?? null;
  }
  if (value.startsWith("builtin:")) {
    const name = value.slice("builtin:".length).trim();
    return name || null;
  }
  // 普通文件路径取 basename；两种分隔符都认（Linux 上也可能收到 Windows 路径）
  return value.split(/[\\/]/).filter(Boolean).pop() ?? null;
}

/** 一批扩展路径 → 可读名单（保持顺序，匿名占位被滤掉） */
export function extensionLabels(paths: readonly string[]): string[] {
  const labels: string[] = [];
  for (const path of paths) {
    const label = extensionLabel(path);
    if (label) labels.push(label);
  }
  return labels;
}

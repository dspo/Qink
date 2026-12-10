// ELF 自包含审计（mac 前端 macho.auditBundle 的 Linux 对应物，范围收窄到本
// 打包器关心的两件事：Qt 依赖全部落在随包 /app/lib、RUNPATH 无构建机绝对路径
// 泄漏）。系统库（glibc/libX11 等）由 flatpak runtime 提供，不在审计面。
// 解析是纯函数（readelf 输出进、结构出），管线负责调 readelf 与落判。

export interface ElfAudit {
  /** 引用了但 /app/lib 缺失的 soname（fail 即拒绝出包）。 */
  missing: string[];
  /** RUNPATH/RPATH 里指向构建机的绝对路径条目。 */
  leakedRunpaths: string[];
}

/** readelf -d 输出 → (NEEDED soname[], RUNPATH/RPATH entries[])。 */
export function parseElfDynamic(readelfOutput: string): { needed: string[]; runpaths: string[] } {
  const needed: string[] = [];
  const runpaths: string[] = [];
  for (const line of readelfOutput.split("\n")) {
    const n = /\(NEEDED\)\s+Shared library:\s+\[(.+?)\]/.exec(line);
    if (n) needed.push(n[1]!);
    const r = /\((?:RUN|R)PATH\)\s+Library runpath:\s+\[(.+?)\]/.exec(line);
    if (r) runpaths.push(...r[1]!.split(":").filter(Boolean));
  }
  return { needed, runpaths };
}

/**
 * 自包含判定（纯函数，exists 可注入供单测）：
 *   - 随包面 = /app/lib 里的 soname；Qt 家族（libQt6*）必须全部在场，
 *     非 Qt soname 视为 runtime 供给（glibc/X 栈/ssl 等）不计；
 *   - RUNPATH 绝对路径（/ 开头）一律视为构建机泄漏 → fail。
 */
export function auditElf(
  needed: string[],
  runpaths: string[],
  libDir: string,
  exists: (p: string) => boolean = () => false,
): ElfAudit {
  const missing = needed.filter(
    (soname) => /^libQt[0-9]/.test(soname) && !exists(`${libDir}/${soname}`),
  );
  return { missing, leakedRunpaths: runpaths.filter((p) => p.startsWith("/")) };
}

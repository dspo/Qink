// 打包前磁盘回收（STEER_BUNDLE_RECLAIM=1，CI 专用）：纯函数部分，便于单测。
//
// 背景：GitHub macOS arm64 runner 只有 14 GB SSD；v0.1.14 发版在 hdiutil 建镜像中途
// 失败（exit 1、35 s、输出为空）——同镜像、同管线、前一版 55 s 成功，只是随包内容变大。
// CI 的错误行被当时的 -quiet 吞掉，写满盘的判定靠签名匹配：本地稀疏卷上复现 ENOSPC，
// -quiet 写法同为 exit 1 + 零输出 + 中途失败，去掉 -quiet 才打出「设备上无剩余空间」。
// hdiutil 要在同一卷上再占「未压缩镜像 + 压缩产物」约 1.5 倍 app 体积，所以打包前把
// 此后不再需要的中间物回收掉：构建树（除日志）、构建源的 node_modules、vcpkg
// buildtrees。本机缺省不开。
import { existsSync, lstatSync, readdirSync, statfsSync } from "node:fs";

export interface ReclaimTarget {
  /** 绝对路径（目录或文件）；已确认存在且不是符号链接。 */
  path: string;
  /** 回收理由（日志用）。 */
  what: string;
}

/** 与管线 bun install 前的 node_modules 清单同源（symlink 形态的不动：删链接不回收空间）。 */
const NODE_MODULES = ["", "pi-harness", "piano-harness", "contracts"];

/**
 * 回收清单：只列此刻存在、且不是符号链接的目标。buildDir 下除 logs/（本次运行的
 * 工具日志，失败时随事件 dump）之外全部回收；node_modules 锚定构建源（tag 模式是
 * 临时 worktree，不是调用方工作区）；vcpkgRoot 为空（未解析）则跳过其 buildtrees。
 */
export function reclaimPlan(buildDir: string, sourceRoot: string, vcpkgRoot: string | null): ReclaimTarget[] {
  const targets: ReclaimTarget[] = [];
  const solid = (p: string) => existsSync(p) && !lstatSync(p).isSymbolicLink();
  if (existsSync(buildDir)) {
    for (const name of readdirSync(buildDir)) {
      if (name === "logs") continue;
      const path = `${buildDir}/${name}`;
      if (solid(path)) targets.push({ path, what: "build tree" });
    }
  }
  for (const pkg of NODE_MODULES) {
    const path = `${sourceRoot}${pkg ? `/${pkg}` : ""}/node_modules`;
    if (solid(path)) targets.push({ path, what: "node_modules" });
  }
  if (vcpkgRoot) {
    const buildtrees = `${vcpkgRoot}/buildtrees`;
    if (solid(buildtrees)) targets.push({ path: buildtrees, what: "vcpkg buildtrees" });
  }
  return targets;
}

/**
 * 路径所在卷的可用字节数。目标可能尚不存在（首次打包的 out-dir）：沿父目录找到
 * 第一个存在的祖先再 statfs。statfs 不可用时返回 null（日志缺省，不阻塞打包）。
 */
export function freeBytes(path: string): number | null {
  let probe = path;
  for (;;) {
    if (existsSync(probe)) {
      try {
        const st = statfsSync(probe);
        return Number(st.bavail) * Number(st.bsize);
      } catch {
        return null;
      }
    }
    const parent = probe.slice(0, Math.max(0, probe.lastIndexOf("/")));
    if (parent === probe || parent === "") return null;
    probe = parent;
  }
}

/** 人读字节数（GB 两位小数；不足 1 GB 用 MB）。日志用英文单位。 */
export function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  return `${(n / 1e6).toFixed(0)} MB`;
}

/** 日志行：`reclaimed <what>: <path>`（绝对路径保留——CI 上路径都在 RUNNER_TEMP/work 下）。 */
export function reclaimLine(t: ReclaimTarget): string {
  return `reclaimed ${t.what}: ${t.path}`;
}

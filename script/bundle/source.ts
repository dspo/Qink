// 构建源解析（impure git 操作）：默认 = 工作区现状（含未提交改动，「改完即打包」）；
// --git-tag = 临时 git worktree 检出 tag（不动当前工作区/分支），构建完回收。
// 版本语义与纯函数见 version.ts；本文件只做事实采集与 worktree 生命周期。
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { $ } from "bun";
import { deriveVersion, nearestTagFromDescribe, numericCore } from "./version";

/** 同步 git 调用（快速本地操作，argv 数组无 shell 注入）。 */
export function git(root: string, args: string[]): { ok: boolean; out: string } {
  const p = Bun.spawnSync({ cmd: ["git", "-C", root, ...args], stdout: "pipe", stderr: "pipe" });
  return { ok: p.exitCode === 0, out: new TextDecoder().decode(p.stdout).trim() };
}

/** tag 存在性校验：必须能剥到 commit（lightweight/annotated 均可；blob/tree tag 拒绝）。 */
export function verifyTag(root: string, tag: string): boolean {
  return git(root, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]).ok;
}

export interface BuildSource {
  /** 源码树：工作区根，或临时 tag worktree 根。 */
  root: string;
  /** 完整显示版本（v 前缀），经 -DSTEER_VERSION_OVERRIDE 注入 CMake。 */
  version: string;
  /** 回收临时 worktree（工作区模式为 no-op）；异常路径也必须走到。 */
  cleanup: () => Promise<void>;
}

export async function resolveSource(root: string, tag: string | null): Promise<BuildSource> {
  if (tag === null) {
    const head = git(root, ["rev-parse", "--short=7", "HEAD"]);
    if (!head.ok) throw new Error("cannot derive version: git rev-parse HEAD failed (not a git repository?)");
    const desc = git(root, ["describe", "--tags", "--long", "--match", "v*", "--abbrev=7", "HEAD"]);
    const nearestTag = desc.ok ? nearestTagFromDescribe(desc.out) : null;
    // porcelain 含未跟踪文件（新文件也是「未提交改动」）；gitignore 的产物不算
    const dirty = git(root, ["status", "--porcelain"]).out !== "";
    const version = deriveVersion({ kind: "workspace", nearestTag, shortCommit: head.out, dirty });
    return { root, version, cleanup: async () => {} };
  }

  // 临时 worktree 放仓库惯例目录 <主仓根>.worktrees/（从 git-common-dir 反推主仓根，
  // 当前 checkout 本身是 worktree 时也落在同一惯例目录，不嵌套）。
  const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common.ok) throw new Error("cannot locate the main repository: git rev-parse --git-common-dir failed");
  const mainRoot = dirname(common.out);
  const slug = tag.replace(/[^A-Za-z0-9._-]/g, "_");
  const wt = `${mainRoot}.worktrees/bundle-tag-${slug}-${process.pid}`;
  const add = await $`git -C ${root} worktree add --detach ${wt} ${`refs/tags/${tag}`}`.quiet().nothrow();
  if (add.exitCode !== 0) {
    throw new Error(`git worktree add failed for tag '${tag}':\n${add.stderr.toString().trim()}`);
  }
  const cleanup = async (): Promise<void> => {
    // --force：worktree 里有构建产物（node_modules/dist 等未跟踪文件）也要回收
    const rm = await $`git -C ${root} worktree remove --force ${wt}`.quiet().nothrow();
    if (rm.exitCode !== 0) {
      rmSync(wt, { recursive: true, force: true });
      await $`git -C ${root} worktree prune`.quiet().nothrow();
    }
  };

  // 旧 tag 树兼容：STEER_VERSION_OVERRIDE 之前的树只认 project() VERSION（About
  // 与 plist 同源）。在一次性 worktree 里把版本声明重写为 tag 的数值核——只动
  // 版本元数据不动代码；新树走 -DSTEER_VERSION_OVERRIDE，两通道同一事实（tag）。
  const core = numericCore(tag);
  if (core !== null) {
    const cmakePath = `${wt}/CMakeLists.txt`;
    const text = await Bun.file(cmakePath).text();
    const next = text.replace(/(project\(Steer\s+VERSION\s+)[0-9]+(?:\.[0-9]+)*/, `$1${core}`);
    if (next !== text) await Bun.write(cmakePath, next);
  }
  return { root: wt, version: deriveVersion({ kind: "tag", tag }), cleanup };
}

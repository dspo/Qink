// 命令行解析与守卫：纯函数，便于单测。index 负责据结果打印/退出。
// 契约：script/bundle-mac [-i] [-o] [-v] [--git-tag <tag>] [out-dir]，out-dir 默认 dist。
// --git-tag 的存在性校验是 git 操作（impure），归 index/source.ts，不在纯解析里。
// 主动日志一律英文（工具链输出与代码注释不在此列）。

export interface Config {
  install: boolean;
  open: boolean;
  verbose: boolean;
  /** --git-tag <tag>：以已存在的 git tag 构建（临时 worktree）；null = 工作区现状。 */
  gitTag: string | null;
  outDir: string;
  root: string;
  buildDir: string;
  app: string;
  dmg: string;
  helpers: string;
  resources: string;
  macos: string;
  logDir: string;
  noColor: boolean;
  tty: boolean;
  /** STEER_BUNDLE_RECLAIM=1：打包前回收磁盘（CI 专用——runner 盘小，见 pipeline 的 reclaim 段）。 */
  reclaim: boolean;
}

export type ParseResult =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "config"; config: Config };

export const USAGE = `Usage: script/bundle-mac [-i] [-o] [-v] [--git-tag <tag>] [out-dir]   (out-dir defaults to dist)
  -i             install Steer.app to /Applications after bundling
  -o             open Steer.app after bundling (with -i, opens the /Applications copy)
  -v             stream raw toolchain output live (default quiet; raw output goes to build-bundle/logs/)
  --git-tag <tag>  build the code of an existing git tag in a temporary worktree;
                 version = the tag itself (e.g. v0.1.1); unknown tags are rejected.
                 Without it: build the working tree as-is; version = nearest v* tag
                 + short commit (+ -dirty when the tree has uncommitted changes)
  -h             show this help
  VCPKG_ROOT     optional override of the vcpkg checkout; by default resolved
                 automatically at the main repo root's sibling <name>.vcpkg
                 (installed by script/setup-vcpkg.sh)
  STEER_BUNDLE_RECLAIM=1
                 reclaim disk before packaging (CI runners have a small SSD):
                 drop the build tree (except logs), workspace node_modules and
                 vcpkg buildtrees once the app is deployed. Off by default.`;

export function parseArgs(
  argv: string[],
  root: string,
  env: Record<string, string | undefined> = process.env,
  tty: boolean = process.stdout.isTTY === true,
): ParseResult {
  let install = false;
  let open = false;
  let verbose = false;
  let gitTag: string | null = null;
  let outDirArg = "";
  // 经 env 而非命令行：它描述的是「在哪跑」而不是「打什么包」，与 VCPKG_ROOT 同类。
  const reclaim = env.STEER_BUNDLE_RECLAIM === "1";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "-i": install = true; break;
      case "-o": open = true; break;
      case "-v":
      case "--verbose": verbose = true; break;
      case "-h":
      case "--help": return { kind: "help" };
      case "--git-tag": {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("-")) {
          return { kind: "error", message: "--git-tag requires a tag name (e.g. --git-tag v0.1.1)" };
        }
        gitTag = value;
        i++; // 吃掉 tag 值，不落进 out-dir 位置参数
        break;
      }
      default:
        if (arg.startsWith("-")) return { kind: "error", message: `unknown option '${arg}'` };
        outDirArg = arg;
    }
  }

  let outDir = outDirArg || "dist";
  if (!outDir.startsWith("/")) outDir = `${root}/${outDir}`;
  // 产物目录不能是 CMake 构建树：rm -rf Steer.app 会抹掉 dev 或 Release 构建
  if (outDir === `${root}/build` || outDir === `${root}/build-bundle`) {
    return { kind: "error", message: `out-dir cannot be a CMake build tree (${outDir}); use dist (default)` };
  }

  const buildDir = `${root}/build-bundle`;
  const app = `${outDir}/Steer.app`;
  const config: Config = {
    install, open, verbose, gitTag, outDir, root, buildDir, app,
    dmg: `${outDir}/Steer.dmg`,
    helpers: `${app}/Contents/Helpers`,
    resources: `${app}/Contents/Resources`,
    macos: `${app}/Contents/MacOS`,
    logDir: `${buildDir}/logs`,
    noColor: env.NO_COLOR !== undefined && env.NO_COLOR !== "",
    tty,
    reclaim,
  };
  return { kind: "config", config };
}

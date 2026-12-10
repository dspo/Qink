// 命令行解析与守卫：纯函数，便于单测。index 负责据结果打印/退出。
// 契约：script/bundle-flatpak [-i] [-o] [-v] [--git-tag <tag>] [out-dir]，out-dir 默认 dist。
// 与 script/bundle（mac 前端）同形 flags：-i 安装、-o 打开后启动、-v 透传工具链原始输出。
// --git-tag 的存在性校验是 git 操作（impure），复用 ../source.ts，不在纯解析里。
// 主动日志一律英文（工具链输出与代码注释不在此列）。

export const APP_ID = "app.steer.desktop";

export interface Config {
  install: boolean;
  open: boolean;
  verbose: boolean;
  /** --git-tag <tag>：以已存在的 git tag 构建（临时 worktree）；null = 工作区现状。 */
  gitTag: string | null;
  outDir: string;
  root: string;
  /** 调用方工作区侧的编排工作区：staging/repo/tree/logs 都在它下面（rm -rf 安全）。 */
  buildDir: string;
  /** 出包单文件 bundle（flatpak build-bundle 产物），与 mac 的 Steer.dmg 同位。 */
  bundle: string;
  staging: string;
  repo: string;
  tree: string;
  logDir: string;
  manifest: string;
  /** STEER_QT_PREFIX 覆盖；null = 管线期在 ~/Qt/ 下探测最新 gcc_64 安装树。 */
  qtPrefixArg: string | null;
  /** STEER_FLATPAK_BUILDER 覆盖（空白分隔 argv 前缀）；缺省 flatpak run org.flatpak.Builder。 */
  builderArgv: string[];
  /** STEER_CMAKE_EXTRA_ARGS：注入沙箱 cmake 的额外参数（空白分隔，含制表符）。 */
  cmakeExtraArgs: string;
  noColor: boolean;
  tty: boolean;
}

export type ParseResult =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "config"; config: Config };

export const USAGE = `Usage: script/bundle-flatpak [-i] [-o] [-v] [--git-tag <tag>] [out-dir]   (out-dir defaults to dist)
  -i             install the bundle into the user flatpak installation after bundling
  -o             launch the app after bundling (installs it first if -i was not given)
  -v             stream raw toolchain output live (default quiet; raw output goes to build-bundle-flatpak/logs/)
  --git-tag <tag>  build the code of an existing git tag in a temporary worktree;
                 version = the tag itself (e.g. v0.1.1); unknown tags are rejected.
                 Without it: build the working tree as-is; version = nearest v* tag
                 + short commit (+ -dirty when the tree has uncommitted changes)
  -h             show this help

Environment:
  STEER_QT_PREFIX         Qt prefix to stage into the sandbox (default: newest gcc_64 tree under ~/Qt)
  STEER_FLATPAK_BUILDER   builder command prefix (default: "flatpak run org.flatpak.Builder"; whitespace-split)
  STEER_CMAKE_EXTRA_ARGS  extra cmake args for the in-sandbox configure (whitespace-split; no quoted spaces)
  NO_COLOR                disable colored output`;

/** STEER_FLATPAK_BUILDER / STEER_CMAKE_EXTRA_ARGS 的空白切分（与 mac 前端同一契约：
 * 不支持引号包裹的含空格路径——缓存/参数走 argv 数组无 shell，路径禁含空格）。 */
export function splitArgs(value: string | undefined): string[] {
  return value?.trim().split(/\s+/).filter(Boolean) ?? [];
}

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
  // 产物目录不能是本脚本的编排工作区（rm -rf 会让 staging/repo/tree 连根消失）
  const buildDir = `${root}/build-bundle-flatpak`;
  if (outDir === buildDir) {
    return { kind: "error", message: `out-dir cannot be the bundler workspace (${outDir}); use dist (default)` };
  }

  const builderArgv = splitArgs(env.STEER_FLATPAK_BUILDER);
  if (builderArgv.length === 0) builderArgv.push("flatpak", "run", "org.flatpak.Builder");

  const config: Config = {
    install, open, verbose, gitTag, outDir, root, buildDir,
    bundle: `${outDir}/Steer.flatpak`,
    staging: `${buildDir}/staging`,
    repo: `${buildDir}/repo`,
    tree: `${buildDir}/flatpak-build`,
    logDir: `${buildDir}/logs`,
    manifest: `${root}/script/bundle/flatpak/app.steer.desktop.yml`,
    qtPrefixArg: env.STEER_QT_PREFIX?.trim() || null,
    builderArgv,
    cmakeExtraArgs: env.STEER_CMAKE_EXTRA_ARGS ?? "",
    noColor: env.NO_COLOR !== undefined && env.NO_COLOR !== "",
    tty,
  };
  return { kind: "config", config };
}

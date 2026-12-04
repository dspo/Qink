// 命令行解析与守卫：纯函数，便于单测。index 负责据结果打印/退出。
// 契约与 sh 版一致：script/bundle-mac [-i] [-o] [-v] [out-dir]，out-dir 默认 dist。
// 主动日志一律英文（工具链输出与代码注释不在此列）。

export interface Config {
  install: boolean;
  open: boolean;
  verbose: boolean;
  outDir: string;
  root: string;
  buildDir: string;
  app: string;
  dmg: string;
  helpers: string;
  macos: string;
  logDir: string;
  noColor: boolean;
  tty: boolean;
}

export type ParseResult =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "config"; config: Config };

export const USAGE = `Usage: script/bundle-mac [-i] [-o] [-v] [out-dir]   (out-dir defaults to dist)
  -i    install Steer.app to /Applications after bundling
  -o    open Steer.app after bundling (with -i, opens the /Applications copy)
  -v    stream raw toolchain output live (default quiet; raw output goes to build-bundle/logs/)
  -h    show this help`;

export function parseArgs(
  argv: string[],
  root: string,
  env: Record<string, string | undefined> = process.env,
  tty: boolean = process.stdout.isTTY === true,
): ParseResult {
  let install = false;
  let open = false;
  let verbose = false;
  let outDirArg = "";
  for (const arg of argv) {
    switch (arg) {
      case "-i": install = true; break;
      case "-o": open = true; break;
      case "-v":
      case "--verbose": verbose = true; break;
      case "-h":
      case "--help": return { kind: "help" };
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
    install, open, verbose, outDir, root, buildDir, app,
    dmg: `${outDir}/Steer.dmg`,
    helpers: `${app}/Contents/Helpers`,
    macos: `${app}/Contents/MacOS`,
    logDir: `${buildDir}/logs`,
    noColor: env.NO_COLOR !== undefined && env.NO_COLOR !== "",
    tty,
  };
  return { kind: "config", config };
}

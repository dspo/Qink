/**
 * pi-harness 构建脚本：bun build --compile + 版本注入 + 后续 wasm/skills 拷贝。
 *
 * 版本单一事实源（th_A7YDBQ）：与 main 的 bundle（script/bundle）同用 git-tag
 * 推导——工作区模式 = 最近可达 v* tag + 7 位短 commit（+ -dirty 诚实标记），
 * 纯函数复用 script/bundle/version.ts。经 `--define ZU_BUILD_VERSION` 编译进
 * 产物（dispatch.ts 的 zuVersion() 读它）；推导失败回落 "dev" 并告警，不阻塞
 * 构建。`bun run dev`（源码直跑）没有 define，同样回落 "dev"。
 */
import { execFileSync } from "node:child_process";
import { deriveVersion, nearestTagFromDescribe } from "../../script/bundle/version.ts";

// 本脚本位于 <root>/pi-harness/scripts/，git 事实要对 worktree 根取。
const worktreeRoot = new URL("../../", import.meta.url).pathname;

function git(args) {
  return execFileSync("git", args, { cwd: worktreeRoot, encoding: "utf8" }).trim();
}

let version = "dev";
try {
  const describe = git(["describe", "--long", "--match", "v*", "--abbrev=7"]);
  const nearestTag = nearestTagFromDescribe(describe);
  const shortCommit = git(["rev-parse", "--short=7", "HEAD"]);
  const dirty = git(["status", "--porcelain"]).length > 0;
  if (describe.length > 0) {
    version = deriveVersion({ kind: "workspace", nearestTag, shortCommit, dirty });
  }
} catch (error) {
  console.error(`[build] 版本推导失败，回落 dev：${error instanceof Error ? error.message : String(error)}`);
}

console.log(`[build] version=${version}`);
execFileSync(
  "bun",
  [
    "build", "--compile", "--target=bun-darwin-arm64",
    `--define=ZU_BUILD_VERSION=${JSON.stringify(version)}`,
    "src/main.ts", "--outfile", "dist/zu",
  ],
  { stdio: "inherit" },
);

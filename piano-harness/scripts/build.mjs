/**
 * piano-harness 构建脚本（spike）：bun build --compile → dist/piano-harness（manifest runtime.binary 同名）。
 *
 * 对齐 pi-harness/scripts/build.mjs 的做法：编译目标按宿主平台显式写出
 * （bun 缺省即宿主，写出保持可审计）。spike 不做版本注入（正式 sidecar
 * 再接 git-tag 推导 + --define）。
 */
import { execFileSync } from "node:child_process";

// bun 的 arch 命名是 x86_64/arm64，与 process.arch 的 x64/arm64 差一处要映射。
const hostArch = process.arch === "x64" ? "x86_64" : process.arch;
const target =
  process.platform === "darwin" ? "bun-darwin-arm64" : `bun-${process.platform}-${hostArch}`;
execFileSync(
  "bun",
  [
    "build", "--compile", `--target=${target}`,
    // 第二 entrypoint：codemode 的 worker 入口，作为嵌入文件打进产物
    //（运行时经 PIANO_CODEMODE_WORKER_URL 把它的相对 specifier 传给沙箱）。
    "src/main.ts", "src/codemode-worker.ts", "--outfile", "dist/piano-harness",
  ],
  { stdio: "inherit", cwd: new URL("..", import.meta.url).pathname },
);

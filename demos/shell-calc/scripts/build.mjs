/**
 * 算式演示 sidecar 的构建脚本：bun build --compile 把 src/main.ts 连同
 * @steer/sidecar-sdk 打成单文件可执行 dist/calc（与 pi-harness/dist/zu 同款
 * 产物形态，宿主按 manifest 的 binary/distDir 找到它）。
 *
 * **仅开发态构建**：本包在 manifest（subapps/calc.ts）里标了 devOnly，打
 * release 包时 script/bundle 按声明跳过，不进 Contents/Helpers（issue_2 §5
 * 排除方式）。因此这里不像 pi-harness/scripts/build.mjs 那样注入版本号、
 * 也不拷旁件——演示没有版本面，也不需要 wasm/skills。
 *
 * 交叉目标按宿主平台显式写出（bun compile 缺省即宿主，显式保持可审计）：
 * bun-<platform>-<arch>，arch 按宿主映射——Intel Mac 上也产出能跑的二进制
 * （pi-harness/scripts/build.mjs 把 darwin 写死 arm64 是它自己的历史包袖，
 * 不继承）。bun 的 arch 命名是 x86_64/arm64，与 process.arch 的 x64/arm64
 * 差一处要映射。
 *
 * 工作目录钉到包根：脚本按 import.meta.url 定位自身，不受调用方 cwd 影响
 * （`bun run build` 与从仓库根 `bun demos/shell-calc/scripts/build.mjs` 等价）。
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

const hostArch = process.arch === "x64" ? "x86_64" : process.arch;
const target = `bun-${process.platform}-${hostArch}`;

execFileSync(
  "bun",
  ["build", "--compile", `--target=${target}`, "src/main.ts", "--outfile", "dist/calc"],
  { cwd: packageRoot, stdio: "inherit" },
);

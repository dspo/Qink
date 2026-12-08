/**
 * zu 的进程入口：薄分发。协议主体在 src/run.ts（`zu run`），launch/models/
 * send/dispatch 各归其模块（见 launcher/dispatch.ts 的分发表）。
 *
 * `bun run dev`、smoke-dist 与宿主拉起路径（裸 `zu`，无参数 → run）零行为
 * 变化是硬验收；stdout 只写协议，日志全走 stderr。
 */

import { routeZuArgv } from "./launcher/dispatch";

if (import.meta.main) {
  process.exitCode = await routeZuArgv(process.argv.slice(2));
}

/**
 * zu PTY 中继的对外最小面：`runPtySession(spec) → Promise<{code, sig}>`。
 *
 * 用法（zu launch --pty 的中继形态）：
 * ```ts
 * const { code, sig } = await runPtySession({ argv: ["claude", "--continue"] });
 * process.exit(code ?? 128 + (sig ?? 0));
 * ```
 * 其余导出只服务两处：launch CLI 的错误映射（PtyError.kind）、任务 C 的
 * socket 注入口接线（onReady 句柄）。能力接口（WinsizeSource 等）不外泄给
 * 上层业务。
 */

export {
  MAX_INPUT_QUEUE_BYTES,
  MAX_OUTPUT_QUEUE_BYTES,
  OUTPUT_HIGH_WATERMARK_BYTES,
  NonblockingSink,
  OutQueue,
  runPtySession,
} from "./relay";
export type { PtyEvent, PtySessionHandle, PtySessionResult, PtySessionSpec } from "./relay";
export { PtyError, probeCc } from "./pty-ffi";
export type { PtyErrorKind } from "./pty-ffi";
export { buildSpawnPlan, isTermUsable, resolveExecutable } from "./spawn";
export type { SpawnPlan, SpawnSpec } from "./spawn";

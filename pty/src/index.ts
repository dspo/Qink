/**
 * zu PTY 中继的对外最小面 = 真实消费面（全仓唯一消费点 launch.ts）：
 *   runPtySession / PtySessionResult / PtyError。
 *
 * 本目录是独立 workspace 包 @steer/pty（Bun 平台能力层）：PTY/FFI/shim 的
 * 平台细节只在本包内演进。导出面按「有消费者才导出」收敛——队列水位、
 * 能力接口（WinsizeSource/TermiosController/FdFlagOps）、spawn 计划等机制面
 * 一律包内私有；pty/scripts/pty-harness.ts 手动验收矩阵刻意经相对路径直取
 * 内部实现（验收的是将发布代码本身），不走本导出面。
 *
 * 用法（zu launch --pty 的中继形态）：
 * ```ts
 * const { code, sig } = await runPtySession({ argv: ["claude", "--continue"] });
 * process.exit(code ?? 128 + (sig ?? 0));
 * ```
 * 错误映射（launch CLI）：catch PtyError，按 kind 映射 zu 退出码。
 */

export { runPtySession } from "./relay";
export type { PtySessionResult } from "./relay";
export { PtyError } from "./pty-ffi";

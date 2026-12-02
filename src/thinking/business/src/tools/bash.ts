// Bash 工具（M2-c）：shell 命令执行。机制在 engine:process（async exec：/bin/sh -c，
// 独立进程组，超时整组 SIGKILL）；本文件只做参数面 / 输出装配 / 截断（策略层，
// 移植自有仓库  core/tools/bash.rs 的装配形状）。调度 hints（M3-b2，
// ExecutionMode::Sequential 同款）：execution_mode "sequential" —— 触达路径不可声明
// （shell 副作用面不可知），DAG 调度按「与批内一切调用冲突」屏障处理。
// M8-b 访问模式：Sandbox 时把 writable roots 下传 engine:process（OS confinement：
// macOS seatbelt / Linux landlock），子进程写权限被限制在 roots 之内；Full Access
// 不下传（不约束，既有行为逐位不变）。
// M13-b 取消：run 的 AbortSignal 透传进 ExecOptions.signal —— 中途 abort 由引擎整组
// SIGKILL 进程（含后台孙进程）并 reap；exec reject "aborted" 收敛为工具错误面
// {output:"aborted",isError:true}（agent loop 随后以 aborted 事件优雅收尾）。
import { exec } from "engine:process";
import type { ExecOptions } from "engine:process";
import type { AbortSignal } from "engine:runtime";
import { execWritableRoots } from "../sandbox.js";
import { defineTool, type ToolResult } from "../tools.js";

// 输出上限（ bash DEFAULT_MAX_BYTES / DEFAULT_MAX_LINES）：超限按 head 连续截断
// （行序即语义：模型读到 1..N 行必须可信中间没被掏空），附原始尺寸 footer。
const BASH_MAX_LINES = 2000;
const BASH_MAX_BYTES = 128 * 1024;

// 错误结果（isError 由 dispatch 透传，agent loop 据此打 tool_result.is_error）。
function err(message: string): ToolResult {
  return { output: message, isError: true };
}

// 取消错误的辨识：引擎 exec 以 message="aborted" 的 Error reject（M13-a；name 不作保证）。
function isAbortError(e: unknown): boolean {
  if (e instanceof Error) return e.name === "AbortError" || e.message === "aborted";
  return String(e) === "aborted";
}

// UTF-8 字节数（引擎无 TextEncoder，手写编码长度统计；代理对计 4 字节）。
function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

// 单行超预算时的兜底：取该行最长的、不切开 UTF-8 码点的前缀（≤maxBytes 字节）。
function utf8SliceHead(line: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    let w: number;
    if (c < 0x80) w = 1;
    else if (c < 0x800) w = 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < line.length) w = 4; // 代理对整体取
    else w = 3;
    if (bytes + w > maxBytes) break;
    bytes += w;
    end = c >= 0xd800 && c <= 0xdbff ? i + 2 : i + 1;
    if (c >= 0xd800 && c <= 0xdbff) i++; // 跳过低代理
  }
  return line.slice(0, end);
}

// head 连续截断（ truncate_head 语义）：保留前 maxLines 行 / 前 maxBytes 字节
// （整行边界；单行超预算 → 该行字节前缀），截断时附「原始行数/字节数」footer。
// 结尾单个 '\n' 不计为行（split 幻影空行），行数按真实行算。
function truncateHead(output: string): string {
  const body = output.endsWith("\n") ? output.slice(0, -1) : output;
  const lines = body.split("\n");
  const originalLines = lines.length;
  const originalBytes = utf8Bytes(output);
  if (originalLines <= BASH_MAX_LINES && originalBytes <= BASH_MAX_BYTES) return output;

  const kept: string[] = [];
  let keptBytes = 0;
  for (const line of lines) {
    if (kept.length >= BASH_MAX_LINES) break;
    const lineBytes = utf8Bytes(line) + (kept.length > 0 ? 1 : 0); // 行尾分隔符
    if (keptBytes + lineBytes > BASH_MAX_BYTES) {
      if (kept.length === 0) kept.push(utf8SliceHead(line, BASH_MAX_BYTES)); // 单行超预算
      break;
    }
    kept.push(line);
    keptBytes += lineBytes;
  }

  const skipped = originalLines - kept.length;
  let content = kept.join("\n");
  if (skipped > 0) {
    content += "\n\n[output truncated: showing " + kept.length + " of " + originalLines +
      " lines / " + originalBytes + " bytes]";
  } else {
    content += "\n\n[output truncated: " + originalBytes + " bytes total]";
  }
  return content;
}

interface BashArgs {
  command: string;
  cwd?: string;
  timeout?: number;
}

defineTool({
  name: "Bash",
  description:
    "Run a shell command via /bin/sh -c and capture its output. Output is stdout, then " +
    "[stderr] (when non-empty), then [exit code: N]; truncated head-contiguously at " +
    "2000 lines / 128KiB. cwd sets the working directory (default: process cwd); timeout " +
    "is per-call in milliseconds (default 120000) — on expiry the whole process group is " +
    "SIGKILLed and the result is flagged as an error with timedOut.",
  input_schema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to execute" },
      cwd: { type: "string", description: "working directory (default: process cwd)" },
      timeout: { type: "integer", description: "timeout in milliseconds (default 120000)" },
    },
    required: ["command"],
  },
  isReadOnly: false,
  executionMode: "sequential",
  async execute(args: BashArgs, signal?: AbortSignal): Promise<ToolResult> {
    // Sandbox 模式：roots 下传引擎施加 OS confinement（Full Access 缺省不设）。
    const opts: ExecOptions = { cwd: args.cwd, timeoutMs: args.timeout };
    if (signal !== undefined) opts.signal = signal; // 可取消（缺省不可取消，行为不变）
    const roots = execWritableRoots();
    if (roots !== undefined) opts.writableRoots = roots;
    let r: { stdout: string; stderr: string; exitCode: number; timedOut: boolean };
    try {
      r = await exec(args.command, opts);
    } catch (e) {
      // 取消 → 规范 aborted（错误面与 dispatch/scheduler 的取消收敛同形）。
      if (isAbortError(e)) return err("aborted");
      // spawn 失败（cwd 不存在 / fork/pipe 失败 / 平台 confinement 不可用）→ 工具错误面。
      return err("Bash: " + e);
    }
    // 装配（ bash.rs 形状）：stdout + [stderr]（非空时）+ [exit code: N]。
    let output = r.stdout;
    if (r.stderr !== "") output += "\n[stderr]\n" + r.stderr;
    output += "\n[exit code: " + r.exitCode + "]";
    output = truncateHead(output);
    return {
      output,
      isError: r.exitCode !== 0 || r.timedOut,
      details: { exitCode: r.exitCode, timedOut: r.timedOut },
    };
  },
});

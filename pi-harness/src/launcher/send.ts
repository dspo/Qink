/**
 * `zu send`：向一个 `zu launch --pty` 会话的输入区注入文本。
 *
 * 客户端：`launcherStateDir()/sessions/` 下的 socket 文件（命名
 * `<agent>-<id>.sock`，服务端见 send-server.ts）。目标解析三态：
 * - `<id>` 精确：完整 stem 或纯 id（任意 agent 前缀下）；
 * - `latest`（缺省）：mtime 最新的 socket；
 * - `<agent>`（claude|codex|copilot）：该前缀下 mtime 最新。
 * 另接受一个真实存在的 `.sock` 路径（--socket 自定义 bind 点的对接形态）。
 *
 * 找不到目标 / 连不上 / 等不到确认行 → 结构化错误 exit 2；确认行 `{"ok":true}`
 * → exit 0。stdout 不写协议以外的东西。
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { AGENT_KEYS } from "./picker";
import type { LauncherAgent } from "./inject";
import { launcherStateDir } from "./source";

/** send 客户端的用法错误（exit 2）。 */
export class SendUsageError extends Error {}

export interface SendArgs {
  session?: string;
  clearBuffer: boolean;
  text: string;
}

/** 只认 --session 与 --clear-buffer 两个旗标；位置参数按空格拼回一段文本。 */
export function parseSendArgv(argv: string[]): SendArgs {
  let session: string | undefined;
  let clearBuffer = false;
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "--clear-buffer") {
      clearBuffer = true;
      continue;
    }
    if (arg === "--session" || arg === "-s") {
      const value = argv[index + 1];
      if (value === undefined || value === "") throw new SendUsageError("option --session needs a value");
      session = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--session=")) {
      const value = arg.slice("--session=".length);
      if (value === "") throw new SendUsageError("option --session needs a value");
      session = value;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new SendUsageError(`unknown option: ${arg}`);
    }
    positional.push(arg);
  }
  if (positional.length === 0) throw new SendUsageError("no text: pass the text to inject as trailing arguments");
  return { session, clearBuffer, text: positional.join(" ") };
}

// ── 目标解析 ────────────────────────────────────────────────────────

/** 已知 agent 前缀——单一事实源 AGENT_KEYS（th_Y7ZZQB），不再独立定义。 */
const AGENT_NAMES: readonly string[] = AGENT_KEYS;
export type SendAgent = LauncherAgent;

export interface SendTarget {
  agent: SendAgent | "(custom)";
  id: string;
  socketPath: string;
}

/** socket 文件 stem 的形状：`<agent>-<id>`（agent 不含 `-`，id 可以含）。 */
export function parseSocketStem(stem: string): { agent: SendAgent; id: string } | undefined {
  const dash = stem.indexOf("-");
  if (dash <= 0) return undefined;
  const agent = stem.slice(0, dash);
  if (!AGENT_NAMES.includes(agent as SendAgent)) return undefined;
  const id = stem.slice(dash + 1);
  if (id.length === 0) return undefined;
  return { agent: agent as SendAgent, id };
}

export interface SocketFile {
  agent: SendAgent;
  id: string;
  socketPath: string;
  mtimeMs: number;
}

/** 目录下全部 `<agent>-<id>.sock` 文件，按参数给的 stat 读 mtime（可注入）。 */
export function listSessionSockets(dir: string, list: (path: string) => string[] = readdirSync): SocketFile[] {
  let entries: string[];
  try {
    entries = list(dir);
  } catch {
    return [];
  }
  const files: SocketFile[] = [];
  for (const name of entries) {
    if (!name.endsWith(".sock")) continue;
    const parsed = parseSocketStem(name.slice(0, -".sock".length));
    if (!parsed) continue;
    const socketPath = join(dir, name);
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(socketPath).mtimeMs;
    } catch {
      continue;
    }
    files.push({ ...parsed, socketPath, mtimeMs });
  }
  return files;
}

export interface ResolveSendTargetDeps {
  /** 会话 socket 目录；缺省 launcherStateDir()/sessions。 */
  sessionsDir?: string;
  /** mtime 来源；测试注入。 */
  statMtime?: (path: string) => number;
  /** 存在性检查；测试注入。 */
  exists?: (path: string) => boolean;
}

/**
 * 目标解析三态 + 自定义路径。`latest`/缺省取 mtime 最新；agent 名取该前缀
 * mtime 最新；其余按 id 精确匹配（匹配多个 agent 前缀时取 mtime 最新）；
 * `.sock` 结尾且真实存在的路径直接用（--socket 自定义 bind 点）。
 * 找不到返回 undefined。
 */
export function resolveSendTarget(target: string | undefined, deps: ResolveSendTargetDeps = {}): SendTarget | undefined {
  const dir = deps.sessionsDir ?? join(launcherStateDir(), "sessions");
  const statMtime =
    deps.statMtime ??
    ((path: string): number => {
      try {
        return statSync(path).mtimeMs;
      } catch {
        return 0;
      }
    });
  const exists = deps.exists ?? ((path: string) => existsSync(path));

  // 自定义 bind 点：显式路径优先于一切名字解析。
  if (target !== undefined && target.endsWith(".sock")) {
    if (exists(target)) return { agent: "(custom)", id: basename(target, ".sock"), socketPath: target };
    return undefined;
  }

  const files = listSessionSockets(dir);
  if (files.length === 0) return undefined;

  const newest = (candidates: SocketFile[]): SocketFile =>
    candidates.reduce((best, file) => (file.mtimeMs > best.mtimeMs ? file : best));

  if (target === undefined || target === "latest") {
    const file = newest(files);
    return { agent: file.agent, id: file.id, socketPath: file.socketPath };
  }
  if (AGENT_NAMES.includes(target as SendAgent)) {
    const candidates = files.filter((file) => file.agent === target);
    if (candidates.length === 0) return undefined;
    const file = newest(candidates);
    return { agent: file.agent, id: file.id, socketPath: file.socketPath };
  }
  // id 精确：完整 stem（`claude-abc123`）或纯 id（任意 agent 前缀下）。
  const candidates = files.filter((file) => file.id === target || `${file.agent}-${file.id}` === target);
  if (candidates.length === 0) return undefined;
  const file = newest(candidates);
  return { agent: file.agent, id: file.id, socketPath: file.socketPath };
}

// ── 客户端 ──────────────────────────────────────────────────────────

/** 服务端确认行的等待上限：注入本身毫秒级，5s 是纯防御。 */
const REPLY_TIMEOUT_MS = 5000;

export interface SendDeps {
  sessionsDir?: string;
  /** 连接与收发；生产 Bun.connect unix，测试可注入假通道。 */
  transmit?: (socketPath: string, line: string) => Promise<string>;
  err?: (line: string) => void;
}

export interface SendOutcome {
  code: number;
  target?: SendTarget;
}

/** 生产传输：连上写一行，读一行回执。连不上/超时抛错（runSend 折成 exit 2）。 */
function transmitOverBun(socketPath: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const decoder = new TextDecoder();
    let buffer = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`等待确认行超时（${REPLY_TIMEOUT_MS}ms）`));
    }, REPLY_TIMEOUT_MS);
    void Bun.connect({
      unix: socketPath,
      socket: {
        data(_socket, chunk: string | Uint8Array): void {
          buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk);
          const newline = buffer.indexOf("\n");
          if (newline === -1) return;
          settled = true;
          clearTimeout(timer);
          resolve(buffer.slice(0, newline));
          void _socket.end();
        },
        error(_socket, error): void {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      },
    }).then(
      (socket) => {
        socket.write(`${line}\n`);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** 入口：解析 → 定目标 → 收发 → 退出码。 */
export async function runSend(argv: string[], deps: SendDeps = {}): Promise<number> {
  const err = deps.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const fail = (message: string): number => {
    err(JSON.stringify({ type: "error", code: "send-failed", message }));
    return 2;
  };
  let args: SendArgs;
  try {
    args = parseSendArgv(argv);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const target = resolveSendTarget(args.session, { sessionsDir: deps.sessionsDir });
  if (target === undefined) {
    return fail(`找不到目标会话：${args.session ?? "latest"}（socket 目录见 launcherStateDir()/sessions/，只有 --pty 会话有注入点）`);
  }
  const line = JSON.stringify({ text: args.text, clearBuffer: args.clearBuffer });
  try {
    const transmit = deps.transmit ?? transmitOverBun;
    const reply = await transmit(target.socketPath, line);
    let parsed: { ok?: unknown; error?: unknown } = {};
    try {
      parsed = JSON.parse(reply) as { ok?: unknown; error?: unknown };
    } catch {
      // 非法回执按失败处理
    }
    if (parsed.ok !== true) {
      return fail(`服务端拒绝注入：${typeof parsed.error === "string" ? parsed.error : reply}`);
    }
    return 0;
  } catch (error) {
    return fail(`无法向 ${target.socketPath} 注入：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * 线上分帧：一行 = 路由信封 + 一个空格 + 信纸（纯 Pi RPC JSON 行）。
 * 见 docs/pi-harness-protocol.md §2、§5。
 */

/** 会话路由前缀：`/sessions/<id>` */
export const SESSION_ROUTE_PREFIX = "/sessions/";

/** 进程控制路由 */
export const PROCESS_ROUTE = "/process";

/** 无路由前缀的入站行落到这个默认会话（Pi 自带 RpcClient 兼容） */
export const DEFAULT_SESSION_ID = "default";

/** 单行上限：32 MiB */
export const MAX_FRAME_BYTES = 32 * 1024 * 1024;

/** 控制协议版本（hello 应答里的 protocolVersion）。2 = 新增附着进度通知 op:"progress" */
export const PROTOCOL_VERSION = 2;

/** 会话 id 的路由形式 */
export function sessionRoute(id: string): string {
  return SESSION_ROUTE_PREFIX + id;
}

/** 一帧的解析结果 */
export interface ParsedFrame {
  /** 会话 id（kind 为 session 时）——信封上的收件人 */
  sessionId?: string;
  /** 进程路由（kind 为 process 时恒为 "/process"） */
  processRoute?: string;
  /** 帧种类 */
  kind: "session" | "process";
  /** 信纸：路由前缀之后的纯 JSON 行（无路由时是整行） */
  letter: string;
}

/** 把路由与信纸拼成一帧（出站方向：复用器给会话行加前缀，控制应答加 /process） */
export function frameLine(route: string, letter: string): string {
  return `${route} ${letter}`;
}

/**
 * 按第一个空格切出一行里的路由与信纸。
 *
 * - `/process …` → 控制行。
 * - `/sessions/<id> …` → 会话行（id 不含空格，切分无歧义）。
 * - 其余（不以已知路由开头）：整行是信纸，落到默认会话——Pi 自带的
 *   `RpcClient` 不加修改就能驱动后端。
 */
export function parseFrame(line: string): ParsedFrame {
  const spaceIndex = line.indexOf(" ");
  const head = spaceIndex === -1 ? line : line.slice(0, spaceIndex);
  if (head === PROCESS_ROUTE) {
    return {
      kind: "process",
      processRoute: PROCESS_ROUTE,
      letter: spaceIndex === -1 ? "" : line.slice(spaceIndex + 1),
    };
  }
  if (head.startsWith(SESSION_ROUTE_PREFIX)) {
    const id = head.slice(SESSION_ROUTE_PREFIX.length);
    if (id.length > 0 && !id.includes(" ")) {
      return {
        kind: "session",
        sessionId: id,
        letter: spaceIndex === -1 ? "" : line.slice(spaceIndex + 1),
      };
    }
  }
  // 无路由前缀：整行都是信纸，落默认会话
  return { kind: "session", sessionId: DEFAULT_SESSION_ID, letter: line };
}

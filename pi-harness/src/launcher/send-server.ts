/**
 * `zu launch --pty` 会话内的 send 注入服务端：onReady 后在
 * `<sessionsDir>/<agent>-<zuSessionId>.sock` bind 一个 unix socket；每个连接
 * 收一行 JSON `{text, clearBuffer}`——clearBuffer 先 inject 0x15（Ctrl+U，清
 * 输入区的 cx 实证语义），再 inject `text + "\r"`（回车提交）；回写一行
 * `{"ok":true}`。
 *
 * 注入必须走 `PtySessionHandle.inject`（masterSink 的非阻塞队列）——直写
 * masterFd 会绕过硬约束 6 的队列。bind 失败降级为无注入（stderr 告警，会话
 * 照跑）；会话结束由调用方 close()（stop + unlink）。
 */

import { chmodSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** send 注入的清屏字节：Ctrl+U（kill 整行，cx 实证语义）。 */
export const CLEAR_BUFFER_BYTE = 0x15;

/** zu 会话自己的短 id：randomUUID 的短侧（首段，8 hex）。 */
export function zuSessionId(): string {
  return crypto.randomUUID().split("-")[0]!;
}

/** socket 文件名与完整路径（`zu send` 的目标解析按同一命名约定反查）。 */
export function injectionSocketPath(sessionsDir: string, agent: string, sessionId: string): string {
  return join(sessionsDir, `${agent}-${sessionId}.sock`);
}

export interface InjectionServer {
  readonly socketPath: string;
  /** 停止监听并 unlink socket 文件；幂等。 */
  close(): void;
}

export interface StartInjectionServerOptions {
  socketPath: string;
  /** 注入通道（pty 会话传 PtySessionHandle.inject；测试传收集函数）。 */
  inject: (data: Uint8Array) => void;
  /** stderr 告警（bind 失败降级时用；缺省 process.stderr.write）。 */
  warn?: (line: string) => void;
}

type SendSocket = { write(data: string): number | void };

/** 一行 send 请求的处置：注入 + 回执行。 */
export function handleSendRequest(
  line: string,
  inject: (data: Uint8Array) => void,
): { ok: true } | { ok: false; error: string } {
  let parsed: { text?: unknown; clearBuffer?: unknown };
  try {
    parsed = JSON.parse(line) as { text?: unknown; clearBuffer?: unknown };
  } catch {
    return { ok: false, error: "request must be one JSON line" };
  }
  if (typeof parsed.text !== "string") {
    return { ok: false, error: "text must be a string" };
  }
  if (parsed.clearBuffer === true) inject(new Uint8Array([CLEAR_BUFFER_BYTE]));
  inject(new TextEncoder().encode(`${parsed.text}\r`));
  return { ok: true };
}

/**
 * 起一个注入服务端；bind 失败（目录不可写、地址被占等）返回 undefined 并
 * 告警——注入是增益功能，不能拖死会话本体。
 */
export function startInjectionServer(options: StartInjectionServerOptions): InjectionServer | undefined {
  const { socketPath, inject } = options;
  const warn = options.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
  try {
    mkdirSync(dirname(socketPath), { recursive: true });
    // 残留的同名 socket（上次崩溃没 unlink）会让 bind 报地址占用，先清。
    rmSync(socketPath, { force: true });
  } catch (error) {
    warn(`[zu send] socket 目录准备失败，本次会话无注入：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }

  // 逐连接攒行缓冲在 listen 之前就位：回调虽只在 listen 返回后才会触发，但
  // 闭包先于声明捕获在结构性上是颗雷（th_Y7JG8T），不赌运行时时序。
  const buffers = new Map<SendSocket, string>();
  const decoder = new TextDecoder();
  let server: ReturnType<typeof Bun.listen>;
  try {
    server = Bun.listen({
      unix: socketPath,
      socket: {
        data(socket, chunk: string | Uint8Array): void {
          // 逐连接攒行；一行一请求，处理完当场回执。
          let buffer = (buffers.get(socket) ?? "") + (typeof chunk === "string" ? chunk : decoder.decode(chunk));
          for (;;) {
            const newline = buffer.indexOf("\n");
            if (newline === -1) break;
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            const outcome = handleSendRequest(line, inject);
            const reply = outcome.ok ? '{"ok":true}' : JSON.stringify({ ok: false, error: outcome.error });
            try {
              socket.write(`${reply}\n`);
            } catch {
              // 连接已死：回执丢弃
            }
          }
          buffers.set(socket, buffer);
        },
        close(socket): void {
          buffers.delete(socket);
        },
        error(socket): void {
          buffers.delete(socket);
        },
      },
    });
  } catch (error) {
    warn(`[zu send] 注入 socket bind 失败，本次会话无注入：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }

  // 访问控制不依赖 umask（th_8DYG7F：umask 000 环境会得到 0777，本地任意
  // 用户可注入 agent 输入区）。connect 需要对 inode 的写权限，0600 即属主
  // 独占；失败只告警不降会话（与 bind 降级同口径）。
  try {
    chmodSync(socketPath, 0o600);
  } catch (error) {
    warn(
      `[zu send] socket 权限收紧失败（现依赖 umask）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    chmodSync(dirname(socketPath), 0o700);
  } catch {
    // 目录权限失败不影响 socket 本身的 0600 防线
  }

  return {
    socketPath,
    close(): void {
      try {
        server.stop(true);
      } catch {
        // 已停就当成功
      }
      try {
        rmSync(socketPath, { force: true });
      } catch {
        // unlink 失败无伤大雅（目录级清理会兜住）
      }
    },
  };
}

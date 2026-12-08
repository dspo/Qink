/**
 * `zu send` 的单测：argv 解析、socket 命名反查（id 精确 / latest / agent 前
 *缀 / mtime 序）、注入请求的处置，以及一条真 unix socket 的完整收发（bun
 * 自 server 起 stub 服务端 + 真客户端通道）。
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLEAR_BUFFER_BYTE, handleSendRequest, startInjectionServer, zuSessionId } from "./send-server";
import { SendUsageError, parseSendArgv, parseSocketStem, resolveSendTarget, runSend } from "./send";

// ── parseSendArgv ───────────────────────────────────────────────────

describe("parseSendArgv", () => {
  test("文本按空格拼回；--clear-buffer 开关", () => {
    expect(parseSendArgv(["--clear-buffer", "run", "the", "tests"])).toEqual({
      clearBuffer: true,
      text: "run the tests",
    });
    expect(parseSendArgv(["hello"])).toEqual({ session: undefined, clearBuffer: false, text: "hello" });
  });

  test("--session 两种形态", () => {
    expect(parseSendArgv(["--session", "abc123", "hi"]).session).toBe("abc123");
    expect(parseSendArgv(["--session=xyz", "hi"]).session).toBe("xyz");
  });

  test("`--` 之后全是文本", () => {
    expect(parseSendArgv(["--", "--not-a-flag"]).text).toBe("--not-a-flag");
  });

  test("未知旗标 / 空文本 → 用法错误", () => {
    expect(() => parseSendArgv(["--wat"])).toThrow(SendUsageError);
    expect(() => parseSendArgv([])).toThrow(/no text/);
    expect(() => parseSendArgv(["--session"])).toThrow(/needs a value/);
  });
});

// ── socket 命名与目标解析 ───────────────────────────────────────────

describe("parseSocketStem", () => {
  test("agent 前缀拆分；非 agent 名不认", () => {
    expect(parseSocketStem("claude-abc123")).toEqual({ agent: "claude", id: "abc123" });
    expect(parseSocketStem("codex-a-b-c")).toEqual({ agent: "codex", id: "a-b-c" });
    expect(parseSocketStem("cursor-abc")).toBeUndefined();
    expect(parseSocketStem("claude-")).toBeUndefined();
    expect(parseSocketStem("-abc")).toBeUndefined();
    expect(parseSocketStem("abc")).toBeUndefined();
  });
});

interface TempDir { dir: string; cleanup: () => void }

function tempSessionsDir(): TempDir {
  const dir = mkdtempSync(join(tmpdir(), "zu-send-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 造一个 socket 文件并指定 mtime（statSync 注入读它）。 */
function plantSocket(dir: string, name: string, mtimeMs: number): string {
  const path = join(dir, name);
  writeFileSync(path, "");
  const time = new Date(mtimeMs);
  utimesSync(path, time, time);
  return path;
}

describe("resolveSendTarget", () => {
  const statMtime = (path: string): number => {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return 0;
    }
  };

  test("缺省/latest：mtime 最新", () => {
    const { dir, cleanup } = tempSessionsDir();
    try {
      plantSocket(dir, "claude-old.sock", 1000);
      const newest = plantSocket(dir, "codex-new.sock", 2000);
      for (const target of [undefined, "latest"]) {
        expect(resolveSendTarget(target, { sessionsDir: dir, statMtime })).toEqual({
          agent: "codex",
          id: "new",
          socketPath: newest,
        });
      }
    } finally {
      cleanup();
    }
  });

  test("agent 名取该前缀 mtime 最新", () => {
    const { dir, cleanup } = tempSessionsDir();
    try {
      plantSocket(dir, "claude-a.sock", 1000);
      const claudeNewest = plantSocket(dir, "claude-b.sock", 3000);
      plantSocket(dir, "codex-new.sock", 2000);
      expect(resolveSendTarget("claude", { sessionsDir: dir, statMtime })).toEqual({
        agent: "claude",
        id: "b",
        socketPath: claudeNewest,
      });
      expect(resolveSendTarget("copilot", { sessionsDir: dir, statMtime })).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("id 精确（纯 id 与完整 stem 都认；跨 agent 撞 id 取最新）", () => {
    const { dir, cleanup } = tempSessionsDir();
    try {
      plantSocket(dir, "claude-s1.sock", 1000);
      const codex = plantSocket(dir, "codex-s1.sock", 4000);
      expect(resolveSendTarget("s1", { sessionsDir: dir, statMtime })).toEqual({
        agent: "codex",
        id: "s1",
        socketPath: codex,
      });
      expect(resolveSendTarget("claude-s1", { sessionsDir: dir, statMtime })).toMatchObject({ agent: "claude", id: "s1" });
      expect(resolveSendTarget("s2", { sessionsDir: dir, statMtime })).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("自定义 .sock 路径：存在直用，不存在 undefined", () => {
    const { dir, cleanup } = tempSessionsDir();
    try {
      const custom = plantSocket(dir, "custom.sock", 1000);
      expect(resolveSendTarget(custom, { sessionsDir: dir, statMtime })).toEqual({
        agent: "(custom)",
        id: "custom",
        socketPath: custom,
      });
      expect(resolveSendTarget(join(dir, "missing.sock"), { sessionsDir: dir, statMtime })).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("空目录 / 目录不存在 → undefined", () => {
    const { dir, cleanup } = tempSessionsDir();
    try {
      expect(resolveSendTarget(undefined, { sessionsDir: dir, statMtime })).toBeUndefined();
      expect(resolveSendTarget("latest", { sessionsDir: join(dir, "nope"), statMtime })).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

// ── 注入请求处置 ────────────────────────────────────────────────────

describe("handleSendRequest", () => {
  const decoder = new TextDecoder();

  test("clearBuffer：先 0x15 再 text+\\r", () => {
    const injected: Uint8Array[] = [];
    const outcome = handleSendRequest(JSON.stringify({ text: "hi", clearBuffer: true }), (data) => injected.push(data));
    expect(outcome).toEqual({ ok: true });
    expect(injected).toHaveLength(2);
    expect(injected[0]).toEqual(new Uint8Array([CLEAR_BUFFER_BYTE]));
    expect(decoder.decode(injected[1]!)).toBe("hi\r");
  });

  test("缺省不清行；坏 JSON / 缺 text 拒绝", () => {
    const injected: Uint8Array[] = [];
    expect(handleSendRequest(JSON.stringify({ text: "hi" }), (data) => injected.push(data))).toEqual({ ok: true });
    expect(decoder.decode(injected[0]!)).toBe("hi\r");
    expect(handleSendRequest("not-json", () => {}).ok).toBe(false);
    expect(handleSendRequest(JSON.stringify({ clearBuffer: true }), () => {}).ok).toBe(false);
    expect(handleSendRequest(JSON.stringify({ text: 42 }), () => {}).ok).toBe(false);
  });
});

// ── 真 unix socket roundtrip ────────────────────────────────────────

describe("startInjectionServer roundtrip", () => {
  const dirs: string[] = [];
  afterAll(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  test("客户端一行请求 → 注入字节 + {\"ok\":true} 回执；close 后 unlink", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zu-send-rt-"));
    dirs.push(dir);
    const socketPath = join(dir, "sessions", "claude", "claude-abc.sock"); // 目录不存在：服务端 recursive 建
    const injected: Uint8Array[] = [];
    const warns: string[] = [];
    const server = startInjectionServer({
      socketPath,
      inject: (data) => injected.push(data),
      warn: (line) => warns.push(line),
    });
    expect(server).toBeDefined();
    expect(warns).toHaveLength(0);
    expect(existsSync(socketPath)).toBe(true);

    // 真客户端：连上写一行，等服务端确认行。
    const reply = await new Promise<string>((resolve, reject) => {
      const decoder = new TextDecoder();
      let buffer = "";
      void Bun.connect({
        unix: socketPath,
        socket: {
          data(socket, chunk: string | Uint8Array): void {
            buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk);
            if (buffer.includes("\n")) {
              resolve(buffer.split("\n")[0]!);
              void socket.end();
            }
          },
          error(_socket, error): void {
            reject(error instanceof Error ? error : new Error(String(error)));
          },
        },
      }).then((socket) => {
        socket.write(`${JSON.stringify({ text: "run tests", clearBuffer: true })}\n`);
      }, reject);
    });

    expect(reply).toBe('{"ok":true}');
    expect(injected).toHaveLength(2);
    expect(injected[0]).toEqual(new Uint8Array([CLEAR_BUFFER_BYTE]));
    expect(new TextDecoder().decode(injected[1]!)).toBe("run tests\r");

    server!.close();
    expect(existsSync(socketPath)).toBe(false);
  });

  test("runSend 端到端：目标解析 → 注入 → exit 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zu-send-e2e-"));
    dirs.push(dir);
    const sessionsDir = join(dir, "sessions");
    const socketPath = join(sessionsDir, "claude-deadbeef.sock");
    const injected: Uint8Array[] = [];
    const server = startInjectionServer({ socketPath, inject: (data) => injected.push(data) });
    try {
      // 通过 sessionsDir 依赖注入走目标解析（agent 前缀最新）。
      const code = await runSend(["--session", "claude", "--clear-buffer", "hello", "world"], {
        sessionsDir,
      });
      expect(code).toBe(0);
      expect(new TextDecoder().decode(injected[0])).toBe(String.fromCharCode(CLEAR_BUFFER_BYTE));
      expect(new TextDecoder().decode(injected[1])).toBe("hello world\r");
    } finally {
      server?.close();
    }
  });

  test("bind 失败降级：返回 undefined + 告警（会话照跑的语义）", () => {
    const dir = mkdtempSync(join(tmpdir(), "zu-send-fail-"));
    dirs.push(dir);
    const socketPath = join(dir, "occupied"); // 先占用成目录 → 准备/绑定阶段失败 → 降级
    mkdirSync(socketPath);
    const warns: string[] = [];
    const server = startInjectionServer({ socketPath, inject: () => {}, warn: (line) => warns.push(line) });
    expect(server).toBeUndefined();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("无注入");
  });

  test("zuSessionId 是 UUID 短侧（8 hex）", () => {
    expect(zuSessionId()).toMatch(/^[0-9a-f]{8}$/);
  });
});

/**
 * zu argv 分发表的单测：合法/非法子命令、建议提示、exit 码、help/version、
 * `zu run` 的多余参数拒绝。全 mock、不真 spawn；run 协议主体（无参数路径）
 * 不在单测里启动（会挂住 stdin），由 smoke 测试与 smoke:dist 覆盖。
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  zuVersion,
  nearestSubcommand,
  routeZuArgv,
  unknownSubcommandMessage,
  zuUsageText,
  zuVersionLine,
} from "./dispatch";

// ── nearestSubcommand（纯函数） ─────────────────────────────────────

describe("nearestSubcommand", () => {
  test("编辑距离 ≤ 2 才建议", () => {
    expect(nearestSubcommand("lunch")).toBe("launch");
    expect(nearestSubcommand("models")).toBe("models");
    expect(nearestSubcommand("modles")).toBe("models");
    expect(nearestSubcommand("sen")).toBe("send");
    expect(nearestSubcommand("runn")).toBe("run");
    expect(nearestSubcommand("disptach")).toBe("dispatch");
    expect(nearestSubcommand("frobnicate")).toBeUndefined();
    expect(nearestSubcommand("")).toBeUndefined();
  });

  test("大小写不敏感", () => {
    expect(nearestSubcommand("RUN")).toBe("run");
  });
});

describe("unknownSubcommandMessage", () => {
  test("合法清单 + 建议", () => {
    const message = unknownSubcommandMessage("lunch");
    expect(message).toContain("未知的 zu 子命令：lunch");
    expect(message).toContain("run, launch, models, send, dispatch");
    expect(message).toContain("是不是想要 launch?");
  });

  test("没有像的就不建议", () => {
    expect(unknownSubcommandMessage("zzzzzz")).not.toContain("是不是想要");
  });
});

// ── routeZuArgv（分发表） ───────────────────────────────────────────

function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    lines.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stderr.write;
  return { lines, restore: () => (process.stderr.write = original) };
}

function captureStdout(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    lines.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stdout.write;
  return { lines, restore: () => (process.stdout.write = original) };
}

describe("routeZuArgv", () => {
  test("未知子命令 → exit 2 + 清单 + 建议", async () => {
    const captured = captureStderr();
    try {
      expect(await routeZuArgv(["lunch"])).toBe(2);
    } finally {
      captured.restore();
    }
    expect(captured.lines.join("")).toContain("是不是想要 launch?");
  });

  test("无建议的未知子命令 → exit 2", async () => {
    const captured = captureStderr();
    try {
      expect(await routeZuArgv(["zzzzzzzzz"])).toBe(2);
    } finally {
      captured.restore();
    }
    expect(captured.lines.join("")).toContain("合法子命令：");
  });

  test("-h/--help/help → usage 到 stdout，exit 0", async () => {
    for (const head of ["-h", "--help", "help"]) {
      const captured = captureStdout();
      try {
        expect(await routeZuArgv([head])).toBe(0);
      } finally {
        captured.restore();
      }
      expect(captured.lines.join("")).toBe(`${zuUsageText()}\n`);
    }
  });

  test("--version/version → 版本行，exit 0", async () => {
    for (const head of ["--version", "version"]) {
      const captured = captureStdout();
      try {
        expect(await routeZuArgv([head])).toBe(0);
      } finally {
        captured.restore();
      }
      expect(captured.lines.join("")).toBe(`${zuVersionLine()}\n`);
    }
  });

  test("版本行形如 zu <版本> (pi-coding-agent <PI_SDK_VERSION>)；测试环境无 define → dev", () => {
    // 版本是构建期 --define 注入（scripts/build.mjs，对齐 git-tag 单一事实源
    // th_A7YDBQ）；bun test 直跑源码没有 define，zuVersion() 回落 "dev"。
    expect(zuVersionLine()).toBe(`zu dev (pi-coding-agent 1.10.0)`);
    // version.ts 的源码常量与这里引用的是同一份（防手滑写死）
    const versionSource = readFileSync(join(import.meta.dir, "..", "version.ts"), "utf8");
    expect(versionSource).toContain('PI_SDK_VERSION = "1.10.0"');
  });

  test("zu run 带多余参数 → exit 2（不进协议循环）", async () => {
    const captured = captureStderr();
    try {
      expect(await routeZuArgv(["run", "extra"])).toBe(2);
    } finally {
      captured.restore();
    }
    const text = captured.lines.join("");
    expect(text).toContain('"type":"error"');
    expect(text).toContain("zu run 不接受参数");
  });

  test("send 缺文本 → exit 2（解析层拒绝，不碰 fs）", async () => {
    const captured = captureStderr();
    try {
      expect(await routeZuArgv(["send"])).toBe(2);
    } finally {
      captured.restore();
    }
    expect(captured.lines.join("")).toContain('"code":"send-failed"');
  });

  test("models 未知旗标 → exit 2", async () => {
    const captured = captureStderr();
    try {
      expect(await routeZuArgv(["models", "--wat"])).toBe(2);
    } finally {
      captured.restore();
    }
    expect(captured.lines.join("")).toContain("unknown option: --wat");
  });

  test("launch 未知 agent → exit 2 列合法值", async () => {
    const captured = captureStderr();
    try {
      expect(await routeZuArgv(["launch", "--agent", "cursor"])).toBe(2);
    } finally {
      captured.restore();
    }
    expect(captured.lines.join("")).toContain("claude, codex, copilot");
  });
});

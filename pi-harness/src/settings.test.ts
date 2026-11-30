/**
 * `~/.steer/settings.json` 由应用写，这里只读。要紧的契约：文件坏了或不在，
 * 会话照样能起；`disabledExtensions` 是唯一会变成行为的键。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readZuSettings, ZU_SETTINGS_FILE, zuStateDir } from "./settings";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** 形如 `~/.pi/agent` 的 agent 目录，可选地在状态目录里放设置。 */
function sandbox(settings?: string): { agentDir: string; stateDir: string } {
  const root = mkdtempSync(join(tmpdir(), "zu-settings-"));
  roots.push(root);
  const agentDir = join(root, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  if (settings !== undefined) {
    const stateDir = zuStateDir(agentDir);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, ZU_SETTINGS_FILE), settings);
  }
  return { agentDir, stateDir: zuStateDir(agentDir) };
}

describe("zuStateDir", () => {
  const previous = process.env.STEER_STATE_DIR;
  beforeEach(() => { delete process.env.STEER_STATE_DIR; });
  afterEach(() => {
    if (previous === undefined) delete process.env.STEER_STATE_DIR;
    else process.env.STEER_STATE_DIR = previous;
  });

  test("没有覆盖时从 agent 目录派生旧根", () => {
    expect(zuStateDir("/home/me/.pi/agent")).toBe("/home/me/.pi/zu");
  });

  test("应用注入 STEER_STATE_DIR 时用它", () => {
    process.env.STEER_STATE_DIR = "/home/me/.steer";
    expect(zuStateDir("/home/me/.pi/agent")).toBe("/home/me/.steer");
  });
});

describe("readZuSettings", () => {
  test("文件缺失表示什么都没关", async () => {
    const { agentDir } = sandbox();
    expect(await readZuSettings(agentDir)).toEqual({ disabled: new Set(), raw: {} });
  });

  test("坏文件被忽略，不抛", async () => {
    const { agentDir } = sandbox("{ not json");
    expect((await readZuSettings(agentDir)).disabled.size).toBe(0);
  });

  test("JSON 值不是对象时忽略", async () => {
    const { agentDir } = sandbox("[1, 2, 3]");
    const read = await readZuSettings(agentDir);
    expect(read.disabled.size).toBe(0);
    expect(read.raw).toEqual({});
  });

  test("disabledExtensions 不是数组时忽略", async () => {
    const { agentDir } = sandbox(JSON.stringify({ disabledExtensions: "todos" }));
    expect((await readZuSettings(agentDir)).disabled.size).toBe(0);
  });

  test("字符串数组变成关闭集；垃圾条目丢掉", async () => {
    const { agentDir } = sandbox(JSON.stringify({ disabledExtensions: ["todos", 7, "", null, " ask "] }));
    expect([...(await readZuSettings(agentDir)).disabled].sort()).toEqual(["ask", "todos"]);
  });

  test("其他键留在 raw 里，但不决定任何行为", async () => {
    const { agentDir } = sandbox(JSON.stringify({ sidebarWidth: 232, disabledExtensions: [] }));
    expect((await readZuSettings(agentDir)).raw).toEqual({ sidebarWidth: 232, disabledExtensions: [] });
  });
});

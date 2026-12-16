/**
 * `~/.steer/settings.json` 由应用写，这里只读。要紧的契约：文件坏了或不在，
 * 会话照样能起；`disabledExtensions` 是唯一会变成行为的键。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readZuSettings, CHAT_DIR_NAME, chatCwd, ZU_SETTINGS_FILE, zuStateDir } from "./settings";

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

describe("chatCwd", () => {
  const previous = process.env.STEER_STATE_DIR;
  beforeEach(() => { delete process.env.STEER_STATE_DIR; });
  afterEach(() => {
    if (previous === undefined) delete process.env.STEER_STATE_DIR;
    else process.env.STEER_STATE_DIR = previous;
  });

  test("没有覆盖时落 ~/.steer/__chat__（宿主状态根的缺省），不按 agent 目录派生", () => {
    expect(chatCwd()).toBe(join(homedir(), ".steer", "__chat__"));
    expect(CHAT_DIR_NAME).toBe("__chat__");
  });

  test("应用注入 STEER_STATE_DIR 时与 zuStateDir 同源：状态根下挂 __chat__", () => {
    process.env.STEER_STATE_DIR = "/home/me/.steer";
    expect(chatCwd()).toBe("/home/me/.steer/__chat__");
  });
});

describe("readZuSettings", () => {
  // 单独跑本文件（不经预载）也不能读/写开发机的 ~/.steer：与 zuStateDir 组
  // 同一套保存/恢复（issues-1209 issue_6）
  const previousStateDir = process.env.STEER_STATE_DIR;
  beforeEach(() => { delete process.env.STEER_STATE_DIR; });
  afterEach(() => {
    if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
    else process.env.STEER_STATE_DIR = previousStateDir;
  });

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

/**
 * golden 双向锁定（docs/subapp-framework.md §5.5）：同一份夹具
 * tests/fixtures/settings-golden.json，C++ settings_store_test 断言写侧产物
 * 逐字节等于它，这里断言读侧解释一致——两侧对同一份文件负责。写侧按
 * topLevel 提升规则把 disabledExtensions 落根键（错位到 pi.disabledExtensions
 * 会静默失效），读侧只认 raw["disabledExtensions"]；未知键（顶层 sidebarWidth
 * 与应用分区 pi）宽容留在 raw。
 */
describe("settings golden（与 C++ 写侧共享夹具）", () => {
  const previousStateDir = process.env.STEER_STATE_DIR;
  beforeEach(() => { delete process.env.STEER_STATE_DIR; });
  afterEach(() => {
    if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
    else process.env.STEER_STATE_DIR = previousStateDir;
  });

  test("读侧解释写侧产物：topLevel disabledExtensions 生效、未知键宽容", async () => {
    const golden = readFileSync(
      join(import.meta.dir, "..", "..", "tests", "fixtures", "settings-golden.json"),
      "utf8",
    );
    const { agentDir } = sandbox(golden);
    const read = await readZuSettings(agentDir);
    expect([...read.disabled].sort()).toEqual(["queue", "todos"]);
    expect(read.raw).toEqual(JSON.parse(golden));
  });
});

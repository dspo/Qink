/**
 * pi-env 的契约：PI_CODING_AGENT_DIR 的缺省推导（SDK 在 import 时读它，宿主不再替它
 * 算），以及 main.ts 把这份赋值排在一切 SDK import 之前的结构保证。
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  PI_AGENT_DIR_ENV,
  STEER_PI_AGENT_DIR_ENV,
  defaultPiAgentDir,
  ensurePiAgentDir,
} from "./pi-env";

describe("ensurePiAgentDir", () => {
  test("两个变量都没设：写进 ~/.pi/agent（SDK 自己的缺省）", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(ensurePiAgentDir(env)).toBe(join(homedir(), ".pi", "agent"));
    expect(env[PI_AGENT_DIR_ENV]).toBe(join(homedir(), ".pi", "agent"));
    expect(env[STEER_PI_AGENT_DIR_ENV]).toBeUndefined();
  });

  test("宿主指了 STEER_PI_AGENT_DIR：它成为 PI_CODING_AGENT_DIR 的缺省", () => {
    const env: NodeJS.ProcessEnv = { [STEER_PI_AGENT_DIR_ENV]: " /tmp/selftest/agent " };
    expect(ensurePiAgentDir(env)).toBe("/tmp/selftest/agent");
    expect(env[PI_AGENT_DIR_ENV]).toBe("/tmp/selftest/agent");
  });

  test("PI_CODING_AGENT_DIR 已显式设置：SDK 自己的变量优先，STEER_PI_AGENT_DIR 不抢", () => {
    const env: NodeJS.ProcessEnv = { [PI_AGENT_DIR_ENV]: "/explicit/agent", [STEER_PI_AGENT_DIR_ENV]: "/other/agent" };
    expect(ensurePiAgentDir(env)).toBe("/explicit/agent");
    expect(env[PI_AGENT_DIR_ENV]).toBe("/explicit/agent");
  });

  test("空白串视同未设；幂等：第二次调不改值", () => {
    const env: NodeJS.ProcessEnv = { [PI_AGENT_DIR_ENV]: "   " };
    expect(ensurePiAgentDir(env)).toBe(join(homedir(), ".pi", "agent"));
    expect(ensurePiAgentDir(env)).toBe(join(homedir(), ".pi", "agent"));
    expect(defaultPiAgentDir(env)).toBe(join(homedir(), ".pi", "agent"));
  });

  test("本模块被求值时进程环境已经有 PI_CODING_AGENT_DIR（先于任何 SDK import 的那份赋值）", () => {
    // 测试预载把它钉到临时目录；这里只断言「有值」——预载设的或本模块写的都算
    expect(typeof process.env[PI_AGENT_DIR_ENV]).toBe("string");
    expect(process.env[PI_AGENT_DIR_ENV]?.length).toBeGreaterThan(0);
  });
});

describe("main.ts 的 import 序", () => {
  test("第一行 import 是 ./pi-env：SDK 在 import 时读 PI_CODING_AGENT_DIR，赋值必须排在它前面", () => {
    const source = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
    const imports = [...source.matchAll(/^import\s[^;]*;$/gm)].map((match) => match[0]);
    expect(imports[0]).toBe('import "./pi-env";');
    // pi-env 自己不许静态引 SDK（否则它就成了「SDK 先求值」的那条路）
    const piEnv = readFileSync(new URL("./pi-env.ts", import.meta.url), "utf8");
    expect(/^import\s[^;]*pi-coding-agent/m.test(piEnv)).toBe(false);
  });
});

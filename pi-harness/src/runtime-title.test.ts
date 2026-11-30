/**
 * 真 SDK：会话标题的扩展开关（评审 S1）。启用：首个 prompt 写权威条目、
 * 改名走 custom；关掉：不建写面、不跑 sidecar（不花用户的钱），
 * set_session_name 回落 Pi 原生——开关只关自动命名，不剥夺用户改名。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { PiSessionRuntime } from "./runtime";
import { ZU_SETTINGS_FILE, zuStateDir } from "./settings";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function fixture(prefix: string, disabled: boolean): { agentDir: string; cwd: string } {
  const root = tempDir(prefix);
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  if (disabled) {
    const stateDir = zuStateDir(agentDir);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, ZU_SETTINGS_FILE), JSON.stringify({ disabledExtensions: ["title"] }));
  }
  return { agentDir, cwd };
}

interface WireEntry {
  type?: string;
  entry?: { customType?: string; data?: { source?: string; title?: string } };
  name?: string;
}

function papers(emitted: string[]): WireEntry[] {
  return emitted.map((line) => {
    try {
      return JSON.parse(line) as WireEntry;
    } catch {
      return {};
    }
  });
}

const titleEntries = (emitted: string[]) =>
  papers(emitted).filter((o) => o.type === "entry_appended" && o.entry?.customType === "zu.session_title");

describe("真 SDK：会话标题扩展开关", () => {
  test("启用：首个 prompt 写 first_input 权威条目，改名落 custom", async () => {
    const { agentDir, cwd } = fixture("zu-title-on-", false);
    const emitted: string[] = [];
    const runtime = await PiSessionRuntime.attach({
      id: "title-on",
      cwd,
      agentDir,
      out: (line) => emitted.push(line),
      log: () => {},
      trusted: true,
    });
    const session = (runtime as unknown as { session: AgentSession }).session;

    // 无凭据时 turn 本身会失败，但 first_input 窗口在 prompt 受理前就开
    runtime.handleLetter('{"id":"1","type":"prompt","message":"第一个问题"}');
    await waitFor(() => titleEntries(emitted).some((o) => o.entry?.data?.source === "first_input"), "first_input 条目");
    expect(titleEntries(emitted)[0].entry?.data?.title).toBe("第一个问题");

    runtime.handleLetter('{"id":"2","type":"set_session_name","name":"用户改名"}');
    await waitFor(() => titleEntries(emitted).some((o) => o.entry?.data?.source === "custom"), "custom 条目");
    expect(session.sessionName).toBe("用户改名");
    runtime.dispose();
  });

  test("关掉 title：不写权威条目、不跑 sidecar，set_session_name 直落原生", async () => {
    const { agentDir, cwd } = fixture("zu-title-off-", true);
    const emitted: string[] = [];
    const logs: string[] = [];
    const runtime = await PiSessionRuntime.attach({
      id: "title-off",
      cwd,
      agentDir,
      out: (line) => emitted.push(line),
      log: (line) => logs.push(line),
      trusted: true,
    });
    const session = (runtime as unknown as { session: AgentSession }).session;

    runtime.handleLetter('{"id":"1","type":"prompt","message":"第一个问题"}');
    await settle();
    expect(titleEntries(emitted)).toHaveLength(0);
    // sidecar 根本没启动（不是启动后失败）
    expect(logs.some((line) => line.includes("title sidecar"))).toBe(false);

    runtime.handleLetter('{"id":"2","type":"set_session_name","name":"原生改名"}');
    await waitFor(
      () => papers(emitted).some((o) => o.type === "session_info_changed" && o.name === "原生改名"),
      "session_info_changed",
    );
    expect(session.sessionName).toBe("原生改名");
    expect(titleEntries(emitted)).toHaveLength(0);
    runtime.dispose();
  });
});

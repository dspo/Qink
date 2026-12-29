/**
 * economizer 管理面协议测试：/process economizer.status / restoreTool / forgetFact 与
 * 频道 economizer 查询；faux provider、无网络。
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, test } from "bun:test";
import { openPianoHarness } from "../harness";
import { openPianoServer, type PianoServer } from "../server";
import { createEventSink } from "../server/events";

const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];
let idCounter = 0;

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

async function call(server: PianoServer, op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const reply = await server.handleControl(JSON.stringify({ op, id: ++idCounter, ...args }));
  expect(reply).toBeDefined();
  return JSON.parse(reply!) as Record<string, unknown>;
}

describe("economizer 管理面协议 op", () => {
  test("status / restoreTool / forgetFact 走 /process，频道 economizer 返回 notice/judge 字段", async () => {
    const stateRoot = await tempDir("piano-econ-admin-");
    const agentDir = await tempDir("piano-econ-admin-agent-");
    const workspace = await tempDir("piano-econ-admin-ws-");
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
    const models = createModels();
    models.setProvider(faux.provider);
    await writeFile(
      join(agentDir, "economizer.json"),
      JSON.stringify({ microskills: "envfacts", toolprune: false, loopguard: false, loopguardJudge: false }),
      "utf8",
    );
    const piano = await openPianoHarness({ stateRoot, agentDir, models, userSkillsDir: "", mcp: false });
    // <agentDir>/economizer.json 进入生产配置面（main.ts 无需传 options）
    expect(piano.economizer.config.microskills).toBe("envfacts");
    expect(piano.economizer.config.toolprune).toBe(false);
    expect(piano.economizer.config.loopguard).toBe(false);
    expect(piano.economizer.config.loopguardJudge).toBe(false);
    const server = openPianoServer(piano, { events: createEventSink(), selfcheck: async () => ({ ok: true }) });
    try {
      const status = await call(server, "economizer.status", { cwd: workspace });
      expect(status.ok).toBe(true);
      expect(typeof status.repo).toBe("string");
      expect(status.microskills).toBeDefined();
      expect(status.toolprune).toBeDefined();
      expect(status.loopguard).toBeDefined();

      const missing = await call(server, "economizer.status", {});
      expect(missing.ok).toBe(false);

      const restored = await call(server, "economizer.restoreTool", { cwd: workspace, tool: "extra_tool" });
      expect(restored.ok).toBe(true);
      expect(restored.restored).toBe(true);

      const forgotten = await call(server, "economizer.forgetFact", { cwd: workspace, factId: "nope" });
      expect(forgotten.ok).toBe(true);
      expect(forgotten.forgotten).toBe(false);

      // 频道 economizer 查询
      const created = await call(server, "conversations.create", {
        cwd: workspace,
        model: { provider: "faux", modelId: "faux-1" },
      });
      const convId = (created.conversation as { id: number }).id;
      const frames: { address: string; payload: string }[] = [];
      server.events.subscribe((message) => frames.push({ address: message.address, payload: message.payload }));
      server.openChannel("ch-econ");
      const send = async (op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
        const id = ++idCounter;
        await server.handleChannel("ch-econ", JSON.stringify({ op, id, ...args }));
        const parsed = frames
          .map((frame) => JSON.parse(frame.payload) as Record<string, unknown>)
          .filter((msg) => msg.op === op && msg.id === id && typeof msg.ok === "boolean")
          .at(-1);
        expect(parsed).toBeDefined();
        return parsed!;
      };
      await send("attach", { conversationId: convId });
      const statusReply = await send("economizer");
      expect(statusReply.ok).toBe(true);
      expect(statusReply.notice).toBeNull();
      expect(statusReply.judge).toBeNull();
    } finally {
      await server.close();
      await piano.close(context);
    }
  }, 30_000);
});

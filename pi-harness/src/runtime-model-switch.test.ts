/**
 * 运行中切模型回归（issue_3）：切换只对下一个 LLM 请求生效，在途步骤不动。
 *
 * 决策（2026-12-10）：run 进行中的 set_model 不得打断正在流式的步骤；当前
 * 步骤收口后，同一 run 的下一个 LLM 请求读到新选择。现状依赖 SDK 两个内部
 * 行为——setModel 只改 agent.state.model 并落 model_change 条目（不 abort、
 * 不碰队列），每步 prepareRequest 投影都读 state.model——SDK 升级可能悄悄
 * 变掉，这里经真 runtime 的 RPC 面（与 app 同一条路径）+ 本机假 provider
 * 把语义钉住。
 *
 * 窗口保持：provider 把首个响应的 SSE 流挂在测试的闩上（先吐 role 块证明
 * 流已开，放行后才发 tool_calls 收口）。set_model 应答回来时请求 #1 一定
 * 仍在流式中——同步全靠闩与应答配对，不用 sleep。
 *
 * 模型用普通（非 virtual）模型，不与 SDK 的虚拟模型路由分支耦合。
 *
 * 纪律：夹具全在临时目录；HOME / PI_CODING_AGENT_DIR / STEER_STATE_DIR 都
 * 指到临时根，绝不读真实 ~/.pi 与 ~/.steer。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { PiSessionRuntime } from "./runtime";
import { ZU_SETTINGS_FILE, zuStateDir } from "./settings";

const roots: string[] = [];
const envKeys = ["PI_CODING_AGENT_DIR", "STEER_STATE_DIR", "HOME"] as const;
let savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>> = {};

afterEach(() => {
  // 只在本次测试保存过时恢复：不经过保存的用例（纯函数断言）跑完后 savedEnv 为空，
  // 无条件恢复会把上一轮恢复好的值（含预载钉的 PI_CODING_AGENT_DIR）当"原本不存在"
  // 删掉，殃及同 worker 里后续文件——bun test 的文件共享 process.env。
  if (Object.keys(savedEnv).length > 0) {
    for (const key of envKeys) {
      const previous = savedEnv[key];
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    savedEnv = {};
  }
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

// ── 本机假 provider：记录每个请求体；holdFirst 时请求 #1 挂闩 ──

interface ScriptedProvider {
  port: number;
  close: () => void;
  requests: Array<Record<string, unknown>>;
  /** 放行被挂起的请求 #1（只有 holdFirst 时存在） */
  release: (index: number) => void;
}

/**
 * @param holdFirst true：请求 #1 先吐 role 块再挂闩等放行，放行后以 probe
 *   工具调用收口（场景 A：同一 run 续步）；false：所有请求立即以文本收口
 *   （场景 B 不需要窗口，也不用工具循环）。
 */
function startScriptedProvider(holdFirst: boolean): ScriptedProvider {
  const requests: Array<Record<string, unknown>> = [];
  const latches: Array<() => void> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const body = (await request.json()) as Record<string, unknown>;
      const index = requests.length;
      requests.push(body);
      const model = typeof body.model === "string" ? body.model : "?";
      const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
      const base = { id: "chatcmpl-switch", object: "chat.completion.chunk", created: 0, model };
      const headers = { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" };
      if (index === 0 && holdFirst) {
        // 场景 A 专用：先吐 role 块证明流已开，再挂在闩上等放行——放行前
        // 这条 LLM 请求始终「在途」，为「运行中切换」提供确定性窗口。
        const encoder = new TextEncoder();
        const held = new Promise<void>((resolve) => {
          latches[index] = resolve;
        });
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(
              encoder.encode(
                chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }),
              ),
            );
            await held;
            controller.enqueue(
              encoder.encode(
                chunk({
                  ...base,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: "assistant",
                        tool_calls: [{ index: 0, id: "call_probe", type: "function", function: { name: "probe", arguments: "{}" } }],
                      },
                      finish_reason: null,
                    },
                  ],
                }),
              ),
            );
            controller.enqueue(encoder.encode(chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers });
      }
      // 其余请求：立即回一条文本收口（请求 #2 起走工具循环续步或新消息）
      const bodyText =
        chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] }) +
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        "data: [DONE]\n\n";
      return new Response(bodyText, { headers });
    },
  });
  return {
    port: server.port ?? 0,
    close: () => server.stop(true),
    requests,
    release: (index: number) => latches[index]?.(),
  };
}

// ── 受控工具：立即返回，让请求 #1 以 tool_calls 收口 → 同一 run 续步 ──

function probeExtension(): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.registerTool({
      name: "probe",
      label: "Probe",
      description: "Controlled tool for model-switch regression: returns immediately.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text" as const, text: "probe done" }], details: {} }),
    });
  };
}

// ── 夹具：临时根 + 三个普通模型（subs-a / subs-b / subs-c）+ 关 title ──

interface Fixture {
  root: string;
  agentDir: string;
  cwd: string;
  provider: ScriptedProvider;
}

function fixture(prefix: string, holdFirst: boolean): Fixture {
  const root = tempDir(prefix);
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  for (const key of envKeys) savedEnv[key] = process.env[key];
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.STEER_STATE_DIR = join(root, "state");
  process.env.HOME = join(root, "home");
  mkdirSync(join(root, "home"), { recursive: true });
  const stateDir = zuStateDir(agentDir);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, ZU_SETTINGS_FILE), JSON.stringify({ disabledExtensions: ["title"] }));
  // 初始模型钉到 subs-a：不配时 SDK 会挑内置 catalog 的模型，断言不确定
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "subs", defaultModel: "subs-a" }),
  );
  const provider = startScriptedProvider(holdFirst);
  const model = (id: string) => ({
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        subs: {
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [model("subs-a"), model("subs-b"), model("subs-c")],
        },
      },
    }),
  );
  return { root, agentDir, cwd, provider };
}

// ── RPC 面：与 app 同一条路径（handleLetter → dispatch → reply） ──

interface WirePaper {
  id?: string;
  type?: string;
  command?: string;
  success?: boolean;
  data?: Record<string, unknown>;
  error?: string;
}

function papers(emitted: string[]): WirePaper[] {
  return emitted.map((line) => {
    try {
      return JSON.parse(line) as WirePaper;
    } catch {
      return {};
    }
  });
}

let rpcSeq = 0;

/** 发一条命令并等它的应答（handleLetter 异步 dispatch，应答按 id 配对）。 */
async function rpc(
  runtime: PiSessionRuntime,
  emitted: string[],
  payload: Record<string, unknown>,
): Promise<WirePaper> {
  const id = `rpc-${++rpcSeq}`;
  runtime.handleLetter(JSON.stringify({ id, ...payload }));
  await waitFor(
    () => papers(emitted).some((paper) => paper.type === "response" && paper.id === id),
    `response for ${String(payload.type)}`,
  );
  return papers(emitted).find((paper) => paper.type === "response" && paper.id === id)!;
}

async function attach(fx: Fixture, emitted: string[]): Promise<PiSessionRuntime> {
  return PiSessionRuntime.attach({
    id: "model-switch",
    cwd: fx.cwd,
    agentDir: fx.agentDir,
    out: (line) => emitted.push(line),
    log: () => {},
    trusted: true,
    extensionFactories: [probeExtension()],
  });
}

// ── 会话条目：get_entries 快照的读取面 ──

interface WireEntry {
  type?: string;
  message?: { role?: string; provider?: string; model?: string };
  provider?: string;
  modelId?: string;
}

/** 条目顺序的失败可读性：把快照压成一行「type(role/model)」序列。 */
function dumpEntries(entries: WireEntry[]): string {
  return entries
    .map((entry) => {
      if (entry.type === "message") return `message(${entry.message?.role ?? "?"}/${entry.message?.model ?? "?"})`;
      if (entry.type === "model_change") return `model_change(${entry.provider}/${entry.modelId})`;
      return String(entry.type ?? "?");
    })
    .join(" → ");
}

describe("运行中切模型（issue_3）", () => {
  test("请求 #1 流式中切 A→B：当前步骤记 A，同一 run 的下一请求用 B", async () => {
    const fx = fixture("zu-switch-midrun-", true);
    try {
      const emitted: string[] = [];
      const runtime = await attach(fx, emitted);
      const before = await rpc(runtime, emitted, { type: "get_state" });
      expect((before.data!.model as { id?: string }).id).toBe("subs-a");

      void rpc(runtime, emitted, { type: "prompt", message: "跑一下 probe" }).catch(() => {});
      // 请求 #1 已到达且流还挂在闩上——此刻的 set_model 就是「运行中切换」
      await waitFor(() => fx.provider.requests.length === 1, "请求 #1 到达");
      const switched = await rpc(runtime, emitted, { type: "set_model", provider: "subs", modelId: "subs-b" });
      expect(switched.success).toBe(true);
      // 应答成功即 setModel 已完成（state.model=B、model_change 已落）；
      // 此刻流 #1 必然仍挂起（放行只在下一行）——在途步骤未被打断。
      fx.provider.release(0);

      // 同一 run 的续步（probe 工具跑完 → 下一请求）读到新模型
      await waitFor(() => fx.provider.requests.length === 2, "请求 #2 到达");
      const requestModels = [fx.provider.requests[0]!.model, fx.provider.requests[1]!.model];
      expect(requestModels).toEqual(["subs-a", "subs-b"]);
      // 且只有一个 run 收口：切换没有制造第二次 run
      await waitFor(() => papers(emitted).some((paper) => paper.type === "agent_settled"), "本轮收口");
      expect(papers(emitted).filter((paper) => paper.type === "agent_settled")).toHaveLength(1);

      const snapshot = await rpc(runtime, emitted, { type: "get_entries" });
      const entries = (snapshot.data!.entries as WireEntry[]).filter((entry) => entry !== undefined);
      // 步骤 1 助手消息记 A（在途步骤不动）；步骤 2 记 B
      const assistants = entries.filter((entry) => entry.type === "message" && entry.message?.role === "assistant");
      expect(assistants).toHaveLength(2);
      expect([assistants[0]!.message!.provider, assistants[0]!.message!.model]).toEqual(["subs", "subs-a"]);
      expect(assistants[1]!.message!.model).toBe("subs-b");
      // model_change 条目记 B，恰一条；位置即证据：切换发生在步骤 1 流式中
      //（助手消息要等 message_end 才落盘），所以 B 的条目落在用户消息之后、
      // 步骤 1 助手消息之前。这个顺序值得钉：pi-app 转录里模型切换分隔行的
      // 落点规则正依赖它（在途的旧模型消息要留在分隔行上方，见
      // docs/pi-app-v2-design.md §7）——它变了，那条规则就得跟着改。
      const changes = entries.filter((entry) => entry.type === "model_change" && entry.modelId === "subs-b");
      expect(changes).toHaveLength(1);
      const changeIndex = entries.indexOf(changes[0]!);
      const userIndex = entries.findIndex((entry) => entry.type === "message" && entry.message?.role === "user");
      const firstAssistantIndex = entries.indexOf(assistants[0]!);
      // 序列并进断言里：位置不对时 received 就是带序号的完整快照
      expect([
        userIndex < changeIndex && changeIndex < firstAssistantIndex,
        dumpEntries(entries),
      ]).toEqual([true, expect.any(String)]);
      runtime.dispose();
    } finally {
      fx.provider.close();
    }
  }, 30_000);

  test("空闲时切 A→C：下一条消息的请求直接用 C", async () => {
    const fx = fixture("zu-switch-idle-", false);
    try {
      const emitted: string[] = [];
      const runtime = await attach(fx, emitted);
      const switched = await rpc(runtime, emitted, { type: "set_model", provider: "subs", modelId: "subs-c" });
      expect(switched.success).toBe(true);
      void rpc(runtime, emitted, { type: "prompt", message: "打个招呼" }).catch(() => {});
      await waitFor(() => fx.provider.requests.length === 1, "请求到达");
      expect(fx.provider.requests[0]!.model).toBe("subs-c");
      await waitFor(() => papers(emitted).some((paper) => paper.type === "agent_settled"), "本轮收口");
      runtime.dispose();
    } finally {
      fx.provider.close();
    }
  }, 30_000);
});

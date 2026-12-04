/**
 * 队列消费语义（issue_8）：真 SDK + 本机假 provider 的集成验证。
 *
 * 三件拍板语义：
 * 1. 装配即 steeringMode/followUpMode="all"（内存直设，get_state 如实）；
 * 2. 步结束全部引导一批注入、轮结束全部排队一批续跑（不逐条滴灌）；
 * 3. 打断只发当前一条：待引导/排队 park 进账本，打断轮消费不到；settle 后
 *    restore 保序放回，应答带引导终表（restore 先于应答）。
 *
 * 纪律：所有夹具用临时目录；PI_CODING_AGENT_DIR / STEER_STATE_DIR 都指到
 * 临时根，绝不写真实 ~/.pi/agent。provider 带闸：首个请求挂起直到开闸或
 * abort，测试据此在「轮在途」的确定窗口里入队/打断。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiSessionRuntime } from "./runtime";
import { ZU_SETTINGS_FILE, zuStateDir } from "./settings";

const roots: string[] = [];
const envKeys = ["PI_CODING_AGENT_DIR", "STEER_STATE_DIR"] as const;
let savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>> = {};

afterEach(() => {
  for (const key of envKeys) {
    const previous = savedEnv[key];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  savedEnv = {};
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

/** 请求体里全部消息的纯文本拼接（断言「某句话进没进这次请求的上下文」用）。 */
function requestText(body: { messages?: Array<{ content?: unknown }> }): string {
  return (body.messages ?? [])
    .map((message) => {
      const content = message.content;
      if (typeof content === "string") return content;
      if (!Array.isArray(content)) return "";
      return content
        .map((block) => (typeof block === "object" && block !== null && (block as { type?: string }).type === "text" ? String((block as { text?: unknown }).text ?? "") : ""))
        .join("");
    })
    .join("\n");
}

interface Provider {
  port: number;
  requests: Array<{ messages?: Array<{ content?: unknown }> }>;
  open: () => void;
  close: () => void;
}

/** 本机假 provider：记录请求体；闸关着时请求挂起（开闸或客户端 abort 解除）。 */
function startProvider(): Provider {
  let gateOpen = false;
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const requests: Provider["requests"] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const body = (await request.json()) as { messages?: Array<{ content?: unknown }> };
      requests.push(body);
      if (!gateOpen) {
        await Promise.race([
          gate,
          new Promise<void>((resolve) => {
            if (request.signal.aborted) resolve();
            else request.signal.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
      }
      const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
      const base = { id: "chatcmpl-q", object: "chat.completion.chunk", created: 0, model: "subs-test" };
      const bodyText =
        chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] }) +
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        "data: [DONE]\n\n";
      return new Response(bodyText, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    },
  });
  return {
    port: server.port ?? 0,
    requests,
    open: () => {
      gateOpen = true;
      releaseGate();
    },
    close: () => server.stop(true),
  };
}

interface Fixture {
  agentDir: string;
  cwd: string;
  provider: Provider;
}

/** 临时根 + 一个文本模型 + 关掉 title（不跑命名 sidecar）。 */
function fixture(prefix: string): Fixture {
  const root = tempDir(prefix);
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  for (const key of envKeys) savedEnv[key] = process.env[key];
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.STEER_STATE_DIR = join(root, "state");
  const stateDir = zuStateDir(agentDir);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, ZU_SETTINGS_FILE), JSON.stringify({ disabledExtensions: ["title"] }));
  const provider = startProvider();
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        subs: {
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [
            {
              id: "subs-test",
              name: "subs-test",
              reasoning: true,
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 1024,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );
  return { agentDir, cwd, provider };
}

interface WirePaper {
  id?: string;
  type?: string;
  command?: string;
  success?: boolean;
  data?: Record<string, unknown>;
  error?: string;
  aborted?: boolean;
  steering?: string[];
  followUp?: string[];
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

async function attach(fx: Fixture, id: string, emitted: string[]): Promise<PiSessionRuntime> {
  const runtime = await PiSessionRuntime.attach({
    id,
    cwd: fx.cwd,
    agentDir: fx.agentDir,
    out: (line) => emitted.push(line),
    log: () => {},
    trusted: true,
  });
  // 无默认模型：显式选上夹具的假 provider 模型，prompt 才能起流
  await rpc(runtime, emitted, { type: "set_model", provider: "subs", modelId: "subs-test" });
  return runtime;
}

function settledCount(emitted: string[]): number {
  return papers(emitted).filter((paper) => paper.type === "agent_settled").length;
}

describe("队列消费语义（issue_8，真 SDK）", () => {
  test("装配即批量模式：get_state 如实回 steeringMode/followUpMode=all", async () => {
    const fx = fixture("zu-q-mode-");
    try {
      const emitted: string[] = [];
      const runtime = await attach(fx, "q-mode", emitted);
      try {
        const state = await rpc(runtime, emitted, { type: "get_state" });
        expect(state.success).toBe(true);
        expect(state.data!.steeringMode).toBe("all");
        expect(state.data!.followUpMode).toBe("all");
      } finally {
        runtime.dispose();
      }
    } finally {
      fx.provider.close();
    }
  });

  test("步结束批量：两条引导同一次续跑注入（不逐条滴灌）", async () => {
    const fx = fixture("zu-q-steer-batch-");
    try {
      const emitted: string[] = [];
      const runtime = await attach(fx, "q-steer-batch", emitted);
      try {
        await rpc(runtime, emitted, { type: "prompt", message: "开工" });
        await waitFor(() => fx.provider.requests.length === 1, "first request");
        await rpc(runtime, emitted, { type: "steer", message: "引导甲" });
        await rpc(runtime, emitted, { type: "steer", message: "引导乙" });
        fx.provider.open();
        await waitFor(() => papers(emitted).some((p) => p.type === "agent_settled"), "settle");
        // 第二次请求（唯一一次续跑）同时带甲与乙
        expect(fx.provider.requests.length).toBe(2);
        const second = requestText(fx.provider.requests[1]);
        expect(second).toContain("引导甲");
        expect(second).toContain("引导乙");
        expect(settledCount(emitted)).toBe(1);
      } finally {
        runtime.dispose();
      }
    } finally {
      fx.provider.close();
    }
  });

  test("轮结束批量：两条排队同一次续跑消费，settle 只发一次", async () => {
    const fx = fixture("zu-q-follow-batch-");
    try {
      const emitted: string[] = [];
      const runtime = await attach(fx, "q-follow-batch", emitted);
      try {
        await rpc(runtime, emitted, { type: "prompt", message: "开工" });
        await waitFor(() => fx.provider.requests.length === 1, "first request");
        await rpc(runtime, emitted, { type: "follow_up", message: "排队丙" });
        await rpc(runtime, emitted, { type: "follow_up", message: "排队丁" });
        fx.provider.open();
        await waitFor(() => papers(emitted).some((p) => p.type === "agent_settled"), "settle");
        expect(fx.provider.requests.length).toBe(2);
        const second = requestText(fx.provider.requests[1]);
        expect(second).toContain("排队丙");
        expect(second).toContain("排队丁");
        expect(settledCount(emitted)).toBe(1);
        // 转录保留多条 user 行粒度（不合并文本单 prompt）
        const messages = await rpc(runtime, emitted, { type: "get_messages" });
        const userTexts = (messages.data!.messages as Array<{ role: string; content: unknown }>)
          .filter((message) => message.role === "user")
          .map((message) =>
            typeof message.content === "string"
              ? message.content
              : (message.content as Array<{ type: string; text?: string }>)
                  .filter((block) => block.type === "text")
                  .map((block) => block.text ?? "")
                  .join(""),
          );
        expect(userTexts).toContain("排队丙");
        expect(userTexts).toContain("排队丁");
      } finally {
        runtime.dispose();
      }
    } finally {
      fx.provider.close();
    }
  });

  test("打断隔离：待引导不进打断轮；settle 后 restore 放回；下一条 prompt 才消费", async () => {
    const fx = fixture("zu-q-interrupt-");
    try {
      const emitted: string[] = [];
      const runtime = await attach(fx, "q-interrupt", emitted);
      try {
        await rpc(runtime, emitted, { type: "prompt", message: "开工" });
        await waitFor(() => fx.provider.requests.length === 1, "first request");
        await rpc(runtime, emitted, { type: "steer", message: "引导甲" });
        // 打断：旧轮 abort → park → 打断 prompt（第二个请求，仍被闸挂起）
        const interruptId = `rpc-${++rpcSeq}`;
        runtime.handleLetter(JSON.stringify({ id: interruptId, type: "_zu/interrupt", message: "停下听我的" }));
        await waitFor(() => fx.provider.requests.length === 2, "interrupt request");
        // 打断轮的上下文只有打断消息，没有被停靠的引导甲
        const interruptText = requestText(fx.provider.requests[1]);
        expect(interruptText).toContain("停下听我的");
        expect(interruptText).not.toContain("引导甲");
        // park 的 queue_update{[],[]} 已发（后端两道清空）
        expect(
          papers(emitted).some((p) => p.type === "queue_update" && p.steering?.length === 0 && p.followUp?.length === 0),
        ).toBe(true);
        // 打断期间新引导入队：它属于打断轮，开闸后被其消费
        await rpc(runtime, emitted, { type: "steer", message: "引导乙" });
        fx.provider.open();
        const reply = await waitFor(
          () => papers(emitted).some((p) => p.type === "response" && p.id === interruptId),
          "interrupt response",
        ).then(() => papers(emitted).find((p) => p.type === "response" && p.id === interruptId)!);
        expect(reply.success).toBe(true);
        // restore 先于应答：应答带的终表只有停靠的甲（乙已被打断轮消费）
        expect(reply.data!.steering).toEqual(["引导甲"]);
        const third = requestText(fx.provider.requests[2]);
        expect(third).toContain("引导乙");
        expect(third).not.toContain("引导甲");
        // 下一条 prompt 起的 run 启动即 poll steering：甲此时才进上下文
        await rpc(runtime, emitted, { type: "prompt", message: "继续" });
        await waitFor(() => fx.provider.requests.length === 4, "next run request");
        expect(requestText(fx.provider.requests[3])).toContain("引导甲");
        const state = await rpc(runtime, emitted, { type: "get_state" });
        expect(state.data!.pendingMessageCount).toBe(0);
      } finally {
        runtime.dispose();
      }
    } finally {
      fx.provider.close();
    }
  });
});

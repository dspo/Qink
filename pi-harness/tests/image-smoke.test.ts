/**
 * 图片链路的真实 runtime 冒烟（Q40）：子进程驱动入口（src/main.ts），给一个
 * 本机假 provider 的 models.json（openai-completions + 流式 SSE），走 /host
 * channel.open → get_state → prompt（带一张小 PNG 的 images）→ get_entries → EOF
 * （线协议 v3：帧地址即频道地址）。
 *
 * 断言三件事：模型目录把 input 报成 text+image；prompt 被受理（success:true,
 * disposition:started）；会话条目里的用户消息保留 image 内容块（SDK 的
 * processImage 可能重编码，所以只比对形状与 base64 非空）。不调真实模型、
 * 不碰网络：假 provider 是本进程里的 Bun.serve，子进程只连 127.0.0.1。
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOST_ROUTE, PROCESS_ROUTE, parseFrame } from "@steer/pi-contracts";

const ENTRY = join(import.meta.dir, "..", "src", "main.ts");
const SESSION_ID = "image-smoke-session";

/** 1×1 透明 PNG：真实可解码的位图，走 SDK 的 processImage 不会炸 */
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** 假 provider：任何请求都回一条流式 assistant 消息（OpenAI chat.completions 形状） */
function startFakeProvider(): { port: number; close: () => void } {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 });
      }
      // 请求体不需要读；回一段最小的流：先一个 text 增量，再 finish_reason=stop
      const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
      const base = { id: "chatcmpl-smoke", object: "chat.completion.chunk", created: 0, model: "smoke-vision" };
      const body =
        chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] }) +
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        "data: [DONE]\n\n";
      return new Response(body, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    },
  });
  return { port: server.port ?? 0, close: () => server.stop(true) };
}

interface ImageSmokeRun {
  exitCode: number | null;
  stdoutLines: string[];
  stderrText: string;
}

async function runImageSmoke(providerPort: number): Promise<ImageSmokeRun> {
  const home = mkdtempSync(join(tmpdir(), "pi-image-smoke-home-"));
  const agentDir = join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const cwd = mkdtempSync(join(tmpdir(), "pi-image-smoke-cwd-"));
  // 假 provider 的模型目录：只有这一个模型，input 声明图片能力；resize 放宽，
  // 小图原样进会话（SDK 与客户端两层归一化都不该动 1×1 PNG）
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        smoke: {
          baseUrl: `http://127.0.0.1:${providerPort}/v1`,
          api: "openai-completions",
          apiKey: "smoke-key",
          models: [
            {
              id: "smoke-vision",
              name: "Smoke Vision",
              input: ["text", "image"],
              inputLimits: { images: { resize: { maxWidth: 4096, maxHeight: 4096, maxBytes: 8_000_000 } } },
              contextWindow: 128000,
              maxTokens: 1024,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );
  const proc = Bun.spawn([process.execPath, ENTRY], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: home,
      PI_CODING_AGENT_DIR: agentDir,
      // 计时拉长：等事件、等条目落盘时不让空闲回收插进来
      STEER_PI_IDLE_MS: "120000",
      STEER_PI_EXIT_MS: "120000",
    },
  });

  const stdoutTextPromise = new Response(proc.stdout).text();
  const send = (line: string): void => {
    proc.stdin.write(line + "\n");
  };
  const letter = (payload: unknown): string => JSON.stringify(payload);
  const route = SESSION_ID;

  send(`${PROCESS_ROUTE} ${letter({ op: "hello" })}`);
  send(`${HOST_ROUTE} ${letter({ op: "channel.open", address: SESSION_ID, params: { cwd } })}`);
  send(`${route} ${letter({ id: "1", type: "get_state" })}`);
  send(
    `${route} ${letter({
      id: "2",
      type: "prompt",
      message: "这张图里有什么？",
      images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
    })}`,
  );
  // 给假 provider 与落盘一点时间：用户消息在 agent.prompt 里先落盘，早于模型请求
  await Bun.sleep(1_500);
  send(`${route} ${letter({ id: "3", type: "get_entries" })}`);
  proc.stdin.end();

  const exitCode = await proc.exited;
  const stderrText = await new Response(proc.stderr).text();
  const stdoutLines = (await stdoutTextPromise)
    .split("\n")
    .filter((line) => line.length > 0);

  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
  return { exitCode, stdoutLines, stderrText };
}

test("真实 runtime 冒烟：带图片的 prompt 被受理，会话条目保留 image 块", async () => {
  const provider = startFakeProvider();
  try {
    const run = await runImageSmoke(provider.port);
    // 失败时 stderr 是唯一线索（runtime 的日志全走这里）
    if (run.exitCode !== 0) throw new Error(`子进程退出码 ${run.exitCode}\n${run.stderrText}`);
    expect(run.exitCode).toBe(0);

    // 会话应答：帧地址就是频道地址（v3 没有 /sessions/ 前缀）
    const responses = run.stdoutLines
      .map((line) => parseFrame(line))
      .filter((frame) => frame.kind === "data" && frame.address === SESSION_ID)
      .map((frame) => JSON.parse(frame.payload) as Record<string, unknown>)
      .filter((message) => message.type === "response");
    const byId = new Map(responses.map((response) => [String(response.id), response]));

    // 模型目录：假 provider 的模型被选中，input 报出图片能力
    const state = byId.get("1");
    expect(state).toMatchObject({ command: "get_state", success: true });
    const stateData = state!.data as { model?: { id?: unknown; input?: unknown } };
    expect(stateData.model?.id).toBe("smoke-vision");
    expect(stateData.model?.input).toEqual(["text", "image"]);

    // prompt 受理：成功、disposition 为 started（不是排队/拒绝）
    const prompt = byId.get("2");
    expect(prompt).toMatchObject({ command: "prompt", success: true });
    expect((prompt!.data as { disposition?: unknown }).disposition).toBe("started");

    // 会话条目：用户消息的 content 里保留图片块（processImage 可能重编码，
    // 所以只验 type/data/mimeType 的形状，不比对原始 base64）
    const entries = byId.get("3");
    expect(entries).toMatchObject({ command: "get_entries", success: true });
    const entryList = (entries!.data as { entries?: Array<Record<string, unknown>> }).entries ?? [];
    const userMessages = entryList
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message as { role?: unknown; content?: unknown })
      .filter((message) => message && message.role === "user");
    expect(userMessages.length).toBe(1);
    const content = userMessages[0]!.content;
    expect(Array.isArray(content)).toBe(true);
    const imageBlocks = (content as Array<Record<string, unknown>>).filter((block) => block.type === "image");
    expect(imageBlocks.length).toBe(1);
    expect(typeof imageBlocks[0]!.data).toBe("string");
    expect((imageBlocks[0]!.data as string).length).toBeGreaterThan(0);
    expect(String(imageBlocks[0]!.mimeType)).toStartWith("image/");
  } finally {
    provider.close();
  }
}, 30_000);

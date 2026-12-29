/**
 * 首条消息前的模型/档位选择记忆（issue_9）：真 SDK + 本机假 provider。
 *
 * Pi 契约：首条消息前会话不落盘 → 重附着按同一 id 新建 → 选择回落默认。
 * sidecar 补这段窗口：空会话 set_model/set_thinking_level 落记忆 → 重附着
 * 回放 → 首条消息落盘后回收（SDK 恢复链接管）→ 有历史会话不回放。
 *
 * 纪律：所有夹具用临时目录；PI_CODING_AGENT_DIR / STEER_STATE_DIR 都指到
 * 临时根（SessionManager.create 第二参缺省走全局 agentDir，绝不写真实
 * ~/.pi/agent/sessions）。
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPiSessionFile, PiSessionRuntime } from "./runtime";
import {
  clearModelMemory,
  modelMemoryPath,
  readModelMemory,
  writeModelMemory,
} from "./model-memory";
import { ZU_SETTINGS_FILE, zuStateDir } from "./settings";

const roots: string[] = [];
const envKeys = ["PI_CODING_AGENT_DIR", "STEER_STATE_DIR"] as const;
let savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>> = {};
let envBeforeUnitTests: Array<string | undefined>;

afterEach(() => {
  for (const key of envKeys) {
    if (!(key in savedEnv)) continue;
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

/** 本机假 provider：任何请求都回一条简单 completion，不碰网络。 */
function startProvider(): { port: number; close: () => void } {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
      const base = { id: "chatcmpl-mem", object: "chat.completion.chunk", created: 0, model: "subs-test" };
      const bodyText =
        chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] }) +
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        "data: [DONE]\n\n";
      return new Response(bodyText, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    },
  });
  return { port: server.port ?? 0, close: () => server.stop(true) };
}

interface Fixture {
  root: string;
  agentDir: string;
  cwd: string;
  stateDir: string;
  close: () => void;
}

/** 临时根 + 两个 reasoning 模型（subs-test / subs-alt）+ 关掉 title（不跑命名 sidecar）。 */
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
  const model = (id: string) => ({
    id,
    name: id,
    reasoning: true,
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
          models: [model("subs-test"), model("subs-alt")],
        },
      },
    }),
  );
  return { root, agentDir, cwd, stateDir, close: provider.close };
}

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

async function attach(fx: Fixture, id: string, emitted: string[], logs?: string[]): Promise<PiSessionRuntime> {
  return PiSessionRuntime.attach({
    id,
    cwd: fx.cwd,
    agentDir: fx.agentDir,
    out: (line) => emitted.push(line),
    log: (line) => logs?.push(line),
    trusted: true,
  });
}

/** 读改临时根的 models.json（只碰夹具自己的临时目录，绝不写真实 agentDir） */
function patchModels(fx: Fixture, patch: (config: Record<string, any>) => void): void {
  const path = join(fx.agentDir, "models.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
  patch(config);
  writeFileSync(path, JSON.stringify(config));
}

/** 把 sidecar 路径换成非空目录：写（rename 目标是目录）与回收（rmSync 非递归）都必败 */
function blockSidecarWithDir(id: string, stateDir: string): void {
  const path = modelMemoryPath(id, stateDir);
  rmSync(path, { force: true });
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "occupied"), "x");
}

describe("首条消息前的模型/档位记忆（issue_9）", () => {
  test("空会话选模型+档位 → sidecar 落盘 → 重附着回放，会话文件仍不出现", async () => {
    const fx = fixture("zu-mem-replay-");
    try {
      const id = "mem-replay";
      const first: string[] = [];
      const runtime = await attach(fx, id, first);
      const setModel = await rpc(runtime, first, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      expect(setModel.success).toBe(true);
      const setLevel = await rpc(runtime, first, { type: "set_thinking_level", level: "high" });
      expect(setLevel.success).toBe(true);
      const before = await rpc(runtime, first, { type: "get_state" });
      expect((before.data!.model as { id?: string }).id).toBe("subs-alt");
      const level = before.data!.thinkingLevel as string;
      expect(level).toBe("high");
      // sidecar 落盘、会话文件不落盘（Pi 契约不改）
      expect(readModelMemory(id, fx.stateDir)).toEqual({
        model: { provider: "subs", modelId: "subs-alt" },
        thinkingLevel: "high",
      });
      expect(findPiSessionFile(id, fx.agentDir)).toBeUndefined();
      runtime.dispose();

      // 重附着（切容器/跨重启同一条路径：记忆在盘上，attach 读盘回放）
      const second: string[] = [];
      const reattached = await attach(fx, id, second);
      const after = await rpc(reattached, second, { type: "get_state" });
      expect((after.data!.model as { id?: string }).id).toBe("subs-alt");
      expect(after.data!.thinkingLevel).toBe(level);
      expect(findPiSessionFile(id, fx.agentDir)).toBeUndefined();
      // 还没发首条消息：记忆继续服务
      expect(readModelMemory(id, fx.stateDir)).toBeDefined();
      reattached.dispose();
    } finally {
      fx.close();
    }
  });

  test("只改档位不改模型：各记各的，重附着同样保留", async () => {
    const fx = fixture("zu-mem-level-");
    try {
      const id = "mem-level";
      const first: string[] = [];
      const runtime = await attach(fx, id, first);
      await rpc(runtime, first, { type: "set_thinking_level", level: "low" });
      const before = await rpc(runtime, first, { type: "get_state" });
      expect(before.data!.thinkingLevel).toBe("low");
      expect(readModelMemory(id, fx.stateDir)).toEqual({ thinkingLevel: "low" });
      runtime.dispose();

      const second: string[] = [];
      const reattached = await attach(fx, id, second);
      const after = await rpc(reattached, second, { type: "get_state" });
      expect(after.data!.thinkingLevel).toBe("low");
      reattached.dispose();
    } finally {
      fx.close();
    }
  });

  test("首条消息落盘 → sidecar 回收；此后重附着走 SDK 恢复链，现状不变", async () => {
    const fx = fixture("zu-mem-reclaim-");
    try {
      const id = "mem-reclaim";
      const first: string[] = [];
      const runtime = await attach(fx, id, first);
      await rpc(runtime, first, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      await rpc(runtime, first, { type: "set_thinking_level", level: "high" });
      expect(readModelMemory(id, fx.stateDir)).toBeDefined();

      void rpc(runtime, first, { type: "prompt", message: "第一条消息" }).catch(() => {});
      await waitFor(() => findPiSessionFile(id, fx.agentDir) !== undefined, "会话文件落盘");
      await waitFor(() => readModelMemory(id, fx.stateDir) === undefined, "sidecar 回收");
      await waitFor(() => !existsSync(modelMemoryPath(id, fx.stateDir)), "sidecar 文件删除");
      runtime.dispose();

      // SDK 恢复链接管：模型/档位从会话文件恢复，不再依赖 sidecar
      const second: string[] = [];
      const reattached = await attach(fx, id, second);
      const after = await rpc(reattached, second, { type: "get_state" });
      expect((after.data!.model as { id?: string }).id).toBe("subs-alt");
      expect(after.data!.thinkingLevel).toBe("high");
      expect(readModelMemory(id, fx.stateDir)).toBeUndefined();
      reattached.dispose();
    } finally {
      fx.close();
    }
  });

  test("有历史会话不回放：SDK 恢复优先，残留 sidecar 顺手回收", async () => {
    const fx = fixture("zu-mem-history-");
    try {
      const id = "mem-history";
      const first: string[] = [];
      const runtime = await attach(fx, id, first);
      await rpc(runtime, first, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      void rpc(runtime, first, { type: "prompt", message: "第一条消息" }).catch(() => {});
      await waitFor(() => findPiSessionFile(id, fx.agentDir) !== undefined, "会话文件落盘");
      runtime.dispose();

      // 伪造一份指向另一个模型的残留记忆：有文件会话绝不回放它
      writeModelMemory(id, fx.stateDir, {
        model: { provider: "subs", modelId: "subs-test" },
        thinkingLevel: "off",
      });
      const second: string[] = [];
      const reattached = await attach(fx, id, second);
      const after = await rpc(reattached, second, { type: "get_state" });
      expect((after.data!.model as { id?: string }).id).toBe("subs-alt");
      expect(readModelMemory(id, fx.stateDir)).toBeUndefined();
      reattached.dispose();
    } finally {
      fx.close();
    }
  });

  test("set_model 失败不写记忆：回滚现状不变", async () => {
    const fx = fixture("zu-mem-fail-");
    try {
      const id = "mem-fail";
      const emitted: string[] = [];
      const runtime = await attach(fx, id, emitted);
      const before = await rpc(runtime, emitted, { type: "get_state" });
      const failed = await rpc(runtime, emitted, { type: "set_model", provider: "subs", modelId: "no-such-model" });
      expect(failed.success).toBe(false);
      expect(readModelMemory(id, fx.stateDir)).toBeUndefined();
      const after = await rpc(runtime, emitted, { type: "get_state" });
      expect(after.data!.model).toEqual(before.data!.model);
      runtime.dispose();
    } finally {
      fx.close();
    }
  });
});

describe("回放回落（review 意见 3a）", () => {
  test("记住的模型不可用 → 回落默认，sidecar 不被污染", async () => {
    const fx = fixture("zu-mem-gone-");
    try {
      // 钉住回落默认：不配时 SDK 会挑内置 catalog 的模型，断言不确定
      writeFileSync(
        join(fx.agentDir, "settings.json"),
        JSON.stringify({ defaultProvider: "subs", defaultModel: "subs-test" }),
      );
      const id = "mem-gone";
      const first: string[] = [];
      const runtime = await attach(fx, id, first);
      await rpc(runtime, first, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      await rpc(runtime, first, { type: "set_thinking_level", level: "high" });
      const memory = readModelMemory(id, fx.stateDir);
      expect(memory).toEqual({ model: { provider: "subs", modelId: "subs-alt" }, thinkingLevel: "high" });
      runtime.dispose();

      // 重附着前模型从 models.json 消失（模型配置已变）
      patchModels(fx, (config) => {
        config.providers.subs.models = config.providers.subs.models.filter(
          (model: { id: string }) => model.id !== "subs-alt",
        );
      });
      const second: string[] = [];
      const logs: string[] = [];
      const reattached = await attach(fx, id, second, logs);
      const after = await rpc(reattached, second, { type: "get_state" });
      expect((after.data!.model as { id?: string }).id).toBe("subs-test");
      // 档位记忆照常回放到默认模型上
      expect(after.data!.thinkingLevel).toBe("high");
      expect(logs.some((line) => line.includes("已不可用"))).toBe(true);
      // 回落不反写 sidecar：记忆原样保留，模型回来还能回放
      expect(readModelMemory(id, fx.stateDir)).toEqual(memory!);
      reattached.dispose();
    } finally {
      fx.close();
    }
  });

  test("setModel 抛错（auth 失效）→ 回落默认，sidecar 不被污染", async () => {
    const fx = fixture("zu-mem-auth-");
    try {
      writeFileSync(
        join(fx.agentDir, "settings.json"),
        JSON.stringify({ defaultProvider: "subs", defaultModel: "subs-test" }),
      );
      // 第二个 provider：有 apiKey 时可选；重附着前抽掉 apiKey 制造 auth 失效
      patchModels(fx, (config) => {
        config.providers.ghost = {
          ...config.providers.subs,
          models: [{ ...config.providers.subs.models[0], id: "ghost-model", name: "ghost-model" }],
        };
      });
      const id = "mem-auth";
      const first: string[] = [];
      const runtime = await attach(fx, id, first);
      const picked = await rpc(runtime, first, { type: "set_model", provider: "ghost", modelId: "ghost-model" });
      expect(picked.success).toBe(true);
      const memory = readModelMemory(id, fx.stateDir);
      expect(memory?.model).toEqual({ provider: "ghost", modelId: "ghost-model" });
      runtime.dispose();

      // 模型条目还在（getModel 能查到），但凭据没了 → setModel 内部 checkAuth 抛错
      patchModels(fx, (config) => {
        delete config.providers.ghost.apiKey;
      });
      const second: string[] = [];
      const logs: string[] = [];
      const reattached = await attach(fx, id, second, logs);
      const after = await rpc(reattached, second, { type: "get_state" });
      expect((after.data!.model as { id?: string }).id).toBe("subs-test");
      expect(logs.some((line) => line.includes("回放") && line.includes("失败"))).toBe(true);
      expect(readModelMemory(id, fx.stateDir)).toEqual(memory!);
      reattached.dispose();
    } finally {
      fx.close();
    }
  });
});

describe("钳制记忆（review 意见 3b）", () => {
  test("请求超出模型能力的档位 → sidecar 记钳制后实际值，重附着一致", async () => {
    const fx = fixture("zu-mem-clamp-");
    try {
      // subs-alt 不支持 high（thinkingLevelMap 置 null）：请求 high 钳到 medium
      patchModels(fx, (config) => {
        config.providers.subs.models[1].thinkingLevelMap = { high: null };
      });
      const id = "mem-clamp";
      const first: string[] = [];
      const runtime = await attach(fx, id, first);
      await rpc(runtime, first, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      const setLevel = await rpc(runtime, first, { type: "set_thinking_level", level: "high" });
      expect(setLevel.success).toBe(true);
      const before = await rpc(runtime, first, { type: "get_state" });
      expect(before.data!.thinkingLevel).toBe("medium");
      expect(readModelMemory(id, fx.stateDir)).toEqual({
        model: { provider: "subs", modelId: "subs-alt" },
        thinkingLevel: "medium",
      });
      runtime.dispose();

      const second: string[] = [];
      const reattached = await attach(fx, id, second);
      const after = await rpc(reattached, second, { type: "get_state" });
      expect(after.data!.thinkingLevel).toBe("medium");
      reattached.dispose();
    } finally {
      fx.close();
    }
  });

  test("非 reasoning 模型：任何档位钳到 off，sidecar 记 off", async () => {
    const fx = fixture("zu-mem-clamp-off-");
    try {
      patchModels(fx, (config) => {
        config.providers.subs.models[1].reasoning = false;
      });
      const id = "mem-clamp-off";
      const first: string[] = [];
      const runtime = await attach(fx, id, first);
      await rpc(runtime, first, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      await rpc(runtime, first, { type: "set_thinking_level", level: "high" });
      const before = await rpc(runtime, first, { type: "get_state" });
      expect(before.data!.thinkingLevel).toBe("off");
      expect(readModelMemory(id, fx.stateDir)).toEqual({
        model: { provider: "subs", modelId: "subs-alt" },
        thinkingLevel: "off",
      });
      runtime.dispose();
    } finally {
      fx.close();
    }
  });
});

describe("交错序列（review 意见 1/3c）：set_model 重置档位后 sidecar 跟事实", () => {
  test("set_thinking_level high → set_model：per-model 设置优先，sidecar = SDK 重置后实际值", async () => {
    const fx = fixture("zu-mem-switch-permodel-");
    try {
      writeFileSync(
        join(fx.agentDir, "settings.json"),
        JSON.stringify({ modelThinkingLevels: { "subs/subs-alt": "minimal" } }),
      );
      const id = "mem-switch-permodel";
      const first: string[] = [];
      const runtime = await attach(fx, id, first);
      await rpc(runtime, first, { type: "set_thinking_level", level: "high" });
      const before = await rpc(runtime, first, { type: "get_state" });
      expect(before.data!.thinkingLevel).toBe("high");
      await rpc(runtime, first, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      // SDK 重置到 per-model 的 minimal，get_state 如实；sidecar 不得留陈旧 high
      const after = await rpc(runtime, first, { type: "get_state" });
      expect(after.data!.thinkingLevel).toBe("minimal");
      expect(readModelMemory(id, fx.stateDir)).toEqual({
        model: { provider: "subs", modelId: "subs-alt" },
        thinkingLevel: "minimal",
      });
      runtime.dispose();

      const second: string[] = [];
      const reattached = await attach(fx, id, second);
      const replayed = await rpc(reattached, second, { type: "get_state" });
      expect((replayed.data!.model as { id?: string }).id).toBe("subs-alt");
      expect(replayed.data!.thinkingLevel).toBe("minimal");
      reattached.dispose();
    } finally {
      fx.close();
    }
  });

  test("set_thinking_level high → set_model：无 per-model 时全局默认兜底，重附着不分叉", async () => {
    const fx = fixture("zu-mem-switch-global-");
    try {
      writeFileSync(join(fx.agentDir, "settings.json"), JSON.stringify({ defaultThinkingLevel: "low" }));
      const id = "mem-switch-global";
      const first: string[] = [];
      const runtime = await attach(fx, id, first);
      await rpc(runtime, first, { type: "set_thinking_level", level: "high" });
      await rpc(runtime, first, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      const after = await rpc(runtime, first, { type: "get_state" });
      expect(after.data!.thinkingLevel).toBe("low");
      expect(readModelMemory(id, fx.stateDir)).toEqual({
        model: { provider: "subs", modelId: "subs-alt" },
        thinkingLevel: "low",
      });
      runtime.dispose();

      const second: string[] = [];
      const reattached = await attach(fx, id, second);
      const replayed = await rpc(reattached, second, { type: "get_state" });
      expect((replayed.data!.model as { id?: string }).id).toBe("subs-alt");
      expect(replayed.data!.thinkingLevel).toBe("low");
      reattached.dispose();
    } finally {
      fx.close();
    }
  });
});

describe("写侧健壮性（review 意见 2）：sidecar 失败只记日志，不改命令/事件流语义", () => {
  test("sidecar 写失败不改变 set_model 应答：模型已切，应答仍成功", async () => {
    const fx = fixture("zu-mem-writefail-");
    try {
      const id = "mem-writefail";
      blockSidecarWithDir(id, fx.stateDir);
      const emitted: string[] = [];
      const logs: string[] = [];
      const runtime = await attach(fx, id, emitted, logs);
      const picked = await rpc(runtime, emitted, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      expect(picked.success).toBe(true);
      const after = await rpc(runtime, emitted, { type: "get_state" });
      expect((after.data!.model as { id?: string }).id).toBe("subs-alt");
      expect(logs.some((line) => line.includes("记录") && line.includes("失败"))).toBe(true);
      runtime.dispose();
    } finally {
      fx.close();
    }
  });

  test("事件里的回收失败不吞事件线：首条消息落盘时 sidecar 被占用", async () => {
    const fx = fixture("zu-mem-reclaimfail-");
    try {
      const id = "mem-reclaimfail";
      const first: string[] = [];
      const logs: string[] = [];
      const runtime = await attach(fx, id, first, logs);
      await rpc(runtime, first, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      expect(readModelMemory(id, fx.stateDir)).toBeDefined();
      // 落盘前把 sidecar 文件换成非空目录：事件回调里的 rmSync 必抛（非 ENOENT）
      blockSidecarWithDir(id, fx.stateDir);
      void rpc(runtime, first, { type: "prompt", message: "第一条消息" }).catch(() => {});
      await waitFor(() => findPiSessionFile(id, fx.agentDir) !== undefined, "会话文件落盘");
      // 回收失败只记日志，事件线照常流出（修复前这里会因抛错丢线/卡死）
      await waitFor(
        () => papers(first).some((paper) => paper.type === "agent_settled"),
        "agent_settled 事件线",
      );
      expect(logs.some((line) => line.includes("回收") && line.includes("失败"))).toBe(true);
      runtime.dispose();
    } finally {
      fx.close();
    }
  });

  test("attach 的残留回收失败不挡附着：SDK 恢复链照常", async () => {
    const fx = fixture("zu-mem-attachfail-");
    try {
      const id = "mem-attachfail";
      const first: string[] = [];
      const runtime = await attach(fx, id, first);
      await rpc(runtime, first, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      void rpc(runtime, first, { type: "prompt", message: "第一条消息" }).catch(() => {});
      await waitFor(() => findPiSessionFile(id, fx.agentDir) !== undefined, "会话文件落盘");
      runtime.dispose();

      // 有文件会话的 attach 路径会顺手回收残留 sidecar：占用它，回收必败
      blockSidecarWithDir(id, fx.stateDir);
      const second: string[] = [];
      const logs: string[] = [];
      const reattached = await attach(fx, id, second, logs);
      const after = await rpc(reattached, second, { type: "get_state" });
      expect((after.data!.model as { id?: string }).id).toBe("subs-alt");
      expect(logs.some((line) => line.includes("回收") && line.includes("失败"))).toBe(true);
      reattached.dispose();
    } finally {
      fx.close();
    }
  });
});

describe("sidecar 存储（单元）", () => {
  beforeAll(() => {
    envBeforeUnitTests = envKeys.map((key) => process.env[key]);
  });

  test("写读清 round-trip；清是幂等的（会话删除路径的回收原语）", () => {
    const stateDir = tempDir("zu-mem-unit-");
    writeModelMemory("s1", stateDir, { model: { provider: "p", modelId: "m" }, thinkingLevel: "high" });
    expect(readModelMemory("s1", stateDir)).toEqual({
      model: { provider: "p", modelId: "m" },
      thinkingLevel: "high",
    });
    clearModelMemory("s1", stateDir);
    expect(readModelMemory("s1", stateDir)).toBeUndefined();
    // 幂等：文件不在也不抛
    clearModelMemory("s1", stateDir);
  });

  test("读侧宽容：坏 JSON、坏字段一律当没有记忆，不挡会话启动", () => {
    const stateDir = tempDir("zu-mem-bad-");
    const path = modelMemoryPath("s1", stateDir);
    mkdirSync(join(stateDir, "model-memory"), { recursive: true });
    writeFileSync(path, "{broken");
    expect(readModelMemory("s1", stateDir)).toBeUndefined();
    writeFileSync(path, JSON.stringify({ v: 1, model: { provider: "", modelId: 3 }, thinkingLevel: "bogus" }));
    expect(readModelMemory("s1", stateDir)).toBeUndefined();
    writeFileSync(path, JSON.stringify({ v: 1, thinkingLevel: "medium" }));
    expect(readModelMemory("s1", stateDir)).toEqual({ thinkingLevel: "medium" });
  });

  test("会话 id 不是路径段时抛错（与 todos 同一套门槛）", () => {
    const stateDir = tempDir("zu-mem-id-");
    expect(() => modelMemoryPath("../escape", stateDir)).toThrow();
    expect(() => modelMemoryPath("a/b", stateDir)).toThrow();
  });

  test("未使用环境夹具的用例不改变进程环境", () => {
    expect(envKeys.map((key) => process.env[key])).toEqual(envBeforeUnitTests);
  });
});

/**
 * 真 SDK：`_zu/providers/list` 给出 provider 的显示名。
 *
 * Pi 原生的 get_available_models 只带模型自己的 provider id；页面的模型选择器
 * 要「第一行显示名、第二行 id」，显示名从这里来。显示名由模型运行时合成，
 * 三种来路各钉一条：
 * - 内置目录名（Anthropic、DeepSeek、GitHub Copilot…）——内置 id 在 models.json
 *   里被覆盖（换 baseUrl、换模型）但没写 name 时，仍是目录名；
 * - models.json 自定义 provider 写了 name → 用它；
 * - 自定义 provider 没写 name → 就是 id（不臆造）。
 * 且目录里每个可选模型的 provider 都在这份清单里——页面按 id 取名不会落空。
 *
 * 纪律：夹具全在临时目录；HOME / PI_CODING_AGENT_DIR / STEER_STATE_DIR 都指到
 * 临时根，绝不读真实 ~/.pi 与 ~/.steer。不发 prompt，不需要 provider 服务端。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// ── 夹具：两个自定义 provider（一个写了 name、一个没写）+ 内置 anthropic 的无 name 覆盖 ──

interface Fixture {
  agentDir: string;
  cwd: string;
}

const model = (id: string) => ({
  id,
  name: id,
  reasoning: false,
  input: ["text"],
  contextWindow: 128000,
  maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

function fixture(): Fixture {
  const root = tempDir("zu-providers-");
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
  const upstream = { baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-key" };
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        subs: { ...upstream, api: "openai-completions", models: [model("subs-test")] },
        acme: { ...upstream, name: "Acme 自建", api: "openai-completions", models: [model("acme-one")] },
        // 与用户机器上常见的写法同形：内置 id 上换 baseUrl 与模型，不写 name
        anthropic: { ...upstream, api: "anthropic-messages", models: [model("claude-self-hosted")] },
      },
    }),
  );
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "subs", defaultModel: "subs-test" }));
  return { agentDir, cwd };
}

// ── 线上的形状 ──

interface WirePaper {
  id?: string;
  type?: string;
  success?: boolean;
  error?: string;
  data?: Record<string, unknown>;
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
async function rpc(runtime: PiSessionRuntime, emitted: string[], payload: Record<string, unknown>): Promise<WirePaper> {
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
    id: "providers",
    cwd: fx.cwd,
    agentDir: fx.agentDir,
    out: (line) => emitted.push(line),
    log: () => {},
    trusted: true,
  });
}

describe("真 SDK：provider 的显示名（_zu/providers/list）", () => {
  test("三种来路：内置目录名、models.json 的 name、没写就是 id", async () => {
    const fx = fixture();
    const emitted: string[] = [];
    const runtime = await attach(fx, emitted);
    const listed = await rpc(runtime, emitted, { type: "_zu/providers/list" });
    expect(listed.success).toBe(true);
    const providers = listed.data!.providers as Array<{ id: string; name: string }>;
    // 形状：只有 id 与 name 两个 string——baseUrl、apiKey 一类绝不外泄
    for (const entry of providers) expect(Object.keys(entry).sort()).toEqual(["id", "name"]);
    const nameOf = new Map(providers.map((entry) => [entry.id, entry.name]));
    // 内置目录名（anthropic 在 models.json 里被覆盖但没写 name，仍是目录名）；
    // 目录名按 1.10.0 原样给（1.5.1 起 openai-codex 恢复为 OpenAI Codex），页面不改写
    expect(nameOf.get("anthropic")).toBe("Anthropic");
    expect(nameOf.get("deepseek")).toBe("DeepSeek");
    expect(nameOf.get("github-copilot")).toBe("GitHub Copilot");
    expect(nameOf.get("openai-codex")).toBe("OpenAI Codex");
    expect(nameOf.get("opencode-go")).toBe("OpenCode Go");
    // models.json 自定义 provider：写了 name 用它，没写就是 id
    expect(nameOf.get("acme")).toBe("Acme 自建");
    expect(nameOf.get("subs")).toBe("subs");
    runtime.dispose();
  }, 30_000);

  test("目录里每个可选模型的 provider 都在清单里：页面按 id 取名不落空", async () => {
    const fx = fixture();
    const emitted: string[] = [];
    const runtime = await attach(fx, emitted);
    const catalog = await rpc(runtime, emitted, { type: "get_available_models" });
    expect(catalog.success).toBe(true);
    const models = catalog.data!.models as Array<{ provider: string; id: string }>;
    // 夹具的三个 provider 都配了 apiKey，各自的模型都在目录里
    expect(new Set(models.map((entry) => entry.provider))).toEqual(new Set(["subs", "acme", "anthropic"]));
    // Pi 原生应答只带 provider id：没有显示名可取（所以才有 _zu/providers/list）
    for (const entry of models) expect(entry).not.toHaveProperty("providerName");

    const listed = await rpc(runtime, emitted, { type: "_zu/providers/list" });
    const ids = new Set((listed.data!.providers as Array<{ id: string }>).map((entry) => entry.id));
    expect(models.every((entry) => ids.has(entry.provider))).toBe(true);
    runtime.dispose();
  }, 30_000);
});

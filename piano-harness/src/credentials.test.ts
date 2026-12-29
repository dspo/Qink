/**
 * FileCredentialStore 与 models.json 装载的测试：全部落在临时 agentDir，
 * 不碰真实 ~/.pi/agent。覆盖：roundtrip、两实例交错不丢写、同 provider 串行、
 * 与 pi CLI 同款 proper-lockfile 目录锁的互操作（外部持锁等待、持锁排斥、
 * symlink 写穿、陈锁目录接管）、models.json 的正常/缺省/坏文件/不支持形态。
 */

import { existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { createModels } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, test } from "bun:test";
import {
  FileCredentialStore,
  MemoryCredentialStore,
  applyModelsConfig,
  loadModelsConfig,
  resolveConfiguredApiKey,
} from "./credentials";

const dirs: string[] = [];

async function tempAgentDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "piano-credentials-"));
  dirs.push(dir);
  return dir;
}

/** 建一个非空 auth.json 并返回其真实路径（测试锁位断言用）。 */
async function ensureFile(path: string): Promise<string> {
  await writeFile(path, "{}\n", "utf8");
  return realpath(path);
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("FileCredentialStore", () => {
  test("modify → read/list/delete roundtrip，文件为 0600 的 JSON 对象", async () => {
    const agentDir = await tempAgentDir();
    const store = new FileCredentialStore(join(agentDir, "auth.json"));
    expect(await store.read("anthropic")).toBeUndefined();
    await store.modify("anthropic", async () => ({ type: "api_key", key: "sk-test" }));
    expect(await store.read("anthropic")).toEqual({ type: "api_key", key: "sk-test" });
    expect(await store.list()).toEqual([{ providerId: "anthropic", type: "api_key" }]);
    const raw = await readFile(join(agentDir, "auth.json"), "utf8");
    expect(JSON.parse(raw)).toEqual({ anthropic: { type: "api_key", key: "sk-test" } });
    await store.delete("anthropic");
    expect(await store.read("anthropic")).toBeUndefined();
    expect(await store.list()).toEqual([]);
  });

  test("modify 的 fn 看得到当前凭据（读-改-写语义）", async () => {
    const agentDir = await tempAgentDir();
    const store = new FileCredentialStore(join(agentDir, "auth.json"));
    await store.modify("p", async () => ({ type: "api_key", key: "old" }));
    const seen: unknown[] = [];
    await store.modify("p", async (current) => {
      seen.push(current);
      return { type: "api_key", key: `${(current as { key: string }).key}-rotated` };
    });
    expect(seen).toEqual([{ type: "api_key", key: "old" }]);
    expect((await store.read("p"))?.type).toBe("api_key");
    expect(await store.read("p")).toEqual({ type: "api_key", key: "old-rotated" });
  });

  test("两个 store 实例交错写不同 provider，互不丢写", async () => {
    const agentDir = await tempAgentDir();
    const path = join(agentDir, "auth.json");
    const storeA = new FileCredentialStore(path);
    const storeB = new FileCredentialStore(path);
    await Promise.all([
      storeA.modify("alpha", async () => ({ type: "api_key", key: "a" })),
      storeB.modify("beta", async () => ({ type: "api_key", key: "b" })),
    ]);
    expect(await storeA.read("alpha")).toEqual({ type: "api_key", key: "a" });
    expect(await storeA.read("beta")).toEqual({ type: "api_key", key: "b" });
    expect(await storeB.read("alpha")).toEqual({ type: "api_key", key: "a" });
  });

  test("两个 store 实例并发改同一 provider：文件锁串行，fn 各看到最新 current", async () => {
    const agentDir = await tempAgentDir();
    const path = join(agentDir, "auth.json");
    const storeA = new FileCredentialStore(path);
    const storeB = new FileCredentialStore(path);
    await storeA.modify("p", async () => ({ type: "api_key", key: "base" }));
    const seenByB: (string | undefined)[] = [];
    let startB: () => void = () => undefined;
    const bStarted = new Promise<void>((resolve) => {
      startB = resolve;
    });
    const slowA = storeA.modify("p", async (current) => {
      startB(); // A 已持锁才放 B 起跑：B 必然排在 A 之后
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { type: "api_key", key: `${current?.key ?? "none"}+A` };
    });
    await bStarted;
    const slowB = storeB.modify("p", async (current) => {
      seenByB.push((current as { key: string } | undefined)?.key);
      return { type: "api_key", key: `${(current as { key: string } | undefined)?.key ?? "none"}+B` };
    });
    await Promise.all([slowA, slowB]);
    // B 一定在 A 释放锁之后进入：看到的 current 是 A 的写入结果
    expect(seenByB).toEqual(["base+A"]);
    expect(await storeB.read("p")).toEqual({ type: "api_key", key: "base+A+B" });
  });

  test("外部 proper-lockfile 持锁：modify 等待、成功后不误删外部锁", async () => {
    const agentDir = await tempAgentDir();
    const path = join(agentDir, "auth.json");
    await writeFile(path, "{}\n", "utf8");
    const resolved = await realpath(path);
    // 「另一个进程」：pi CLI 同款目录锁，长持锁（v4 的 lock() 直接解析为 release 函数）
    const foreignRelease = await lockfile.lock(resolved, { stale: 60_000, retries: 0 });
    const store = new FileCredentialStore(path, { lockRetries: 12 });
    const pending = store.modify("p", async () => ({ type: "api_key", key: "waited" }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    // 等待期间外部锁必须原样在场（我们只重试，不动它）
    expect(existsSync(`${resolved}.lock`)).toBe(true);
    await foreignRelease();
    const started = Date.now();
    expect(await pending).toEqual({ type: "api_key", key: "waited" });
    expect(Date.now() - started).toBeLessThan(2_000); // 外部已释放：很快拿到
    expect(await store.read("p")).toEqual({ type: "api_key", key: "waited" });
    expect(existsSync(`${resolved}.lock`)).toBe(false); // 外部自己释放，锁目录不残留
  });

  test("本 store 持锁期间：proper-lockfile 获取者被排斥；释放后无锁目录残留", async () => {
    const agentDir = await tempAgentDir();
    const path = join(agentDir, "auth.json");
    const resolved = await realpath(await ensureFile(path));
    const store = new FileCredentialStore(path, { lockRetries: 2 });
    let foreignRejected: string | undefined;
    const pending = store.modify("p", async (current) => {
      // 持锁中：外部获取者（retries:0）必须立即失败
      try {
        await lockfile.lock(resolved, { stale: 60_000, retries: 0 });
        foreignRejected = undefined;
      } catch (error) {
        foreignRejected = (error as NodeJS.ErrnoException | undefined)?.code ?? String(error);
      }
      return { type: "api_key", key: `${current?.key ?? "none"}+held` };
    });
    await pending;
    expect(foreignRejected).toBe("ELOCKED");
    expect(await store.read("p")).toEqual({ type: "api_key", key: "none+held" });
    expect(existsSync(`${resolved}.lock`)).toBe(false);
  });

  test("symlink 的 auth.json：写穿到真实文件，链接保持为链接", async () => {
    const agentDir = await tempAgentDir();
    const realFile = join(agentDir, "auth-real.json");
    const link = join(agentDir, "auth.json");
    await writeFile(realFile, "{}\n", "utf8");
    await symlink(realFile, link);
    const store = new FileCredentialStore(link);
    await store.modify("p", async () => ({ type: "api_key", key: "through-link" }));
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(realFile, "utf8"))).toEqual({ p: { type: "api_key", key: "through-link" } });
  });

  test("陈锁目录超过 stale 阈值被 proper-lockfile 接管", async () => {
    const agentDir = await tempAgentDir();
    const path = join(agentDir, "auth.json");
    await writeFile(path, "{}\n", "utf8");
    const resolved = await realpath(path);
    const lockDir = `${resolved}.lock`;
    await mkdir(lockDir, { recursive: true });
    const stale = new Date(Date.now() - 60_000);
    await utimes(lockDir, stale, stale);
    const store = new FileCredentialStore(path, { lockStaleMs: 1_000, lockRetries: 6 });
    const started = Date.now();
    await store.modify("p", async () => ({ type: "api_key", key: "stolen" }));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await store.read("p")).toEqual({ type: "api_key", key: "stolen" });
  });

  test("坏 auth.json 报存储错误而不是当空表", async () => {
    const agentDir = await tempAgentDir();
    await writeFile(join(agentDir, "auth.json"), "{ not json", "utf8");
    const store = new FileCredentialStore(join(agentDir, "auth.json"));
    await expect(store.read("p")).rejects.toThrow(/无法解析 auth.json/);
  });

  test("BOM 前缀的 auth.json 正常解析", async () => {
    const agentDir = await tempAgentDir();
    await writeFile(join(agentDir, "auth.json"), "﻿{\"p\":{\"type\":\"api_key\",\"key\":\"k\"}}", "utf8");
    const store = new FileCredentialStore(join(agentDir, "auth.json"));
    expect(await store.read("p")).toEqual({ type: "api_key", key: "k" });
  });
});

describe("loadModelsConfig + applyModelsConfig", () => {
  test("文件缺失：空 provider，无 error", async () => {
    const agentDir = await tempAgentDir();
    const config = await loadModelsConfig(agentDir);
    expect(config.providers).toEqual([]);
    expect(config.error).toBeUndefined();
  });

  test("自建 provider 全字段 → createModels 后可查模型与鉴权（$ENV 插值）", async () => {
    const agentDir = await tempAgentDir();
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "my-proxy": {
            name: "My Proxy",
            baseUrl: "http://localhost:9931/v1",
            apiKey: "$PIANO_TEST_KEY",
            api: "openai-completions",
            models: [
              { id: "test-model", name: "Test Model", contextWindow: 4096, maxTokens: 1024, reasoning: true },
            ],
          },
        },
      }),
      "utf8",
    );
    process.env.PIANO_TEST_KEY = "env-key-1";
    try {
      const config = await loadModelsConfig(agentDir);
      expect(config.error).toBeUndefined();
      const models = createModels({ credentials: new FileCredentialStore(join(agentDir, "auth.json")) });
      await applyModelsConfig(models, config);
      expect(models.getModels("my-proxy").map((m) => m.id)).toEqual(["test-model"]);
      const model = models.getModel("my-proxy", "test-model");
      expect(model?.name).toBe("Test Model");
      expect(model?.contextWindow).toBe(4096);
      expect(model?.maxTokens).toBe(1024);
      expect(model?.reasoning).toBe(true);
      expect(model?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      const auth = await models.getAuth("my-proxy");
      expect(auth?.auth.apiKey).toBe("env-key-1");
      expect(auth?.source).toBe("configured API key");
    } finally {
      delete process.env.PIANO_TEST_KEY;
    }
  });

  // models.json 没提的内置 provider：有存储凭据或环境 key 也进目录（实跑：auth.json
  // 里有 opencode-go 的 key，目录里却看不到）；models.json 提过的仍只注册一次
  test("内置 provider 兜底：有存储凭据 / 环境 key 的进目录，都没有的不进", async () => {
    const agentDir = await tempAgentDir();
    const credentials = new MemoryCredentialStore();
    await credentials.modify("opencode-go", async () => ({ type: "api_key", key: "k" }));
    const models = createModels({ credentials });
    await applyModelsConfig(models, await loadModelsConfig(agentDir), { credentials, env: { XAI_API_KEY: "x" } });
    expect(models.getProvider("opencode-go")).toBeDefined();
    expect(models.getModels("opencode-go").length).toBeGreaterThan(0);
    expect(models.getProvider("xai")).toBeDefined();
    expect(models.getProvider("anthropic")).toBeUndefined();
    expect(models.getProviders().map((provider) => provider.id).sort()).toEqual(["opencode-go", "xai"]);
    // 不给凭据存储：兜底不生效（旧行为），由调用方决定是否传入
    const bare = createModels();
    await applyModelsConfig(bare, await loadModelsConfig(agentDir), { env: {} });
    expect(bare.getProviders()).toEqual([]);
  });

  test("auth.json 的存储凭据优先于 models.json 的 apiKey", async () => {
    const agentDir = await tempAgentDir();
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: { p: { baseUrl: "http://x/v1", apiKey: "from-config", api: "openai-completions", models: [{ id: "m" }] } },
      }),
      "utf8",
    );
    const credentials = new FileCredentialStore(join(agentDir, "auth.json"));
    await credentials.modify("p", async () => ({ type: "api_key", key: "from-auth" }));
    const models = createModels({ credentials });
    await applyModelsConfig(models, await loadModelsConfig(agentDir));
    const auth = await models.getAuth("p");
    expect(auth?.auth.apiKey).toBe("from-auth");
    expect(auth?.source).toBe("stored credential");
  });

  test("坏 JSON 报 error 不抛；providers 为空", async () => {
    const agentDir = await tempAgentDir();
    await writeFile(join(agentDir, "models.json"), "{ broken", "utf8");
    const config = await loadModelsConfig(agentDir);
    expect(config.providers).toEqual([]);
    expect(config.error).toContain("不是合法 JSON");
  });

  test("不支持形态逐条进 warnings，可用 provider 照常注册", async () => {
    const agentDir = await tempAgentDir();
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          mixed: {
            baseUrl: "http://x/v1",
            apiKey: "!run-a-command",
            api: "openai-completions",
            models: [
              { id: "good" },
              { id: "img", type: "image" },
              { id: "unknown-api", api: "made-up-api" },
            ],
            modelOverrides: { good: { contextWindow: 5 } },
          },
        },
      }),
      "utf8",
    );
    const config = await loadModelsConfig(agentDir);
    expect(config.error).toBeUndefined();
    expect(config.providers).toHaveLength(1);
    const models = createModels({ credentials: new FileCredentialStore(join(agentDir, "auth.json")) });
    await applyModelsConfig(models, config);
    expect(models.getModels("mixed").map((m) => m.id)).toEqual(["good"]);
    // 自建 provider 的 chat modelOverrides 就地生效（不再警告）
    expect(models.getModel("mixed", "good")?.contextWindow).toBe(5);
    const joined = config.warnings.join("\n");
    expect(joined).toContain('"!command" 形态');
    expect(joined).toContain("type \"image\" 条目");
    expect(joined).toContain('"made-up-api" 不支持');
    const auth = await models.getAuth("mixed");
    expect(auth).toBeUndefined(); // !command 不执行 → 未配置
  });

  test("resolveConfiguredApiKey：字面量原样、$ENV 缺失报告", () => {
    const warnings: string[] = [];
    expect(resolveConfiguredApiKey("literal", warnings, "w")).toBe("literal");
    expect(resolveConfiguredApiKey("$PIANO_MISSING_VAR_XY", warnings, "w")).toBeUndefined();
    expect(warnings.some((line) => line.includes("PIANO_MISSING_VAR_XY"))).toBe(true);
  });

  test("内置 provider：modelOverrides 逐字段并入 + models 追加新条目", async () => {
    const agentDir = await tempAgentDir();
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          anthropic: {
            modelOverrides: { "claude-haiku-4-5": { contextWindow: 111_111, reasoning: true } },
            models: [{ id: "claude-fake-new", name: "Fake Claude", api: "anthropic-messages", contextWindow: 2_222, maxTokens: 333 }],
          },
        },
      }),
      "utf8",
    );
    const config = await loadModelsConfig(agentDir);
    const models = createModels({ credentials: new FileCredentialStore(join(agentDir, "auth.json")) });
    await applyModelsConfig(models, config);
    const overridden = models.getModel("anthropic", "claude-haiku-4-5");
    expect(overridden?.contextWindow).toBe(111_111);
    expect(overridden?.reasoning).toBe(true);
    expect(overridden?.cost).toBeDefined(); // 其余字段保持内置条目原样
    const added = models.getModel("anthropic", "claude-fake-new");
    expect(added?.name).toBe("Fake Claude");
    expect(added?.contextWindow).toBe(2_222);
    expect(added?.maxTokens).toBe(333);
    expect(added?.provider).toBe("anthropic");
  });

  test("内置 provider：override 不认识的 id 报警告；image 覆盖保持原样并警告", async () => {
    const agentDir = await tempAgentDir();
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: { anthropic: { modelOverrides: { "no-such-model": { contextWindow: 1 } } } },
      }),
      "utf8",
    );
    const config = await loadModelsConfig(agentDir);
    const models = createModels({ credentials: new FileCredentialStore(join(agentDir, "auth.json")) });
    await applyModelsConfig(models, config);
    expect(config.warnings.join("\n")).toContain("modelOverrides.no-such-model");
    expect(models.getModels("anthropic").length).toBeGreaterThan(0);
  });
});

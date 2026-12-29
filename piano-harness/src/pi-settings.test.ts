/**
 * pi 用户设置（settings.json）解析与用户默认解析测试：缺失文件、坏 JSON、
 * 部分键 / null 容忍、默认模型对照目录解析（modelMissing）、思考档位合法性。
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, test } from "bun:test";
import { MemoryCredentialStore, applyModelsConfig, loadModelsConfig } from "./credentials";
import { buildCatalogReport, readPiSettings, resolveUserDefaults } from "./pi-settings";

const dirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

function fauxModels(): ReturnType<typeof createModels> {
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  return models;
}

describe("readPiSettings", () => {
  test("缺失文件：exists false、无 error、无默认项", async () => {
    const dir = await tempDir("pi-settings-missing-");
    const report = await readPiSettings(dir);
    expect(report).toEqual({ path: join(dir, "settings.json"), exists: false });
  });

  test("坏 JSON：报告 error、不给默认项、不抛", async () => {
    const dir = await tempDir("pi-settings-bad-");
    await writeFile(join(dir, "settings.json"), "{ broken", "utf8");
    const report = await readPiSettings(dir);
    expect(report.exists).toBe(true);
    expect(report.error).toContain("不是合法 JSON");
    expect(report.defaultProvider).toBeUndefined();
    expect(report.defaultModel).toBeUndefined();
    expect(report.defaultThinkingLevel).toBeUndefined();
  });

  test("顶层不是对象：报告 error", async () => {
    const dir = await tempDir("pi-settings-array-");
    await writeFile(join(dir, "settings.json"), "[1,2]", "utf8");
    const report = await readPiSettings(dir);
    expect(report.error).toContain("顶层必须是对象");
  });

  test("部分键与 null：只收字符串字段", async () => {
    const dir = await tempDir("pi-settings-partial-");
    await writeFile(
      join(dir, "settings.json"),
      JSON.stringify({ defaultProvider: null, defaultModel: "qwen3.8-flash", defaultThinkingLevel: 42, other: "x" }),
      "utf8",
    );
    const report = await readPiSettings(dir);
    expect(report.exists).toBe(true);
    expect(report.error).toBeUndefined();
    expect(report.defaultProvider).toBeUndefined();
    expect(report.defaultModel).toBe("qwen3.8-flash");
    expect(report.defaultThinkingLevel).toBeUndefined();
  });

  test("三项齐全：原样读出", async () => {
    const dir = await tempDir("pi-settings-full-");
    await writeFile(
      join(dir, "settings.json"),
      JSON.stringify({ defaultProvider: "bailian", defaultModel: "qwen3.8-flash", defaultThinkingLevel: "high" }),
      "utf8",
    );
    const report = await readPiSettings(dir);
    expect(report.defaultProvider).toBe("bailian");
    expect(report.defaultModel).toBe("qwen3.8-flash");
    expect(report.defaultThinkingLevel).toBe("high");
  });
});

describe("resolveUserDefaults", () => {
  test("默认模型在目录里：解析出 model + thinkingLevel，source settings", () => {
    const { userDefaults, settings } = resolveUserDefaults(
      { path: "/x/settings.json", exists: true, defaultProvider: "faux", defaultModel: "faux-1", defaultThinkingLevel: "high" },
      fauxModels(),
    );
    expect(userDefaults.model).toEqual({ provider: "faux", modelId: "faux-1" });
    expect(userDefaults.thinkingLevel).toBe("high");
    expect(userDefaults.source).toBe("settings");
    expect(settings.modelMissing).toBeUndefined();
  });

  test("默认模型不在目录里：model 缺席、modelMissing 说明、thinkingLevel 仍生效", () => {
    const { userDefaults, settings } = resolveUserDefaults(
      { path: "/x/settings.json", exists: true, defaultProvider: "faux", defaultModel: "nope", defaultThinkingLevel: "low" },
      fauxModels(),
    );
    expect(userDefaults.model).toBeUndefined();
    expect(userDefaults.thinkingLevel).toBe("low");
    expect(userDefaults.source).toBe("settings");
    expect(settings.modelMissing).toBe(true);
  });

  test("只有 defaultModel（缺 provider）：无法解析，modelMissing", () => {
    const { userDefaults, settings } = resolveUserDefaults(
      { path: "/x/settings.json", exists: true, defaultModel: "faux-1" },
      fauxModels(),
    );
    expect(userDefaults).toEqual({ source: "none" });
    expect(settings.modelMissing).toBe(true);
  });

  test("非法思考档位：不生效（原值仍在报告里）", () => {
    const { userDefaults } = resolveUserDefaults(
      { path: "/x/settings.json", exists: true, defaultProvider: "faux", defaultModel: "faux-1", defaultThinkingLevel: "ultra" },
      fauxModels(),
    );
    expect(userDefaults.model).toEqual({ provider: "faux", modelId: "faux-1" });
    expect(userDefaults.thinkingLevel).toBeUndefined();
    expect(userDefaults.source).toBe("settings");
  });

  test("目录为空 + 无 settings：全空、source none", () => {
    const { userDefaults, settings } = resolveUserDefaults(
      { path: "/x/settings.json", exists: false },
      createModels(),
    );
    expect(userDefaults).toEqual({ source: "none" });
    expect(settings.modelMissing).toBeUndefined();
  });
});

describe("buildCatalogReport", () => {
  test("传 Models：report 带 classifier 面；classifier 不在 chat 视图（models.list 不出分类器）", async () => {
    const dir = await tempDir("pi-settings-catalog-");
    await writeFile(
      join(dir, "models.json"),
      JSON.stringify({
        providers: {
          "my-gateway": {
            name: "My Gateway",
            baseUrl: "http://localhost:9931/v1",
            apiKey: "k",
            api: "openai-completions",
            models: [
              { id: "chat-1" },
              { type: "classifier", id: "cls-1", api: "pi-decision", contextWindow: 8192 },
            ],
          },
        },
      }),
      "utf8",
    );
    const config = await loadModelsConfig(dir);
    const models = createModels({ credentials: new MemoryCredentialStore() });
    await applyModelsConfig(models, config);
    // chat 视图（models.list 的数据源）只有 chat 模型，分类器不出现
    expect(models.getModels("my-gateway").map((model) => model.id)).toEqual(["chat-1"]);
    const report = await buildCatalogReport({
      agentDir: dir,
      credentials: new MemoryCredentialStore(),
      modelsJson: config,
      settings: { path: join(dir, "settings.json"), exists: false },
      models,
    });
    expect(report.classifiers).toEqual({ count: 1, providers: ["my-gateway"] });
  });

  test("多个 provider 的分类器：providers 去重排序；不传 Models 则无 classifiers 字段", async () => {
    const dir = await tempDir("pi-settings-catalog-multi-");
    await writeFile(
      join(dir, "models.json"),
      JSON.stringify({
        providers: {
          "b-gw": {
            baseUrl: "http://b/v1",
            apiKey: "k",
            models: [{ type: "classifier", id: "cls-b", api: "pi-decision", contextWindow: 4 } ],
          },
          "a-gw": {
            baseUrl: "http://a/v1",
            apiKey: "k",
            models: [
              { type: "classifier", id: "cls-a1", api: "pi-decision", contextWindow: 4 },
              { type: "classifier", id: "cls-a2", api: "pi-decision", contextWindow: 4 },
            ],
          },
        },
      }),
      "utf8",
    );
    const config = await loadModelsConfig(dir);
    const models = createModels({ credentials: new MemoryCredentialStore() });
    await applyModelsConfig(models, config);
    const report = await buildCatalogReport({
      agentDir: dir,
      credentials: new MemoryCredentialStore(),
      modelsJson: config,
      settings: { path: join(dir, "settings.json"), exists: false },
      models,
    });
    expect(report.classifiers).toEqual({ count: 3, providers: ["a-gw", "b-gw"] });
    const bare = await buildCatalogReport({
      agentDir: dir,
      credentials: new MemoryCredentialStore(),
      modelsJson: config,
      settings: { path: join(dir, "settings.json"), exists: false },
    });
    expect(bare.classifiers).toBeUndefined();
  });
});

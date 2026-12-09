/**
 * 配置面的读取与解析契约：宽容（坏文件不抛、只记 issue）、结构化
 * （provider/model 选择走 Result）、协议标注（模型级 api 覆盖 provider 级）。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  effectiveApi,
  effectiveBaseUrl,
  readLauncherConfig,
  resolveProviderModel,
  type LauncherProvider,
  enrichLauncherConfig,
  type BuiltinCatalog,
  type LauncherConfig,
} from "./source";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** 形如 `~/.pi/agent` 的目录，可选写入 models.json / settings.json。 */
function agentDir(files?: { models?: string; settings?: string }): string {
  const root = mkdtempSync(join(tmpdir(), "zu-launcher-source-"));
  roots.push(root);
  const dir = join(root, ".pi", "agent");
  mkdirSync(dir, { recursive: true });
  if (files?.models !== undefined) writeFileSync(join(dir, "models.json"), files.models);
  if (files?.settings !== undefined) writeFileSync(join(dir, "settings.json"), files.settings);
  return dir;
}

function providerFixture(id: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    providers: {
      [id]: {
        name: `Display ${id}`,
        api: "anthropic-messages",
        baseUrl: `https://${id}.example/api`,
        apiKey: "sk-literal",
        models: [
          { id: `${id}-m1`, name: `Model One`, reasoning: true, contextWindow: 200000, maxTokens: 8192 },
          { id: `${id}-m2` },
        ],
        ...overrides,
      },
    },
  });
}

describe("readLauncherConfig", () => {
  test("目录为空：零 provider、空 settings、无 issue（没写配置是正常状态）", () => {
    const config = readLauncherConfig(agentDir());
    expect(config.providers).toEqual([]);
    expect(config.settings).toEqual({});
    expect(config.issues).toEqual([]);
  });

  test("providers 按名键控展开，models 保序，字段进类型", () => {
    const config = readLauncherConfig(agentDir({ models: providerFixture("acme") }));
    expect(config.issues).toEqual([]);
    expect(config.providers).toHaveLength(1);
    const provider = config.providers[0]!;
    expect(provider.id).toBe("acme");
    expect(provider.api).toBe("anthropic-messages");
    expect(provider.apiKey).toBe("sk-literal");
    expect(provider.models.map((m) => m.id)).toEqual(["acme-m1", "acme-m2"]);
    expect(provider.models[0]!.contextWindow).toBe(200000);
    expect(provider.models[0]!.reasoning).toBe(true);
  });

  test("坏 JSON 记 issue，不抛", () => {
    const config = readLauncherConfig(agentDir({ models: "{ not json" }));
    expect(config.providers).toEqual([]);
    expect(config.issues).toHaveLength(1);
    expect(config.issues[0]!.code).toBe("models-json-unreadable");
    expect(config.issues[0]!.detail).toContain("JSON 解析失败");
  });

  test("顶层不是对象、providers 不是对象，都折成 issue", () => {
    expect(readLauncherConfig(agentDir({ models: "[1]" })).issues[0]!.code).toBe("models-json-unreadable");
    expect(readLauncherConfig(agentDir({ models: '{"providers": 7}' })).issues[0]!.code).toBe("field-ignored");
  });

  test("坏条目跳过不拖累好条目", () => {
    const models = JSON.stringify({
      providers: {
        broken: 42,
        good: { api: "openai-responses", baseUrl: "https://good.example", models: [{ noId: true }, { id: "ok" }] },
      },
    });
    const config = readLauncherConfig(agentDir({ models }));
    expect(config.providers.map((p) => p.id)).toEqual(["good"]);
    expect(config.providers[0]!.models.map((m) => m.id)).toEqual(["ok"]);
    expect(config.issues.map((i) => i.code)).toEqual(["provider-skipped", "model-skipped"]);
  });

  test("thinkingLevelMap 只收字符串与 null", () => {
    const models = JSON.stringify({
      providers: {
        acme: {
          api: "openai-responses",
          models: [{ id: "m", thinkingLevelMap: { low: "low", high: "high", off: null, junk: 3 } }],
        },
      },
    });
    const config = readLauncherConfig(agentDir({ models }));
    const model = config.providers[0]!.models[0]!;
    expect(model.thinkingLevelMap).toEqual({ low: "low", high: "high", off: null });
    expect(config.issues).toHaveLength(1);
    expect(config.issues[0]!.detail).toContain("thinkingLevelMap.junk");
  });

  test("settings 三个缺省键被收，其余键不管；坏 settings 记 issue", () => {
    const good = readLauncherConfig(
      agentDir({ settings: JSON.stringify({ defaultProvider: "acme", defaultModel: "acme-m1", defaultThinkingLevel: "high", theme: "light" }) }),
    );
    expect(good.settings).toEqual({ defaultProvider: "acme", defaultModel: "acme-m1", defaultThinkingLevel: "high" });
    expect(good.issues).toEqual([]);
    const bad = readLauncherConfig(agentDir({ settings: "nope" }));
    expect(bad.settings).toEqual({});
    expect(bad.issues[0]!.code).toBe("settings-unreadable");
  });
});

describe("resolveProviderModel", () => {
  const config = readLauncherConfig(agentDir({ models: providerFixture("acme") }));

  test("显式 provider + model", () => {
    const picked = resolveProviderModel(config, "acme", "acme-m2");
    expect(picked.ok).toBe(true);
    if (picked.ok) expect(picked.value.model.id).toBe("acme-m2");
  });

  test("缺省沿 settings，缺 model 而 provider 单模型时取那一个", () => {
    const single = JSON.stringify({
      providers: { solo: { api: "openai-responses", baseUrl: "https://solo.example", models: [{ id: "only" }] } },
    });
    const withDefaults = readLauncherConfig(
      agentDir({ models: single, settings: JSON.stringify({ defaultProvider: "solo" }) }),
    );
    const picked = resolveProviderModel(withDefaults);
    expect(picked.ok).toBe(true);
    if (picked.ok) {
      expect(picked.value.provider.id).toBe("solo");
      expect(picked.value.model.id).toBe("only");
    }
  });

  test("失败结构化：无缺省 / provider 不认识 / model 不认识 / 多模型无指定", () => {
    const codeOf = (result: ReturnType<typeof resolveProviderModel>): string | undefined =>
      result.ok ? undefined : result.failure.code;
    expect(codeOf(resolveProviderModel(config))).toBe("no-default-provider");
    expect(codeOf(resolveProviderModel(config, "ghost"))).toBe("provider-unknown");
    expect(codeOf(resolveProviderModel(config, "acme", "nope"))).toBe("model-unknown");
    expect(codeOf(resolveProviderModel(config, "acme"))).toBe("no-default-model");
  });
});

describe("effectiveApi / effectiveBaseUrl", () => {
  const provider: LauncherProvider = {
    id: "acme",
    api: "openai-responses",
    baseUrl: "https://provider.example",
    models: [],
  };
  const plain = { id: "m" };

  test("模型级覆盖 provider 级", () => {
    expect(effectiveApi(provider, { id: "m", api: "openai-completions" })).toBe("openai-completions");
    expect(effectiveBaseUrl(provider, { id: "m", baseUrl: "https://model.example" })).toBe("https://model.example");
  });

  test("缺模型级字段时退回 provider 级", () => {
    expect(effectiveApi(provider, plain)).toBe("openai-responses");
    expect(effectiveBaseUrl(provider, plain)).toBe("https://provider.example");
  });

  test("两边都没有就是 undefined（过滤层据此报 provider-api-unset）", () => {
    expect(effectiveApi({ id: "p", models: [] }, plain)).toBeUndefined();
    expect(effectiveBaseUrl({ id: "p", models: [] }, plain)).toBeUndefined();
  });
});

describe("enrichLauncherConfig（内置目录富化）", () => {
  const fakeCatalog: BuiltinCatalog = {
    models: (providerId) =>
      providerId === "github-copilot"
        ? [{ id: "claude-fable-5.1", api: "anthropic-messages", baseUrl: "https://copilot.example", contextWindow: 1000000 }]
        : providerId === "opencode-go"
          ? [
              { id: "claude-haiku-5-5", api: "anthropic-messages", baseUrl: "https://go.example/anthropic" },
              { id: "beam-free", api: "openai-completions", baseUrl: "https://go.example/openai/v1" },
            ]
          : [],
    configuredProviders: () => ["github-copilot", "opencode-go"],
  };

  test("空 models 的 provider 从目录补全；非空 provider 原样", async () => {
    const config: LauncherConfig = {
      agentDir: "/tmp/unused",
      providers: [
        { id: "github-copilot", models: [] },
        { id: "acme", models: [{ id: "acme-large" }] },
      ],
      settings: {},
      issues: [],
    };
    const enriched = await enrichLauncherConfig(config, { catalog: fakeCatalog });
    expect(enriched.providers[0]!.models).toHaveLength(1);
    expect(enriched.providers[0]!.models[0]!.baseUrl).toBe("https://copilot.example");
    expect(enriched.providers[1]!.models[0]!.id).toBe("acme-large");
    // 原对象不被改动
    expect(config.providers[0]!.models).toHaveLength(0);
  });

  test("目录里也没有的 provider 保持空（不打断）", async () => {
    const config: LauncherConfig = {
      agentDir: "/tmp/unused",
      providers: [{ id: "ghost", models: [] }],
      settings: {},
      issues: [],
    };
    const enriched = await enrichLauncherConfig(config, { catalog: fakeCatalog });
    expect(enriched.providers[0]!.models).toHaveLength(0);
  });

  test("凭据仓库里有而 models.json 缺席的 provider → 合成补入（opencode-go 型）", async () => {
    const config: LauncherConfig = {
      agentDir: "/tmp/unused",
      providers: [{ id: "bailian", models: [{ id: "qwen" }] }],
      settings: {},
      issues: [],
    };
    const enriched = await enrichLauncherConfig(config, { catalog: fakeCatalog });
    const ids = enriched.providers.map((provider) => provider.id);
    expect(ids).toEqual(["bailian", "github-copilot", "opencode-go"]);
    const opengo = enriched.providers.find((provider) => provider.id === "opencode-go")!;
    expect(opengo.models.map((model) => model.id)).toEqual(["claude-haiku-5-5", "beam-free"]);
    expect(opengo.models[0]!.baseUrl).toBe("https://go.example/anthropic");
  });

  test("合成的 provider 有去重：models.json 已登记的 id 不重复；目录无模型的也不合成", async () => {
    const config: LauncherConfig = {
      agentDir: "/tmp/unused",
      providers: [
        { id: "github-copilot", models: [] }, // enrich 后非空，不重复合成
        { id: "ghost-cred", models: [] }, // 凭据有但目录无模型 → 不合成
      ],
      settings: {},
      issues: [],
    };
    const sparse: BuiltinCatalog = {
      models: (providerId) => (providerId === "github-copilot" ? [{ id: "m" }] : []),
      configuredProviders: () => ["github-copilot", "ghost-cred"],
    };
    const enriched = await enrichLauncherConfig(config, { catalog: sparse });
    // ghost-cred 是 models.json 里本来的空 provider（保持原样是既有行为）；
    // 断言它没有被「合成」出第二份，目录模型仍为空。
    expect(enriched.providers.map((provider) => provider.id)).toEqual(["github-copilot", "ghost-cred"]);
    expect(enriched.providers.find((provider) => provider.id === "ghost-cred")!.models).toHaveLength(0);
  });

  test("catalog: false 关闭富化（合成补入一并关闭）", async () => {
    const config: LauncherConfig = {
      agentDir: "/tmp/unused",
      providers: [{ id: "github-copilot", models: [] }],
      settings: {},
      issues: [],
    };
    const enriched = await enrichLauncherConfig(config, { catalog: false });
    expect(enriched.providers[0]!.models).toHaveLength(0);
  });
});

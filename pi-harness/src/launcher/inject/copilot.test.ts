/**
 * copilot 词汇的逐键断言：三协议的 TYPE/WIRE_API 映射、OAuth→BEARER 与
 * 静态 key→API_KEY、MAX_PROMPT_TOKENS、envRemove 全键清洗。
 */

import { describe, expect, test } from "bun:test";
import { buildCopilotInjection, copilotProviderType } from "./copilot";
import type { LauncherModel, LauncherProvider } from "../source";

const provider: LauncherProvider = {
  id: "acme",
  name: "Acme Gateway",
  api: "openai-responses",
  baseUrl: "https://acme.example/v1",
  models: [],
};

const model: LauncherModel = { id: "acme-large", contextWindow: 200000, maxTokens: 8192 };

describe("copilotProviderType", () => {
  test("anthropic-messages → anthropic；openai 系 → openai", () => {
    expect(copilotProviderType("anthropic-messages")).toBe("anthropic");
    expect(copilotProviderType("openai-responses")).toBe("openai");
    expect(copilotProviderType("openai-completions")).toBe("openai");
  });
});

describe("buildCopilotInjection", () => {
  test("openai-responses：TYPE=openai + WIRE_API=responses，静态 key 走 API_KEY", () => {
    const plan = buildCopilotInjection(provider, model, { kind: "api-key", key: "sk-stub", source: "auth-json" }, "openai-responses");
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const env = plan.value.env;
    expect(env["COPILOT_PROVIDER_BASE_URL"]).toBe("https://acme.example/v1");
    expect(env["COPILOT_MODEL"]).toBe("acme-large");
    expect(env["COPILOT_PROVIDER_TYPE"]).toBe("openai");
    expect(env["COPILOT_PROVIDER_WIRE_API"]).toBe("responses");
    expect(env["COPILOT_PROVIDER_MAX_PROMPT_TOKENS"]).toBe("200000");
    expect(env["COPILOT_PROVIDER_API_KEY"]).toBe("sk-stub");
    expect(env["COPILOT_PROVIDER_BEARER_TOKEN"]).toBeUndefined();
    expect(plan.value.program).toBe("copilot");
    expect(plan.value.args).toEqual([]);
  });

  test("openai-completions → WIRE_API=completions；models.json key 标注进 summary", () => {
    const plan = buildCopilotInjection(provider, model, { kind: "api-key", key: "sk", source: "models-json" }, "openai-completions");
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.value.env["COPILOT_PROVIDER_WIRE_API"]).toBe("completions");
      expect(plan.value.summary).toContain("models.json key");
    }
  });

  test("anthropic-messages：TYPE=anthropic，不设 WIRE_API", () => {
    const plan = buildCopilotInjection(provider, model, { kind: "api-key", key: "sk", source: "auth-json" }, "anthropic-messages");
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.value.env["COPILOT_PROVIDER_TYPE"]).toBe("anthropic");
      expect(plan.value.env["COPILOT_PROVIDER_WIRE_API"]).toBeUndefined();
    }
  });

  test("OAuth → BEARER_TOKEN（github-copilot 型），无 API_KEY", () => {
    const plan = buildCopilotInjection(
      provider,
      model,
      { kind: "oauth", access: "gho-access", refresh: "rt", expires: 0, status: "ready" },
      "openai-responses",
    );
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.value.env["COPILOT_PROVIDER_BEARER_TOKEN"]).toBe("gho-access");
      expect(plan.value.env["COPILOT_PROVIDER_API_KEY"]).toBeUndefined();
      expect(plan.value.summary).toContain("OAuth");
    }
  });

  test("缺 baseUrl 结构化失败", () => {
    const plan = buildCopilotInjection({ id: "p", models: [] }, model, { kind: "api-key", key: "sk", source: "auth-json" }, "openai-responses");
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.failure.code).toBe("base-url-missing");
  });

  test("envRemove 覆盖全部注入键", () => {
    const plan = buildCopilotInjection(provider, model, { kind: "api-key", key: "sk", source: "auth-json" }, "openai-responses");
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.value.envRemove).toEqual([
        "COPILOT_PROVIDER_BASE_URL",
        "COPILOT_MODEL",
        "COPILOT_PROVIDER_TYPE",
        "COPILOT_PROVIDER_WIRE_API",
        "COPILOT_PROVIDER_MAX_PROMPT_TOKENS",
        "COPILOT_PROVIDER_API_KEY",
        "COPILOT_PROVIDER_BEARER_TOKEN",
      ]);
    }
  });
});

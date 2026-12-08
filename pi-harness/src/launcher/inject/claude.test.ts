/**
 * claude 词汇的逐键断言：ANTHROPIC_* 五个键的取舍、headers 翻译、
 * envRemove 四键防继承、`--model` 参数与 summary。
 */

import { describe, expect, test } from "bun:test";
import { buildClaudeInjection } from "./claude";
import type { LauncherModel, LauncherProvider } from "../source";
import type { ApiKeyCredential, ClaudeCredential } from "./claude";

const provider: LauncherProvider = {
  id: "acme",
  name: "Acme Gateway",
  api: "anthropic-messages",
  baseUrl: "https://acme.example/anthropic",
  headers: { "x-gateway": "acme" },
  models: [],
};

const model: LauncherModel = {
  id: "acme-large",
  api: "anthropic-messages",
  contextWindow: 200000,
  maxTokens: 8192,
  headers: { "x-model-route": "large" },
};

const credential: ApiKeyCredential = { kind: "api-key", key: "sk-stub", source: "auth-json" };

describe("buildClaudeInjection", () => {
  const plan = buildClaudeInjection(provider, model, credential);
  test("组装成功且 program/args 就位", () => {
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.value.program).toBe("claude");
      expect(plan.value.args).toEqual(["--model", "acme-large"]);
    }
  });

  test("env 五键逐键断言", () => {
    if (!plan.ok) throw new Error("plan should be ok");
    const env = plan.value.env;
    expect(env["ANTHROPIC_BASE_URL"]).toBe("https://acme.example/anthropic");
    expect(env["ANTHROPIC_API_KEY"]).toBe("sk-stub");
    expect(env["ANTHROPIC_MODEL"]).toBe("acme-large");
    expect(env["ANTHROPIC_CUSTOM_HEADERS"]).toBe("x-gateway: acme\nx-model-route: large");
    expect(env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"]).toBe("200000");
    expect(Object.keys(env)).toHaveLength(5);
  });

  test("envRemove 先清四键防继承污染", () => {
    if (!plan.ok) throw new Error("plan should be ok");
    expect(plan.value.envRemove).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL"]);
  });

  test("没有 baseUrl 时不设 ANTHROPIC_BASE_URL（官方直连形态），contextWindow 缺省也不设", () => {
    const bare = buildClaudeInjection(
      { id: "official", models: [] },
      { id: "claude-x" },
      { kind: "api-key", key: "sk", source: "models-json" },
    );
    expect(bare.ok).toBe(true);
    if (bare.ok) {
      expect(bare.value.env["ANTHROPIC_BASE_URL"]).toBeUndefined();
      expect(bare.value.env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"]).toBeUndefined();
      expect(bare.value.env["ANTHROPIC_CUSTOM_HEADERS"]).toBeUndefined();
    }
  });

  test("headers 插值失败结构化冒出", () => {
    const bad = buildClaudeInjection(
      { ...provider, headers: { "x-bad": "$ZU_MISSING_VAR" } },
      model,
      credential,
      { env: {} },
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.failure.code).toBe("config-value-env-missing");
  });

  test("summary 带来源标签", () => {
    if (!plan.ok) throw new Error("plan should be ok");
    expect(plan.value.summary).toContain("claude ← Acme Gateway/acme-large");
    expect(plan.value.summary).toContain("存储 key");
  });
});

describe("buildClaudeInjection（OAuth 目录形态，github-copilot 彩蛋）", () => {
  const ghProvider: LauncherProvider = { id: "github-copilot", models: [] };
  const catalogModel: LauncherModel = {
    id: "claude-fable-5.1",
    api: "anthropic-messages",
    baseUrl: "https://api.individual.githubcopilot.com",
    headers: { "Editor-Version": "vscode/1.107.0" },
    contextWindow: 1000000,
  };
  const oauth: ClaudeCredential = { kind: "oauth", access: "gho-access", refresh: "r", expires: 9e15, status: "ready" };

  test("AUTH_TOKEN 注入 + 目录端点/headers + envRemove 五键", () => {
    const plan = buildClaudeInjection(ghProvider, catalogModel, oauth);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const env = plan.value.env;
    expect(env["ANTHROPIC_AUTH_TOKEN"]).toBe("gho-access");
    expect(env["ANTHROPIC_BASE_URL"]).toBe("https://api.individual.githubcopilot.com");
    expect(env["ANTHROPIC_CUSTOM_HEADERS"]).toBe("Editor-Version: vscode/1.107.0");
    expect(env["ANTHROPIC_MODEL"]).toBe("claude-fable-5.1");
    expect(env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"]).toBe("1000000");
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(plan.value.envRemove).toContain("ANTHROPIC_AUTH_TOKEN");
    expect(plan.value.summary).toContain("OAuth");
  });

  test("OAuth 无目录端点 → base-url-missing（无端点就没有注入语义）", () => {
    const plan = buildClaudeInjection(ghProvider, { id: "m" }, oauth);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.failure.code).toBe("base-url-missing");
  });
});

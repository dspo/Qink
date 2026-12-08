/**
 * 统一出口的裁决契约：协议过滤表全组合、凭据三态门、各家失败 code 的
 * 精确断言，以及一份端到端计划的完整形状。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInjection, AGENT_PROTOCOLS, type LauncherAgent } from "./index";
import type { CredentialState } from "../auth";
import type { LauncherModel, LauncherProvider } from "../source";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const providers: Record<string, LauncherProvider> = {
  anthropic: { id: "anthropic", api: "anthropic-messages", baseUrl: "https://a.example", models: [] },
  responses: { id: "responses", api: "openai-responses", baseUrl: "https://r.example", models: [] },
  completions: { id: "completions", api: "openai-completions", baseUrl: "https://c.example", models: [] },
  google: { id: "google", api: "google-generative-ai", baseUrl: "https://g.example", models: [] },
  noApi: { id: "noApi", models: [] },
};

const model: LauncherModel = { id: "m" };
const apiKey: CredentialState = { kind: "api-key", key: "sk", source: "auth-json" };

const allAgents: LauncherAgent[] = ["claude", "codex", "copilot"];

describe("协议过滤表全组合", () => {
  const combinations: { api: keyof typeof providers; allowed: LauncherAgent[] }[] = [
    { api: "anthropic", allowed: ["claude", "copilot"] },
    { api: "responses", allowed: ["codex", "copilot"] },
    { api: "completions", allowed: ["codex", "copilot"] },
    { api: "google", allowed: [] },
    { api: "noApi", allowed: [] },
  ];

  for (const { api, allowed } of combinations) {
    for (const agent of allAgents) {
      test(`${agent} ← ${api}：${allowed.includes(agent) ? "通过" : allowed.length === 0 ? "拒绝" : "拒绝"}`, () => {
        const plan = resolveInjection(agent, providers[api]!, model, apiKey, { stateDir: join(tmpdir(), "unused") });
        if (allowed.includes(agent)) {
          expect(plan.ok).toBe(true);
        } else {
          expect(plan.ok).toBe(false);
          if (!plan.ok) {
            expect(plan.failure.code).toBe(api === "noApi" ? "provider-api-unset" : "api-unsupported");
          }
        }
      });
    }
  }

  test("AGENT_PROTOCOLS 表本身与上述组合一致", () => {
    expect(AGENT_PROTOCOLS["claude"]).toEqual(["anthropic-messages"]);
    expect(AGENT_PROTOCOLS["codex"]).toEqual(["openai-responses", "openai-completions"]);
    expect(AGENT_PROTOCOLS["copilot"]).toEqual(["anthropic-messages", "openai-responses", "openai-completions"]);
  });
});

describe("凭据门", () => {
  /** 每个 agent 各自协议合法的 provider（协议门先于凭据门裁决）。 */
  const protocolProvider: Record<LauncherAgent, LauncherProvider> = {
    claude: providers["anthropic"]!,
    codex: providers["responses"]!,
    copilot: providers["responses"]!,
  };

  test("not-logged-in → credential-missing", () => {
    const plan = resolveInjection("claude", providers["anthropic"]!, model, { kind: "not-logged-in" });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.failure.code).toBe("credential-missing");
  });

  test("OAuth 待刷新 → oauth-needs-refresh（连 copilot 也拦）", () => {
    const needsRefresh: CredentialState = { kind: "oauth", access: "a", refresh: "r", expires: 0, status: "needs-refresh" };
    for (const agent of allAgents) {
      const plan = resolveInjection(agent, protocolProvider[agent], model, needsRefresh, { stateDir: "/tmp/unused" });
      expect(plan.ok).toBe(false);
      if (!plan.ok) expect(plan.failure.code).toBe("oauth-needs-refresh");
    }
  });

  test("OAuth 就绪：copilot 收，claude/codex 拒（oauth-not-injectable）", () => {
    const ready: CredentialState = { kind: "oauth", access: "a", refresh: "r", expires: 9e15, status: "ready" };
    expect(resolveInjection("copilot", protocolProvider["copilot"], model, ready).ok).toBe(true);
    for (const agent of ["claude", "codex"] as const) {
      const plan = resolveInjection(agent, protocolProvider[agent], model, ready, { stateDir: "/tmp/unused" });
      expect(plan.ok).toBe(false);
      if (!plan.ok) expect(plan.failure.code).toBe("oauth-not-injectable");
    }
  });

  test("OAuth 就绪 + github-copilot 目录形态 → claude 放行（彩蛋闸）", () => {
    const ready: CredentialState = { kind: "oauth", access: "gho", refresh: "r", expires: 9e15, status: "ready" };
    const ghProvider: LauncherProvider = { id: "github-copilot", models: [] };
    const catalogModel: LauncherModel = {
      id: "claude-fable-5.1",
      api: "anthropic-messages",
      baseUrl: "https://api.individual.githubcopilot.com",
      contextWindow: 1000000,
    };
    const plan = resolveInjection("claude", ghProvider, catalogModel, ready);
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.value.env["ANTHROPIC_AUTH_TOKEN"]).toBe("gho");
  });

  test("OAuth 就绪但非目录形态（provider 非内置 / 模型无 baseUrl）→ claude 仍拒", () => {
    const ready: CredentialState = { kind: "oauth", access: "a", refresh: "r", expires: 9e15, status: "ready" };
    expect(
      resolveInjection("claude", providers["anthropic"], model, ready).ok,
    ).toBe(false);
    const ghNoEndpoint: LauncherProvider = { id: "github-copilot", models: [] };
    expect(resolveInjection("claude", ghNoEndpoint, model, ready).ok).toBe(false);
  });
});

describe("端到端一份 codex 计划的完整形状", () => {
  test("preSpawn 在场且落盘后 CODEX_HOME 指向真实目录", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "zu-launcher-index-"));
    roots.push(stateDir);
    const plan = resolveInjection(
      "codex",
      providers["responses"]!,
      { id: "gpt-x", thinkingLevelMap: { high: "high" } },
      apiKey,
      { stateDir, realCodexHome: join(stateDir, "missing") },
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const done = plan.value.preSpawn?.();
    expect(done).toEqual({ ok: true, value: undefined });
    expect(plan.value.env["CODEX_HOME"]).toBe(join(stateDir, "codex-home"));
    expect(plan.value.summary).toContain("codex ← responses/gpt-x");
    expect(plan.value.summary).toContain("responses");
  });

  test("codex 无 stateDir → codex-home-error", () => {
    const plan = resolveInjection("codex", providers["responses"]!, model, apiKey);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.failure.code).toBe("codex-home-error");
  });
});

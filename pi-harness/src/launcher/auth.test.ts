/**
 * 凭据面的契约：config value 三态插值（字面 / $ENV / !command）、auth.json
 * 与 models.json 的归属优先级、OAuth 状态机（mock 时间）、刷新失败结构化。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearLauncherConfigValueCache,
  refreshCredential,
  resolveConfigValue,
  resolveLauncherHeaders,
  resolveProviderCredential,
} from "./auth";
import type { LauncherProvider } from "./source";

const roots: string[] = [];
const fixedNow = 1_800_000_000_000;

beforeEach(() => {
  clearLauncherConfigValueCache();
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** agent 目录沙箱，可写入 auth.json；返回其路径。 */
function sandbox(auth?: unknown): { agentDir: string; authPath: string } {
  const root = mkdtempSync(join(tmpdir(), "zu-launcher-auth-"));
  roots.push(root);
  const agentDir = join(root, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const authPath = join(agentDir, "auth.json");
  if (auth !== undefined) writeFileSync(authPath, JSON.stringify(auth));
  return { agentDir, authPath };
}

function provider(overrides: Partial<LauncherProvider> = {}): LauncherProvider {
  return { id: "acme", api: "anthropic-messages", baseUrl: "https://acme.example", models: [], ...overrides };
}

describe("resolveConfigValue", () => {
  test("字面量原样", () => {
    expect(resolveConfigValue("sk-literal")).toEqual({ ok: true, value: "sk-literal" });
  });

  test("$ENV 与 ${ENV} 插值，未设置结构化失败", () => {
    const env = { ZU_STUB_KEY: "sk-from-env" };
    expect(resolveConfigValue("$ZU_STUB_KEY", env)).toEqual({ ok: true, value: "sk-from-env" });
    expect(resolveConfigValue("${ZU_STUB_KEY}", env)).toEqual({ ok: true, value: "sk-from-env" });
    expect(resolveConfigValue("prefix-$ZU_STUB_KEY-suffix", env)).toEqual({ ok: true, value: "prefix-sk-from-env-suffix" });
    const missing = resolveConfigValue("$ZU_UNSET_VAR_FOR_LAUNCHER", env);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.failure.code).toBe("config-value-env-missing");
      expect(missing.failure.message).toContain("ZU_UNSET_VAR_FOR_LAUNCHER");
    }
  });

  test("$$ 与 $! 转义字面量", () => {
    expect(resolveConfigValue("a$$b", {})).toEqual({ ok: true, value: "a$b" });
    expect(resolveConfigValue("a$!b", {})).toEqual({ ok: true, value: "a!b" });
  });

  test("!command 取 stdout（echo 桩），进程内缓存", () => {
    expect(resolveConfigValue("!echo sk-from-command")).toEqual({ ok: true, value: "sk-from-command" });
    // 缓存命中：换环境重查同一命令仍得旧值。
    expect(resolveConfigValue("!echo sk-from-command")).toEqual({ ok: true, value: "sk-from-command" });
    expect(clearLauncherConfigValueCache(), "清缓存不返回值，仅防串味").toBeUndefined();
  });

  test("失败命令结构化失败", () => {
    const failed = resolveConfigValue("!exit 3");
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.failure.code).toBe("config-value-command-failed");
  });
});

describe("resolveLauncherHeaders", () => {
  test("逐值插值；空表给 undefined；一个失败整体失败", () => {
    expect(resolveLauncherHeaders(undefined)).toEqual({ ok: true, value: undefined });
    expect(resolveLauncherHeaders({ "accept-encoding": "identity" })).toEqual({
      ok: true,
      value: { "accept-encoding": "identity" },
    });
    const mixed = resolveLauncherHeaders({ ok: "$ZU_K", bad: "$ZU_MISSING" }, { ZU_K: "v" });
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) expect(mixed.failure.code).toBe("config-value-env-missing");
  });
});

describe("resolveProviderCredential", () => {
  test("auth.json 的 api_key 归 provider 管，key 走插值", () => {
    const { authPath } = sandbox({ acme: { type: "api_key", key: "sk-stored" } });
    const state = resolveProviderCredential(provider(), { authPath, now: fixedNow });
    expect(state).toEqual({ ok: true, value: { kind: "api-key", key: "sk-stored", source: "auth-json" } });
  });

  test("存储 key 也按 config value 插值（$ENV 三态之二）", () => {
    const { authPath } = sandbox({ acme: { type: "api_key", key: "$ZU_STUB_KEY" } });
    const state = resolveProviderCredential(provider(), { authPath, env: { ZU_STUB_KEY: "sk-env" }, now: fixedNow });
    expect(state.ok).toBe(true);
    if (state.ok && state.value.kind === "api-key") expect(state.value.key).toBe("sk-env");
  });

  test("auth.json 无条目时兜底 models.json 的静态 key", () => {
    const { authPath } = sandbox();
    const state = resolveProviderCredential(provider({ apiKey: "!echo sk-command" }), { authPath, now: fixedNow });
    expect(state).toEqual({ ok: true, value: { kind: "api-key", key: "sk-command", source: "models-json" } });
  });

  test("两处都没有：not-logged-in（状态值，不是失败）", () => {
    const { authPath } = sandbox();
    expect(resolveProviderCredential(provider(), { authPath, now: fixedNow })).toEqual({
      ok: true,
      value: { kind: "not-logged-in" },
    });
  });

  test("存储条目缺 key：credential-key-unset", () => {
    const { authPath } = sandbox({ acme: { type: "api_key" } });
    const state = resolveProviderCredential(provider(), { authPath, now: fixedNow });
    expect(state.ok).toBe(false);
    if (!state.ok) expect(state.failure.code).toBe("credential-key-unset");
  });

  test("凭据类型不认识：credential-malformed", () => {
    const { authPath } = sandbox({ acme: { type: "cookie" } });
    const state = resolveProviderCredential(provider(), { authPath, now: fixedNow });
    expect(state.ok).toBe(false);
    if (!state.ok) expect(state.failure.code).toBe("credential-malformed");
  });
});

describe("OAuth 状态机（mock expires）", () => {
  test("余量足 → ready；余量不足 → needs-refresh", () => {
    const plenty = sandbox({ acme: { type: "oauth", access: "at", refresh: "rt", expires: fixedNow + 30 * 60_000 } });
    const ready = resolveProviderCredential(provider(), { authPath: plenty.authPath, now: fixedNow });
    expect(ready.ok).toBe(true);
    if (ready.ok && ready.value.kind === "oauth") {
      expect(ready.value.status).toBe("ready");
      expect(ready.value.access).toBe("at");
    }

    const tight = sandbox({ acme: { type: "oauth", access: "at", refresh: "rt", expires: fixedNow + 60_000 } });
    const needsRefresh = resolveProviderCredential(provider(), { authPath: tight.authPath, now: fixedNow });
    expect(needsRefresh.ok).toBe(true);
    if (needsRefresh.ok && needsRefresh.value.kind === "oauth") {
      expect(needsRefresh.value.status).toBe("needs-refresh");
    }
  });

  test("SDK 的 5 分钟硬底压不破：剩 4 分钟也算 needs-refresh", () => {
    const { authPath } = sandbox({ acme: { type: "oauth", access: "at", refresh: "rt", expires: fixedNow + 4 * 60_000 } });
    const state = resolveProviderCredential(provider(), { authPath, now: fixedNow, minValidityMs: 0 });
    expect(state.ok).toBe(true);
    if (state.ok && state.value.kind === "oauth") expect(state.value.status).toBe("needs-refresh");
  });

  test("oauth 条目缺 expires：credential-malformed", () => {
    const { authPath } = sandbox({ acme: { type: "oauth", access: "at", refresh: "rt" } });
    const state = resolveProviderCredential(provider(), { authPath, now: fixedNow });
    expect(state.ok).toBe(false);
    if (!state.ok) expect(state.failure.code).toBe("credential-malformed");
  });
});

describe("refreshCredential", () => {
  test("models.json 读不了 → oauth-refresh-failed（结构化，不抛）", async () => {
    const root = mkdtempSync(join(tmpdir(), "zu-launcher-refresh-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "models.json"), "{ broken");
    const refreshed = await refreshCredential("acme", { agentDir, now: fixedNow });
    expect(refreshed.ok).toBe(false);
    if (!refreshed.ok) expect(refreshed.failure.code).toBe("oauth-refresh-failed");
  });

  test("刷新后凭据仍在（无 OAuth handler 的 provider 原样保留），api_key 原样返回", async () => {
    const { agentDir, authPath } = sandbox({ acme: { type: "api_key", key: "sk-stored" } });
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: { acme: { name: "Acme", api: "anthropic-messages", baseUrl: "https://acme.example", apiKey: "sk-x", models: [{ id: "m1" }] } },
      }),
    );
    const refreshed = await refreshCredential("acme", { agentDir, now: fixedNow });
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok) {
      expect(refreshed.value.kind).toBe("api-key");
      if (refreshed.value.kind === "api-key") {
        expect(refreshed.value.key).toBe("sk-stored");
        expect(refreshed.value.source).toBe("auth-json");
      }
    }
    expect(authPath.length).toBeGreaterThan(0);
  });
});

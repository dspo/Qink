/**
 * codex 词汇的契约：假 CODEX_HOME 的符号链接与 0600、config.toml 逐键、
 * env_key 命名与 ascii-safe 键、wire_api 映射。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleCodexHome,
  buildCodexInjection,
  codexEnvKeyName,
  codexProviderKey,
  renderCodexConfig,
} from "./codex";
import type { LauncherModel, LauncherProvider } from "../source";
import type { ApiKeyCredential } from "./claude";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zu-launcher-codex-"));
  roots.push(dir);
  return dir;
}

const provider: LauncherProvider = {
  id: "acme",
  name: "Acme Gateway",
  api: "openai-responses",
  baseUrl: "https://acme.example/v1",
  models: [],
};

const model: LauncherModel = {
  id: "acme-large",
  contextWindow: 200000,
  maxTokens: 8192,
};

const credential: ApiKeyCredential = { kind: "api-key", key: "sk-stub", source: "models-json" };

describe("命名派生", () => {
  test("provider 键：小写、ASCII 安全、可作 TOML 裸键", () => {
    expect(codexProviderKey("Acme Gateway#2")).toBe("acme-gateway-2");
    expect(codexProviderKey("openai")).toBe("openai");
  });

  test("env_key 变量名以 ZU_ 开头，非法字符折叠成下划线", () => {
    expect(codexEnvKeyName("acme")).toBe("ZU_ACME_API_KEY");
    expect(codexEnvKeyName("my provider/x")).toBe("ZU_MY_PROVIDER_X_API_KEY");
  });
});

describe("renderCodexConfig", () => {
  test("responses 协议逐键断言", () => {
    const toml = renderCodexConfig(provider, model, { envKeyName: "ZU_ACME_API_KEY" });
    expect(toml).toContain('model = "acme-large"');
    expect(toml).toContain('model_provider = "acme"');
    expect(toml).toContain("[model_providers.acme]");
    expect(toml).toContain('name = "Acme Gateway"');
    expect(toml).toContain('base_url = "https://acme.example/v1"');
    expect(toml).toContain('env_key = "ZU_ACME_API_KEY"');
    expect(toml).toContain('wire_api = "responses"');
    expect(toml).toContain('model_reasoning_effort = "high"');
    expect(toml).toContain("model_context_window = 200000");
    // 无既有配置时不生成 projects 信任段
    expect(toml).not.toContain("[projects.");
    // key 不进配置文件
    expect(toml).not.toContain("sk-stub");
  });

  test("cwd 提供时 trust_level 落 projects 段（官方 schema 落位）", () => {
    const toml = renderCodexConfig(provider, model, {
      envKeyName: "ZU_ACME_API_KEY",
      cwd: "/tmp/proj",
    });
    expect(toml).toContain('[projects."/tmp/proj"]');
    expect(toml).toContain('trust_level = "trusted"');
    // 不落在 model_providers 段内
    const providerSection = toml.slice(toml.indexOf("[model_providers.acme]"), toml.indexOf("[projects."));
    expect(providerSection).not.toContain("trust_level");
  });

  test("completions 协议映射 wire_api；thinking 映射给出 model_reasoning_effort", () => {
    const completions = renderCodexConfig(
      { ...provider, api: "openai-completions" },
      { ...model, api: "openai-completions", thinkingLevelMap: { high: "high", off: null } },
      { envKeyName: "ZU_ACME_API_KEY" },
    );
    expect(completions).toContain('wire_api = "completions"');
    expect(completions).toContain('model_reasoning_effort = "high"');

    const lowLevel = renderCodexConfig(
      provider,
      { ...model, thinkingLevelMap: { low: "minimal", high: null } },
      { envKeyName: "ZU_ACME_API_KEY", thinkingLevel: "high" },
    );
    // 所查档位是 null（不支持）→ 回落 "high"（有既有配置时永不缺省）
    expect(lowLevel).toContain('model_reasoning_effort = "high"');

    const mappedLow = renderCodexConfig(
      provider,
      { ...model, thinkingLevelMap: { low: "minimal" } },
      { envKeyName: "ZU_ACME_API_KEY", thinkingLevel: "low" },
    );
    expect(mappedLow).toContain('model_reasoning_effort = "minimal"');
  });

  test("既有配置合并：mcp_servers 保留，被接管的段与键让位", () => {
    const existing = [
      "# 用户注释",
      'model = "gpt-5"',
      'model_provider = "openai"',
      'model_reasoning_effort = "medium"',
      "approval_policy = \"never\"",
      "",
      "[mcp_servers.docs]",
      'command = "docsmcp"',
      "",
      "[model_providers.old]",
      'name = "Old"',
      'base_url = "https://old.example"',
      'env_key = "OLD_KEY"',
      'wire_api = "completions"',
      "",
      '[projects."/other/place"]',
      'trust_level = "trusted"',
      "",
      "[profiles.fast]",
      'model = "gpt-5-mini"',
      'model_provider = "openai"',
      'model_reasoning_effort = "low"',
    ].join("\n");
    const toml = renderCodexConfig(provider, model, {
      envKeyName: "ZU_ACME_API_KEY",
      existingConfig: existing,
      cwd: "/tmp/proj",
    });
    // 用户设置保留
    expect(toml).toContain('approval_policy = "never"');
    expect(toml).toContain("[mcp_servers.docs]");
    expect(toml).toContain('command = "docsmcp"');
    expect(toml).toContain('[projects."/other/place"]');
    // profiles 段内的同名键是 profile 级设置（th_VHNNP0）：整段原样保留，
    // 不被顶层四键剥离误伤、其 effort 也不得提升为顶层值。
    expect(toml).toContain("[profiles.fast]");
    expect(toml).toContain('model = "gpt-5-mini"');
    expect(toml).toContain('model_reasoning_effort = "low"');
    // 被接管的键取新值；effort 用户旧值保留（Pi 无映射时）
    expect(toml).toContain('model = "acme-large"');
    expect(toml).toContain('model_provider = "acme"');
    expect(toml).toContain('model_reasoning_effort = "medium"');
    expect(toml).toContain('base_url = "https://acme.example/v1"');
    // 旧 provider 段与本次 project 段不残留旧值；本次信任段在
    expect(toml).not.toContain("[model_providers.old]");
    expect(toml).not.toContain("https://old.example");
    expect(toml).toContain('[projects."/tmp/proj"]');
    const projectBody = toml.slice(toml.indexOf('[projects."/tmp/proj"]'));
    expect(projectBody).toContain('trust_level = "trusted"');
  });

  test("TOML 字符串转义：引号、反斜杠、换行", () => {
    const escaped = renderCodexConfig(
      { id: "p", name: 'Weird "name" \\ here\nsecond line', baseUrl: "https://p.example", models: [] },
      { id: "m" },
      { envKeyName: "ZU_P_API_KEY" },
    );
    expect(escaped).toContain('name = "Weird \\"name\\" \\\\ here\\nsecond line"');
  });
});

describe("buildCodexInjection", () => {
  test("env 带 CODEX_HOME 与 env_key 命名变量；envRemove 清 OPENAI_API_KEY", () => {
    const plan = buildCodexInjection(provider, model, credential, { stateDir: freshDir() });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.value.program).toBe("codex");
      expect(plan.value.args).toEqual([]);
      expect(plan.value.env["CODEX_HOME"]).toContain("codex-home");
      expect(plan.value.env["ZU_ACME_API_KEY"]).toBe("sk-stub");
      expect(plan.value.envRemove).toEqual(["OPENAI_API_KEY"]);
      expect(plan.value.preSpawn).toBeFunction();
    }
  });

  test("缺 baseUrl 结构化失败", () => {
    const plan = buildCodexInjection({ id: "p", models: [] }, model, credential, { stateDir: freshDir() });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.failure.code).toBe("base-url-missing");
  });

  test("preSpawn 读真实 config.toml 合并：用户设置保留、本次接管生效", () => {
    const stateDir = freshDir();
    const real = join(stateDir, "real-codex");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "config.toml"), 'model = "gpt-5"\n[mcp_servers.docs]\ncommand = "docsmcp"\n');
    const plan = buildCodexInjection(provider, model, credential, {
      stateDir,
      realCodexHome: real,
      cwd: "/tmp/proj",
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const written = plan.value.preSpawn();
    expect(written.ok).toBe(true);
    const toml = readFileSync(join(stateDir, "codex-home", "config.toml"), "utf8");
    expect(toml).toContain("[mcp_servers.docs]");
    expect(toml).toContain('command = "docsmcp"');
    expect(toml).toContain('model = "acme-large"');
    expect(toml).toContain('[projects."/tmp/proj"]');
  });
});

describe("assembleCodexHome", () => {
  test("真实 ~/.codex 缺席时只有 config.toml，0600 私有", () => {
    const stateDir = freshDir();
    const result = assembleCodexHome({ stateDir, configToml: 'model = "m"\n', realCodexHome: join(stateDir, "no-such-codex") });
    expect(result.ok).toBe(true);
    const home = join(stateDir, "codex-home");
    expect(readdirSync(home).sort()).toEqual(["config.toml"]);
    expect(statSync(join(home, "config.toml")).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(home, "config.toml"), "utf8")).toContain('model = "m"');
  });

  test("真实目录存在：除 config.toml 外全部 symlink 进假目录", () => {
    const stateDir = freshDir();
    const real = join(stateDir, "real-codex");
    mkdirSync(join(real, "sessions"), { recursive: true });
    writeFileSync(join(real, "auth.json"), '{"stub": true}');
    writeFileSync(join(real, "config.toml"), "# 真实配置，不该被链接");
    const result = assembleCodexHome({ stateDir, configToml: 'model = "m"\n', realCodexHome: real });
    expect(result.ok).toBe(true);
    const home = join(stateDir, "codex-home");
    expect(readdirSync(home).sort()).toEqual(["auth.json", "config.toml", "sessions"]);
    expect(readlinkSync(join(home, "auth.json"))).toBe(join(real, "auth.json"));
    expect(statSync(join(home, "sessions")).isDirectory()).toBe(true);
    expect(readFileSync(join(home, "config.toml"), "utf8")).toContain('model = "m"');
  });

  test("重复落盘：旧目录让位，不留 staging 残骸", () => {
    const stateDir = freshDir();
    expect(assembleCodexHome({ stateDir, configToml: 'model = "a"\n', realCodexHome: join(stateDir, "missing") }).ok).toBe(true);
    expect(assembleCodexHome({ stateDir, configToml: 'model = "b"\n', realCodexHome: join(stateDir, "missing") }).ok).toBe(true);
    const home = join(stateDir, "codex-home");
    expect(readFileSync(join(home, "config.toml"), "utf8")).toContain('model = "b"');
    expect(readdirSync(stateDir).filter((name) => name.startsWith("codex-home-"))).toEqual([]);
  });
});

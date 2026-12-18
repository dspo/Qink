// pi-config 自测（P3 泳道 K）：hand-roll 模型来源构建（语义 informed by Pi SDK，
// 独立实现）——解析/方言过滤/缺省策略/损坏面/key 不落清单。经 `harness run` 执行
// （ctest pi_config）；结果以 {"kind":"selftest","suite":"pi-config",...} raw JSON
// 写 stdout，失败抛错（非零退出）。
import { exit, print } from "engine:runtime";
import { create_dir, remove, write_file } from "engine:fs";
import { buildModelSource, buildPiCatalog, bootstrapModelSource } from "../business/pi-config.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// fixture：双 provider（anthropic-messages）+ openai 方言 + 覆盖面-only。
const MODELS = JSON.stringify({
  $schema: "https://pi.dev/schemas/models.schema.json",
  providers: {
    alpha: {
      name: "Alpha",
      api: "anthropic-messages",
      baseUrl: "https://alpha.example/api",
      models: [
        { id: "m-big", name: "M Big", contextWindow: 1000000, maxTokens: 32000, reasoning: true },
        { id: "m-small" }, // 缺省字段：name→id、contextWindow→128000、reasoning→false
      ],
      modelOverrides: { "m-small": { name: "M Small", contextWindow: 200000 } },
    },
    beta: {
      api: "anthropic-messages",
      baseUrl: "https://beta.example/v1",
      models: [{ id: "b-1", name: "B One" }],
    },
    openaiProv: {
      api: "openai-completions",
      baseUrl: "https://o.example",
      models: [{ id: "o-1" }],
    },
    googleProv: {
      api: "google-generative-ai",
      baseUrl: "https://g.example",
      models: [{ id: "g-1" }],
    },
    builtin: { modelOverrides: { "claude-x": { contextWindow: 1000000 } } },
  },
});
const AUTH = JSON.stringify({
  alpha: { type: "api_key", key: "sk-alpha-secret" }, // 真实 Pi auth.json 形态
  beta: { type: "oauth", provider: "beta" },
});
const SETTINGS = JSON.stringify({ defaultProvider: "alpha", defaultModel: "m-big" });

// ---- 1. 正常构建：路由/清单/缺省策略 ----

const ok = buildModelSource(MODELS, AUTH, SETTINGS);
check("ok_true", ok.ok === true);
check("selected_settings_hit", ok.selected === "alpha/m-big");
check("config_model_key", ok.config.model === "alpha/m-big");
check("config_baseUrl", ok.config.baseUrl === "https://alpha.example/api");
check("config_contextWindow", ok.config.contextWindow === "1000000");
const routes = ok.routes;
check("routes_alpha", routes["alpha/m-big"]?.model === "m-big" && routes["alpha/m-big"]?.wire === "anthropic-messages");
check("routes_beta", routes["beta/b-1"]?.baseUrl === "https://beta.example/v1");
check("routes_alpha_has_key", routes["alpha/m-big"]?.apiKey === "sk-alpha-secret");
check("routes_beta_no_key_inherit", routes["beta/b-1"]?.apiKey === undefined);
check("fallbacks_same_provider_only", ok.config.fallbackModels === JSON.stringify(["alpha/m-small"]));
check(
  "override_merged",
  ok.models.some((m) => m.id === "m-small" && m.name === "M Small" && m.contextWindow === 200000),
);
check("defaults_128k", ok.models.some((m) => m.id === "b-1" && m.contextWindow === 128000));
check(
  "haskey_flags",
  ok.models.find((m) => m.provider === "alpha")?.hasKey === true &&
    ok.models.find((m) => m.provider === "beta")?.hasKey === false,
);
check(
  "skipped_dialect",
  ok.skipped.some((s) => s.provider === "googleProv" && s.reason.startsWith("wire_dialect_unsupported")),
);
check("openai_included", ok.models.some((m) => m.provider === "openaiProv" && m.id === "o-1"));
check("routes_openai_wire", routes["openaiProv/o-1"]?.wire === "openai-completions");
check("config_wire", ok.config.wire === "anthropic-messages");
check("skipped_overrides_only", ok.skipped.some((s) => s.provider === "builtin" && s.reason === "no_api"));
// Pi 源跳过 Thinking 独占 provider（opencode-go / opencode）：路由键不相交。
const ownedOnly = buildModelSource(
  JSON.stringify({
    providers: {
      "opencode-go": {
        api: "anthropic-messages",
        baseUrl: "https://owned.example",
        models: [{ id: "owned-go" }],
      },
      opencode: {
        api: "anthropic-messages",
        baseUrl: "https://owned.example/zen",
        models: [{ id: "owned-zen" }],
      },
    },
  }),
  "",
  "",
);
check(
  "source_owned_thinking_skipped_in_build_model_source",
  ownedOnly.ok === false &&
    ownedOnly.error === "no_usable_providers" &&
    ownedOnly.skipped.some((s) => s.provider === "opencode-go" && s.reason === "source_owned:thinking") &&
    ownedOnly.skipped.some((s) => s.provider === "opencode" && s.reason === "source_owned:thinking") &&
    !Object.keys(ownedOnly.routes).some((k) => k.startsWith("opencode-go/") || k.startsWith("opencode/")),
);

// ---- 2. key 绝不落清单/路由键（事件面同源字段） ----

const leak = JSON.stringify(ok.models) + JSON.stringify(ok.skipped) + Object.keys(routes).join(",");
check("no_key_leak_in_models", !leak.includes("sk-alpha-secret"));

// ---- 3. 缺省策略退阶：settings 缺失 → 首有凭据 provider 首 model ----

const noSettings = buildModelSource(MODELS, AUTH, "");
check("default_first_keyed_provider", noSettings.ok && noSettings.selected === "alpha/m-big");
const noAuth = buildModelSource(MODELS, "", "");
check("default_first_provider_no_auth", noAuth.ok && noAuth.selected === "alpha/m-big");

// ---- 4. 损坏/缺失面：明确错误，不抛异常 ----

check("missing_models", buildModelSource("", AUTH, SETTINGS).error === "models_missing");
check("corrupt_models", buildModelSource("{not json", AUTH, SETTINGS).error === "models_parse_failed");
check("no_providers", buildModelSource("{}", AUTH, SETTINGS).error === "providers_missing");
const unusable = buildModelSource(
  JSON.stringify({
    providers: { googleProv: { api: "google-generative-ai", baseUrl: "x", models: [{ id: "g" }] } },
  }),
  AUTH,
  SETTINGS,
);
check("no_usable_providers", unusable.ok === false && unusable.error === "no_usable_providers");
check("bom_tolerated", buildModelSource("\uFEFF" + MODELS, AUTH, SETTINGS).ok === true);

// ---- 5. 组合构建（models.json 自建 + models-store.json 内置目录 + oauth bearer） ----

const STORE = JSON.stringify({
  anthropic: {
    models: [
      {
        id: "claude-x",
        name: "Claude X",
        api: "anthropic-messages",
        baseUrl: "https://anthropic.example",
        contextWindow: 1000000,
        maxTokens: 128000,
        reasoning: true,
      },
      {
        id: "claude-google",
        name: "Claude Google",
        api: "google-generative-ai",
        baseUrl: "https://anthropic.example",
        contextWindow: 128000,
        maxTokens: 8192,
        reasoning: false,
      },
    ],
  },
  "opencode-go": {
    models: [
      {
        id: "go-1",
        name: "Go One",
        api: "openai-completions",
        baseUrl: "https://go.example/v1",
        contextWindow: 200000,
        maxTokens: 64000,
        reasoning: false,
      },
    ],
  },
  storeonly: {
    models: [
      {
        id: "st-1",
        name: "Store One",
        api: "openai-completions",
        baseUrl: "https://store.example/v1",
        contextWindow: 200000,
        maxTokens: 64000,
        reasoning: false,
      },
    ],
  },
  "codex-only": {
    models: [
      {
        id: "codex-1",
        name: "Codex One",
        api: "openai-codex-responses",
        baseUrl: "https://codex.example",
        contextWindow: 128000,
        maxTokens: 16384,
        reasoning: true,
      },
    ],
  },
});
const CAT_MODELS = JSON.stringify({
  providers: {
    bailian: {
      name: "百炼",
      api: "anthropic-messages",
      baseUrl: "https://bailian.example/anthropic",
      models: [
        {
          id: "glm-5.4",
          name: "GLM-5.4",
          contextWindow: 1048576,
          maxTokens: 131072,
          reasoning: true,
        },
      ],
    },
    oauthprov: {
      api: "openai-completions",
      baseUrl: "https://oauth.example/v1",
      models: [{ id: "o-1", name: "OAuth One", contextWindow: 64000 }],
    },
    // modelOverrides-only：models.json 未完整定义 → 回落 models-store.json 目录。
    anthropic: { modelOverrides: { "claude-x": { name: "Claude X Override" } } },
    // Thinking 源独占 provider：Pi 源必须跳过（路由键不相交）。
    "opencode-go": {
      name: "Pi OC Go",
      api: "anthropic-messages",
      baseUrl: "https://pi-owned.example/go",
      models: [{ id: "pi-go" }],
    },
    opencode: {
      name: "Pi OC Zen",
      api: "openai-completions",
      baseUrl: "https://pi-owned.example/zen",
      models: [{ id: "pi-zen" }],
    },
  },
});
const CAT_AUTH = JSON.stringify({
  bailian: { type: "api_key", key: "sk-bailian-secret" },
  oauthprov: { type: "oauth", access: "oauth-access-secret", refresh: "r" },
  anthropic: { type: "oauth", access: "anthropic-access-secret", refresh: "r" },
  "opencode-go": { type: "api_key", key: "go-secret" },
  storeonly: { type: "api_key", key: "store-secret" },
});
const CAT_SETTINGS = JSON.stringify({ defaultProvider: "bailian", defaultModel: "glm-5.4" });
const cat = buildPiCatalog({
  modelsText: CAT_MODELS,
  authText: CAT_AUTH,
  settingsText: CAT_SETTINGS,
  storeText: STORE,
});
check("catalog_ok", cat.ok === true);
check("catalog_selected_settings", cat.selected === "bailian/glm-5.4");
check(
  "catalog_custom_route",
  cat.routes["bailian/glm-5.4"]?.baseUrl === "https://bailian.example/anthropic" &&
    cat.routes["bailian/glm-5.4"]?.wire === "anthropic-messages" &&
    cat.routes["bailian/glm-5.4"]?.contextWindow === 1048576 &&
    cat.routes["bailian/glm-5.4"]?.apiKey === "sk-bailian-secret",
);
check(
  "catalog_custom_item_meta",
  cat.items.some(
    (i) =>
      i.provider === "bailian" &&
      i.id === "glm-5.4" &&
      i.name === "GLM-5.4" &&
      i.providerName === "百炼" &&
      i.contextWindow === 1048576 &&
      i.maxTokens === 131072 &&
      i.reasoning === true &&
      i.hasKey === true &&
      i.current === true,
  ),
);
check(
  "catalog_oauth_bearer",
  cat.routes["oauthprov/o-1"]?.apiKey === "oauth-access-secret" &&
    cat.routes["oauthprov/o-1"]?.auth === "bearer" &&
    cat.routes["oauthprov/o-1"]?.wire === "openai-completions" &&
    cat.models.find((m) => m.provider === "oauthprov")?.hasKey === true,
);
check(
  "catalog_store_provider_route",
  cat.routes["storeonly/st-1"]?.baseUrl === "https://store.example/v1" &&
    cat.routes["storeonly/st-1"]?.wire === "openai-completions" &&
    cat.routes["storeonly/st-1"]?.contextWindow === 200000 &&
    cat.routes["storeonly/st-1"]?.apiKey === "store-secret",
);
check(
  "catalog_store_item_meta",
  cat.items.some(
    (i) =>
      i.provider === "storeonly" &&
      i.id === "st-1" &&
      i.contextWindow === 200000 &&
      i.maxTokens === 64000 &&
      i.reasoning === false &&
      i.hasKey === true &&
      i.current === false &&
      i.providerName === undefined,
  ),
);
check(
  "catalog_source_owned_thinking_skipped",
  cat.skipped.some((s) => s.provider === "opencode-go" && s.reason === "source_owned:thinking") &&
    cat.skipped.some((s) => s.provider === "opencode" && s.reason === "source_owned:thinking") &&
    cat.skipped.filter((s) => s.provider === "opencode-go" && s.reason === "source_owned:thinking").length === 1 &&
    !Object.keys(cat.routes).some((k) => k.startsWith("opencode-go/") || k.startsWith("opencode/")) &&
    !cat.items.some((i) => i.provider === "opencode-go" || i.provider === "opencode"),
);
check(
  "catalog_provider_name_from_models_json",
  cat.items.find((i) => i.provider === "bailian")?.providerName === "百炼" &&
    cat.items.find((i) => i.provider === "oauthprov")?.providerName === undefined &&
    cat.items.find((i) => i.provider === "anthropic")?.providerName === undefined,
);
check(
  "catalog_store_overrides_oauth_bearer",
  cat.routes["anthropic/claude-x"]?.apiKey === "anthropic-access-secret" &&
    cat.routes["anthropic/claude-x"]?.auth === "bearer" &&
    cat.routes["anthropic/claude-x"]?.baseUrl === "https://anthropic.example" &&
    cat.items.some(
      (i) =>
        i.provider === "anthropic" &&
        i.id === "claude-x" &&
        i.name === "Claude X Override" &&
        i.contextWindow === 1000000 &&
        i.maxTokens === 128000 &&
        i.reasoning === true,
    ),
);
check(
  "catalog_skipped_store_wire",
  cat.skipped.some(
    (s) =>
      s.provider === "anthropic" && s.reason === "wire_dialect_unsupported:google-generative-ai",
  ) &&
    cat.skipped.some(
      (s) => s.provider === "codex-only" && s.reason.startsWith("wire_dialect_unsupported"),
    ),
);
const catLeak = JSON.stringify(cat.models) + JSON.stringify(cat.items) + JSON.stringify(cat.skipped);
check(
  "catalog_no_key_leak",
  !catLeak.includes("sk-bailian-secret") &&
    !catLeak.includes("oauth-access-secret") &&
    !catLeak.includes("anthropic-access-secret") &&
    !catLeak.includes("go-secret"),
);

// ---- 6. bootstrap：读 cfg.piAgentDir 四文件写回 __config；宿主显式 model 不覆盖 ----

function writeFixtureDir(files) {
  const dir = "/tmp/pi-config-selftest-" + Date.now() + "-" + Math.floor(Math.random() * 1e6);
  create_dir(dir);
  for (const [name, content] of Object.entries(files)) write_file(dir + "/" + name, content);
  return dir;
}

const hostDir = writeFixtureDir({
  "models.json": MODELS,
  "auth.json": AUTH,
  "settings.json": SETTINGS,
  "models-store.json": "{}",
});
const host = { piAgentDir: hostDir };
globalThis.__config = host;
const boot = bootstrapModelSource();
check("bootstrap_ok", boot !== null && boot.ok);
check("bootstrap_applies_model", host.model === "alpha/m-big");
check(
  "bootstrap_applies_routes",
  typeof host.virtualModels === "string" && host.virtualModels.includes("alpha/m-big"),
);
check("bootstrap_applies_key", host.apiKey === "sk-alpha-secret");
check("bootstrap_applies_wire", host.wire === "anthropic-messages");
host.model = "cli-default-model"; // CLI/env 预置缺省不挡 Pi 真源（注入即声明）
bootstrapModelSource();
check("bootstrap_overrides_cli_defaults", host.model === "alpha/m-big");

delete globalThis.__config;
check("bootstrap_absent_null", bootstrapModelSource() === null);

// piAgentDir 存在但 models.json 缺失 → 既有错误面（ok:false + error），不崩。
const emptyDir = writeFixtureDir({ "auth.json": AUTH });
globalThis.__config = { piAgentDir: emptyDir };
const missing = bootstrapModelSource();
check(
  "bootstrap_missing_models_error",
  missing !== null && missing.ok === false && missing.error === "models_missing",
);
delete globalThis.__config;

// 组合构建（含 models-store.json）经四文件读取生效。
const catDir = writeFixtureDir({
  "models.json": CAT_MODELS,
  "auth.json": CAT_AUTH,
  "settings.json": CAT_SETTINGS,
  "models-store.json": STORE,
});
const catHost = { piAgentDir: catDir };
globalThis.__config = catHost;
const catBoot = bootstrapModelSource();
check("bootstrap_catalog_ok", catBoot !== null && catBoot.ok && catBoot.selected === "bailian/glm-5.4");
check(
  "bootstrap_catalog_store_routes",
  typeof catHost.virtualModels === "string" &&
    catHost.virtualModels.includes("anthropic/claude-x") &&
    catHost.virtualModels.includes("storeonly/st-1") &&
    !catHost.virtualModels.includes("opencode-go/") &&
    !catHost.virtualModels.includes("opencode/") &&
    catBoot !== null &&
    catBoot.skipped.some((s) => s.provider === "opencode-go" && s.reason === "source_owned:thinking"),
);
check("bootstrap_catalog_store_ui_gate", catBoot?.routes["anthropic/claude-x"]?.auth === "bearer");
delete globalThis.__config;
for (const dir of [hostDir, emptyDir, catDir]) {
  try {
    remove(dir);
  } catch {
    // 清理失败不影响断言
  }
}

// ---- 汇总 ----

const pass = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "pi-config", ok: pass, checks, failures }));
if (!pass) throw new Error("pi_config_selftest failed: " + JSON.stringify(failures));
exit(0);

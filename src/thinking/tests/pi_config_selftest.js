// pi-config 自测（P3 泳道 K）：hand-roll 模型来源构建（语义 informed by Pi SDK，
// 独立实现）——解析/方言过滤/缺省策略/损坏面/key 不落清单。经 `harness run` 执行
// （ctest pi_config）；结果以 {"kind":"selftest","suite":"pi-config",...} raw JSON
// 写 stdout，失败抛错（非零退出）。
import { exit, print } from "engine:runtime";
import { buildModelSource, bootstrapModelSource } from "../business/pi-config.js";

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

// ---- 5. bootstrap：写回 __config；宿主显式 model 不覆盖 ----

const host = { piModelsJson: MODELS, piAuthJson: AUTH, piSettingsJson: SETTINGS };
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

// ---- 汇总 ----

const pass = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "pi-config", ok: pass, checks, failures }));
if (!pass) throw new Error("pi_config_selftest failed: " + JSON.stringify(failures));
exit(0);

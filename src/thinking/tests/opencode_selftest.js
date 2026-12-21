// OpenCode provider 业务层自测（纯业务，不触网）：
//   - wire headersForWire：缺省逐字节不变；bearer 替换 x-api-key；附加 headers 追加；
//   - router 新字段 normalize / mergeRoutes / resolve 副本；
//   - catalog：协议映射 / 过滤 / quirk 表（context/maxTokens/reasoning qwen 改判/
//     thinking 档位/长缓存标注/免费 Zen public） / skipped；
//   - 目录缓存 round-trip / 损坏 / 版本不符；
//   - auth_store：凭证库（GrantedStore）读写——RMW 不触碰其它集成行 / methodID 与
//     metadata 未知字段保留 / getCredential / ensureFresh 无刷新路径 / 摘要与登录
//     表单不含密钥材料；registry；
//   - route_auth：opencodeSessionId 与 sha256 派生一致 / resolveRouteApiKey / routeWireOptions。
// 经 `harness run` 执行（ctest opencode_selftest）。
import { exit, print } from "engine:runtime";
import { mkdir, read_file, remove, write_file } from "engine:fs";
import { readStore, writeStore } from "engine:granted";
import { sha256 } from "engine:crypto";
import { headersForWire } from "../business/providers/wire.js";
import { openAIHeaders } from "../business/providers/openai.js";
import { ProviderRouter, normalizeRoute, parseRoutes } from "../business/router.js";
import {
  OPENCODE_MODEL_QUIRKS,
  buildCatalog,
  catalogCachePath,
  credentialStateFromAuth,
  loadCatalogCache,
  mergePartialCatalog,
  requestQuirksFor,
  writeCatalogCache,
} from "../business/providers/opencode/catalog.js";
import {
  ensureFresh,
  getAuthSummary,
  getCredential,
  hasCredential,
  readCredentialEntry,
  resetAuthStoreCache,
  saveApiCredential,
  saveOAuthCredential,
  updateCredential,
} from "../business/providers/opencode/auth_store.js";
import {
  findLoginProvider,
  listLoginProviders,
} from "../business/providers/opencode/registry.js";
import {
  opencodeSessionId,
  resolveRouteApiKey,
  routeWireOptions,
} from "../business/providers/opencode/route_auth.js";
import { isGoModelKey } from "../business/providers/opencode/usage.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}
function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---- 1. wire headers：缺省逐字节一致 + bearer + 附加 headers ----
{
  const baseAnthropic = ["content-type: application/json", "x-api-key: k1", "anthropic-version: 2023-06-01"];
  check("headers_anthropic_default_bytes", same(headersForWire("anthropic-messages", "k1"), baseAnthropic));
  check("headers_anthropic_empty_opts_bytes", same(headersForWire("anthropic-messages", "k1", {}), baseAnthropic));
  const bearer = headersForWire("anthropic-messages", "tok", { auth: "bearer" });
  check(
    "headers_anthropic_bearer",
    same(bearer, [
      "content-type: application/json",
      "authorization: Bearer tok",
      "anthropic-version: 2023-06-01",
    ]) && !bearer.some((h) => h.toLowerCase().startsWith("x-api-key:")),
  );
  const withExtra = headersForWire("anthropic-messages", "k1", {
    auth: "bearer",
    headers: ["user-agent: thinkingjs/1.0", "x-opencode-session: abc"],
  });
  check(
    "headers_extra_appended",
    withExtra.length === 5 &&
      withExtra[3] === "user-agent: thinkingjs/1.0" &&
      withExtra[4] === "x-opencode-session: abc",
  );
  const openaiDefault = ["content-type: application/json", "authorization: Bearer k2"];
  check("headers_openai_default_bytes", same(headersForWire("openai-completions", "k2"), openAIHeaders("k2")));
  check("headers_openai_default_exact", same(headersForWire("openai-completions", "k2"), openaiDefault));
  check(
    "headers_openai_extra_appended",
    same(headersForWire("openai-responses", "k2", { auth: "bearer", headers: ["x-a: 1"] }), [
      "content-type: application/json",
      "authorization: Bearer k2",
      "x-a: 1",
    ]),
  );
}

// ---- 2. router 新字段 normalize / mergeRoutes ----
{
  const route = normalizeRoute({
    model: "m",
    baseUrl: "http://x",
    wire: "anthropic-messages",
    auth: "bearer",
    credential: "opencode-go",
    sessionHeader: true,
    headers: ["user-agent: thinkingjs/1.0", 42, "", "x-a: b"],
    contextWindow: 200000,
  });
  check(
    "route_ext_fields_kept",
    route !== null &&
      route.auth === "bearer" &&
      route.credential === "opencode-go" &&
      route.sessionHeader === true &&
      same(route.headers, ["user-agent: thinkingjs/1.0", "x-a: b"]) &&
      route.contextWindow === 200000,
  );
  const bad = normalizeRoute({
    model: "m",
    auth: "cookie",
    credential: "",
    sessionHeader: "yes",
    headers: "x-a: b",
    contextWindow: -5,
  });
  check(
    "route_bad_ext_dropped",
    bad !== null &&
      bad.auth === undefined &&
      bad.credential === undefined &&
      bad.sessionHeader === undefined &&
      bad.headers === undefined &&
      bad.contextWindow === undefined,
  );
  const parsed = parseRoutes(
    JSON.stringify({
      "opencode-go/m": { model: "m", auth: "bearer", credential: "opencode-go", sessionHeader: true, headers: ["a: b"], contextWindow: 1000 },
    }),
  );
  check("parse_routes_ext_fields", parsed["opencode-go/m"]?.auth === "bearer" && parsed["opencode-go/m"]?.contextWindow === 1000);

  const r = new ProviderRouter({ routes: { old: { model: "old" } } });
  const merged = r.mergeRoutes({
    "opencode-go/m": { model: "m", auth: "bearer", credential: "opencode-go", sessionHeader: true, headers: ["a: b"], contextWindow: 200000 },
    old: { model: "old2", contextWindow: 128000 },
    __proto__: { model: "evil" },
  });
  check("merge_routes_count", merged === 2);
  const resolved = r.resolve("opencode-go/m");
  check(
    "merge_routes_fields",
    resolved.model === "m" &&
      resolved.auth === "bearer" &&
      resolved.credential === "opencode-go" &&
      resolved.sessionHeader === true &&
      same(resolved.headers, ["a: b"]) &&
      resolved.contextWindow === 200000,
  );
  check("merge_routes_overwrite", r.resolve("old").model === "old2" && r.resolve("old").contextWindow === 128000);
  resolved.headers.push("mutated: 1");
  check("resolve_headers_copy", same(r.resolve("opencode-go/m").headers, ["a: b"]));
}

// ---- 3. catalog：过滤 / 协议映射 / quirk / 免费 Zen ----
function fixtureModel(id, opts = {}) {
  const costPrice = opts.price !== undefined ? opts.price : 0.5;
  return {
    id,
    name: opts.name || id,
    type: opts.type || "chat",
    limit: { context: opts.context !== undefined ? opts.context : 128000, output: opts.output !== undefined ? opts.output : 8192 },
    cost: { text: { input: { price: costPrice }, output: { price: 1 }, cache: { read: { price: 0.1 } } } },
    capabilities: {
      tools: { supported: opts.tools !== false },
      reasoning: {
        supported: opts.reasoning === true,
        ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
      },
    },
    modalities: { input: opts.inputModalities || ["text"], output: opts.outputModalities || ["text"] },
    api: opts.api || {
      messages: { base_url: opts.baseUrl || "http://mock/go/anthropic/v1", sdk: "anthropic" },
    },
  };
}
const goModels = [
  fixtureModel("glm-5.2", { reasoning: true, baseUrl: "http://mock/go/anthropic/v1", effort: ["low", "high"] }),
  fixtureModel("qwen3.5-plus", {
    reasoning: true,
    api: { messages: { base_url: "http://mock/go/anthropic/v1" } },
  }),
  fixtureModel("qwen3.6-plus", {
    reasoning: true,
    api: {
      messages: { base_url: "http://mock/go/anthropic/v1" },
      "chat-completions": { base_url: "http://mock/go/openai/v1" },
    },
  }),
  fixtureModel("claude-sonnet-4-5", { context: 500000, inputModalities: ["text", "image"] }),
  fixtureModel("claude-opus-4.6", { context: 100000 }),
  fixtureModel("gpt-5.4", { context: 100000, output: 32000 }),
  fixtureModel("kimi-k2.6", { reasoning: true }),
  fixtureModel("deepseek-v4-flash", { reasoning: true }),
  fixtureModel("gpt-5.3-codex-spark"),
  fixtureModel("embed-model", { type: "embedding" }),
  fixtureModel("image-only", { outputModalities: ["image"] }),
  fixtureModel("embeddings-only", { api: { embeddings: { base_url: "http://mock/emb" } } }),
  fixtureModel("responses-only", { api: { responses: { base_url: "http://mock/go/openai/v1" } } }),
  fixtureModel("chat-only", { api: { "chat-completions": { base_url: "http://mock/go/openai/v1" } } }),
  fixtureModel("grok-build-0.1", { reasoning: true }),
];
const zenModels = [
  fixtureModel("grok-build-0.1", {
    reasoning: true,
    price: 0,
    baseUrl: "http://mock/zen/anthropic/v1",
  }),
  fixtureModel("claude-sonnet-4", { context: 300000, baseUrl: "http://mock/zen/anthropic/v1" }),
];
const built = buildCatalog({ go: goModels, zen: zenModels }, { go: true, zen: false });
const byKey = (key) => {
  const item = built.items.find((i) => i.provider + "/" + i.id === key);
  return { item, route: built.routes[key] };
};
{
  const glm = byKey("opencode-go/glm-5.2");
  check("catalog_glm_route", glm.route?.wire === "anthropic-messages" && glm.route.baseUrl === "http://mock/go/anthropic/v1");
  check(
    "catalog_glm_route_ext",
    glm.route?.auth === "bearer" &&
      glm.route?.credential === "opencode-go" &&
      glm.route?.sessionHeader === true &&
      same(glm.route?.headers, ["user-agent: thinkingjs/1.0"]) &&
      glm.route?.contextWindow === 128000,
  );
  check("catalog_glm_reasoning", glm.item?.reasoning === true && same(glm.item?.meta?.thinkingLevels, ["high", "max"]));
  check(
    "catalog_glm_haskey_go",
    glm.item?.hasKey === true &&
      glm.item?.provider === "opencode-go" &&
      glm.item?.providerName === "OpenCode Go",
  );

  const qwen = byKey("opencode-go/qwen3.5-plus");
  check(
    "catalog_qwen_protocol_rewrite",
    qwen.route?.wire === "openai-completions" && qwen.route?.baseUrl === "http://mock/go/openai/v1",
  );
  const qwen2 = byKey("opencode-go/qwen3.6-plus");
  check(
    "catalog_qwen_prefers_chat_base",
    qwen2.route?.wire === "openai-completions" && qwen2.route?.baseUrl === "http://mock/go/openai/v1",
  );

  check("catalog_claude_sonnet4_5_ctx", byKey("opencode-go/claude-sonnet-4-5").item?.contextWindow === 200000);
  check("catalog_claude_opus46_ctx", byKey("opencode-go/claude-opus-4.6").item?.contextWindow === 1000000);
  const gpt = byKey("opencode-go/gpt-5.4");
  check(
    "catalog_gpt54_quirk",
    gpt.item?.contextWindow === 272000 && gpt.item?.meta?.maxTokens === 128000 && gpt.route?.contextWindow === 272000,
  );

  const kimi = byKey("opencode-go/kimi-k2.6");
  check(
    "catalog_kimi_reasoning_suppressed",
    kimi.item?.reasoning === false &&
      kimi.item?.meta?.reasoningSupported === false &&
      kimi.item?.meta?.longCacheUnsupported === true &&
      same(kimi.item?.meta?.thinkingLevels, ["high", "max"]),
  );
  check("catalog_long_cache_mark", byKey("opencode-go/deepseek-v4-flash").item?.meta?.longCacheUnsupported === true);
  check("quirk_table_present", OPENCODE_MODEL_QUIRKS.longCacheUnsupported.includes("kimi-k2.5"));

  check("catalog_skip_spark", built.skipped.some((s) => s.id === "gpt-5.3-codex-spark" && s.reason === "excluded_model"));
  check("catalog_skip_type", built.skipped.some((s) => s.id === "embed-model" && s.reason.startsWith("type_not_chat")));
  check("catalog_skip_modality", built.skipped.some((s) => s.id === "image-only" && s.reason === "modalities_output_no_text"));
  check("catalog_input_passthrough", same(byKey("opencode-go/claude-sonnet-4-5").item?.input, ["text", "image"]));
  check("catalog_input_default", same(byKey("opencode-go/glm-5.2").item?.input, ["text"]));
  check("catalog_skip_protocol", built.skipped.some((s) => s.id === "embeddings-only" && s.reason === "unsupported_protocol"));
  check("catalog_responses_route", byKey("opencode-go/responses-only").route?.wire === "openai-responses");
  check("catalog_chat_route", byKey("opencode-go/chat-only").route?.wire === "openai-completions");

  // Zen free：无凭证可用 Bearer public；显式 credential 仍优先走 auth_store。
  const grok = byKey("opencode/grok-build-0.1");
  check(
    "catalog_zen_free_public",
    grok.item?.provider === "opencode" &&
      grok.item?.providerName === "OpenCode Zen" &&
      grok.item?.hasKey === false &&
      grok.item?.reasoning === false &&
      grok.item?.meta?.free === true &&
      grok.route?.apiKey === "public" &&
      grok.route?.credential === "opencode" &&
      grok.route?.auth === "bearer" &&
      grok.route?.sessionHeader === true,
  );
  check("catalog_zen_claude_ctx", byKey("opencode/claude-sonnet-4").item?.contextWindow === 200000);

  // 无密钥材料（目录构建从未接触 key；items JSON 里不含凭证字段）
  const itemsJson = JSON.stringify(built.items);
  check("catalog_no_secret_fields", !itemsJson.includes("apiKey") && !itemsJson.includes("access_token"));
}

// ---- 3b. 请求层 quirk（requestQuirksFor）：a 抑制 / b enable_thinking / c 档位裁剪 / d long→short ----
{
  // a) kimi-k2.6 / zen grok-build-0.1：不下发 thinking/reasoningEffort。
  const kimiGo = requestQuirksFor("opencode-go", "kimi-k2.6", { effort: "high" });
  const kimiZen = requestQuirksFor("opencode", "kimi-k2.6", { effort: "medium" });
  const grokZen = requestQuirksFor("opencode", "grok-build-0.1", { effort: "max" });
  check(
    "quirk_reasoning_suppressed",
    kimiGo.effort === undefined && kimiZen.effort === undefined && grokZen.effort === undefined &&
      kimiGo.enableThinking === false && kimiZen.enableThinking === false && grokZen.enableThinking === false,
  );
  // b) qwen3.5-plus / qwen3.6-plus（go）：effort 开启时顶层 enable_thinking。
  const qwen35 = requestQuirksFor("opencode-go", "qwen3.5-plus", { effort: "high" });
  const qwen36 = requestQuirksFor("opencode-go", "qwen3.6-plus", { effort: "low" });
  const qwenOff = requestQuirksFor("opencode-go", "qwen3.5-plus", { effort: "off" });
  check(
    "quirk_qwen_enable_thinking",
    qwen35.effort === "high" && qwen35.enableThinking === true &&
      qwen36.effort === "low" && qwen36.enableThinking === true &&
      qwenOff.effort === undefined && qwenOff.enableThinking === false,
  );
  check(
    "quirk_qwen_only_go",
    requestQuirksFor("opencode", "qwen3.5-plus", { effort: "high" }).enableThinking === false,
  );
  // c) glm-5.2（go）thinking 档位仅 high/max：低档向上取 high，off 仍 off，max 仍 max。
  const glmLow = requestQuirksFor("opencode-go", "glm-5.2", { effort: "low" });
  const glmMedium = requestQuirksFor("opencode-go", "glm-5.2", { effort: "medium" });
  const glmMinimal = requestQuirksFor("opencode-go", "glm-5.2", { effort: "minimal" });
  const glmOff = requestQuirksFor("opencode-go", "glm-5.2", { effort: "off" });
  const glmMax = requestQuirksFor("opencode-go", "glm-5.2", { effort: "max" });
  const glmHigh = requestQuirksFor("opencode-go", "glm-5.2", { effort: "high" });
  check(
    "quirk_thinking_levels_clip",
    glmLow.effort === "high" && glmMedium.effort === "high" && glmMinimal.effort === "high" &&
      glmOff.effort === undefined && glmMax.effort === "max" && glmHigh.effort === "high",
  );
  // d) longCacheUnsupported 清单模型：cacheRetention long → short（none 保持 none）。
  const longDeepseek = requestQuirksFor("opencode-go", "deepseek-v4-flash", { cacheRetention: "long" });
  const longKimi = requestQuirksFor("opencode-go", "kimi-k2.6", { cacheRetention: "long" });
  const longGlm = requestQuirksFor("opencode-go", "glm-5.2", { cacheRetention: "long" });
  const noneDeepseek = requestQuirksFor("opencode-go", "deepseek-v4-flash", { cacheRetention: "none" });
  check(
    "quirk_long_cache_to_short",
    longDeepseek.cacheRetention === "short" &&
      longKimi.cacheRetention === "short" &&
      longGlm.cacheRetention === "long" &&
      noneDeepseek.cacheRetention === "none",
  );
  // 非 OpenCode route 不受 quirk 影响（只归一 effort 有效性）。
  const plain = requestQuirksFor(undefined, "deepseek-v4-flash", { effort: "high", cacheRetention: "long" });
  check(
    "quirk_plain_route_untouched",
    plain.effort === "high" && plain.cacheRetention === "long" && plain.enableThinking === false,
  );
}

// ---- 3c. 部分失败目录合并：成功 flavor 用新结果，失败 flavor 保留旧 items/routes ----
{
  const freshGo = buildCatalog(
    {
      go: [fixtureModel("glm-5.2", { name: "GLM Fresh", reasoning: true, effort: ["low", "high"] })],
      zen: [],
    },
    { go: true, zen: true },
  );
  const merged = mergePartialCatalog(freshGo, built, { go: true, zen: false });
  check(
    "partial_merge_zen_preserved",
    merged.items.find((i) => i.provider === "opencode-go" && i.id === "glm-5.2")?.name === "GLM Fresh" &&
      merged.routes["opencode-go/glm-5.2"]?.baseUrl === "http://mock/go/anthropic/v1" &&
      merged.items.some((i) => i.provider === "opencode" && i.id === "grok-build-0.1") &&
      merged.routes["opencode/grok-build-0.1"]?.credential === "opencode" &&
      merged.routes["opencode/claude-sonnet-4"]?.contextWindow === 200000,
  );
  const freshZen = buildCatalog(
    {
      go: [],
      zen: [fixtureModel("grok-build-0.1", { name: "Grok Fresh", reasoning: true, price: 0 })],
    },
    { go: true, zen: true },
  );
  const mergedGo = mergePartialCatalog(freshZen, built, { go: false, zen: true });
  check(
    "partial_merge_go_preserved",
    mergedGo.routes["opencode-go/glm-5.2"]?.credential === "opencode-go" &&
      mergedGo.items.some((i) => i.provider === "opencode-go" && i.id === "glm-5.2") &&
      mergedGo.items.find((i) => i.provider === "opencode" && i.id === "grok-build-0.1")?.name === "Grok Fresh",
  );
}

// ---- 4. 目录缓存 round-trip / 损坏 / 版本 ----
{
  const dir = "/tmp/tjs-opencode-selftest-" + Date.now() + "-" + Math.floor(Math.random() * 1e6);
  mkdir(dir);
  globalThis.__config = {
    opencodeAuthStore: "opencode",
    opencodeModelsCachePath: dir + "/cache.json",
  };
  resetAuthStoreCache();
  check("cache_write_ok", writeCatalogCache(built, "2026-12-16T00:00:00.000Z") === true);
  const loaded = loadCatalogCache();
  check(
    "cache_roundtrip",
    loaded !== null &&
      loaded.version === 1 &&
      loaded.fetchedAt === "2026-12-16T00:00:00.000Z" &&
      loaded.items.length === built.items.length &&
      loaded.routes["opencode-go/glm-5.2"]?.auth === "bearer" &&
      loaded.routes["opencode-go/glm-5.2"]?.credential === "opencode-go" &&
      loaded.routes["opencode-go/glm-5.2"]?.sessionHeader === true &&
      same(loaded.routes["opencode-go/glm-5.2"]?.headers, ["user-agent: thinkingjs/1.0"]) &&
      loaded.routes["opencode-go/glm-5.2"]?.contextWindow === 128000 &&
      loaded.items.find((i) => i.provider === "opencode-go" && i.id === "glm-5.2")?.providerName === "OpenCode Go",
  );
  check(
    "cache_roundtrip_input",
    same(loaded?.items.find((i) => i.provider === "opencode-go" && i.id === "claude-sonnet-4-5")?.input, [
      "text",
      "image",
    ]),
  );
  check("cache_has_schema_keys", (() => {
    const raw = JSON.parse(read_file(catalogCachePath()));
    return raw.version === 1 && typeof raw.fetchedAt === "string" && Array.isArray(raw.items) && typeof raw.routes === "object";
  })());
  // 无密钥材料进缓存
  check("cache_no_secret", !read_file(catalogCachePath()).includes("acc-") && !read_file(catalogCachePath()).includes("refresh"));

  write_file(catalogCachePath(), "{broken json");
  check("cache_corrupt_null", loadCatalogCache() === null);
  write_file(catalogCachePath(), JSON.stringify({ version: 2, fetchedAt: "x", items: [], routes: {} }));
  check("cache_version_mismatch_null", loadCatalogCache() === null);
  write_file(catalogCachePath(), JSON.stringify({ version: 1, fetchedAt: "x", items: [], routes: { bad: { model: "" } } }));
  const badLoaded = loadCatalogCache();
  check("cache_bad_routes_skipped", badLoaded !== null && badLoaded.routes.bad === undefined);

  // ---- 5. auth_store：凭证库（GrantedStore）读写 + 摘要不泄密 ----
  // 行级存储：先写两行无关凭证（库内 key 形状 + metadata 未知字段）。
  writeStore("opencode", "other", JSON.stringify({ type: "key", key: "other-secret", metadata: { note: "keep" } }));
  writeStore("opencode", "fresh", JSON.stringify({ type: "key", key: "fresh-old" }));
  // 预置 opencode-go 行：methodID + metadata 未知字段（回写保留面）。
  writeStore(
    "opencode",
    "opencode-go",
    JSON.stringify({
      type: "oauth",
      methodID: "device",
      access: "seeded-access",
      refresh: "seeded-refresh",
      expires: 1,
      metadata: { keepMe: "yes" },
    }),
  );
  resetAuthStoreCache();
  const future = Date.now() + 3600_000;
  saveOAuthCredential("opencode-go", {
    access: "acc-secret-1",
    refresh: "ref-secret-1",
    expires: future,
    accountId: "u1",
    email: "user@example.com",
    orgId: "org-a",
    orgName: "Alpha",
    server: "http://console.mock",
  });
  const rowGo = JSON.parse(readStore("opencode", "opencode-go"));
  check(
    "auth_rmw_preserves_other_rows",
    JSON.parse(readStore("opencode", "other")).key === "other-secret" &&
      JSON.parse(readStore("opencode", "other")).metadata?.note === "keep" &&
      JSON.parse(readStore("opencode", "fresh")).key === "fresh-old",
  );
  check(
    "auth_rmw_preserves_method_and_metadata_extras",
    rowGo.methodID === "device" &&
      rowGo.metadata?.keepMe === "yes" &&
      rowGo.type === "oauth" &&
      rowGo.access === "acc-secret-1" &&
      rowGo.refresh === "ref-secret-1" &&
      rowGo.expires === future &&
      rowGo.metadata?.accountID === "u1" &&
      rowGo.metadata?.email === "user@example.com" &&
      rowGo.metadata?.orgID === "org-a" &&
      rowGo.metadata?.orgName === "Alpha" &&
      rowGo.metadata?.server === "http://console.mock",
  );
  check(
    "auth_entry_readback_internal_shape",
    readCredentialEntry("opencode-go")?.access === "acc-secret-1" &&
      readCredentialEntry("opencode-go")?.methodID === "device",
  );
  // 库内无法识别的形状 → 无凭证（不提供内部 type 摘要）。
  writeStore("opencode", "foreign", JSON.stringify({ type: "wellknown", marker: "x" }));
  check("auth_foreign_shape_not_credential", getCredential("foreign") === null && hasCredential("foreign") === false);
  check("auth_foreign_summary_unauthed", getAuthSummary("foreign").authed === false);
  check("auth_get_credential_oauth", getCredential("opencode-go") === "acc-secret-1");
  check("auth_has_credential", hasCredential("opencode-go") === true);
  check("auth_other_key_read", getCredential("other") === "other-secret");
  const summary1 = getAuthSummary("opencode-go");
  check(
    "auth_summary_oauth",
    summary1.authed === true && summary1.type === "oauth" && summary1.email === "user@example.com" && summary1.orgName === "Alpha",
  );
  const providers = listLoginProviders();
  check(
    "registry_login_providers",
    providers.length === 2 &&
      providers[0].id === "opencode-go" &&
      providers[0].label === "OpenCode Go" &&
      providers[0].authed === true &&
      providers[0].email === "user@example.com" &&
      providers[0].orgName === "Alpha" &&
      providers[1].id === "opencode" &&
      providers[1].label === "OpenCode Zen" &&
      providers[1].authed === false &&
      findLoginProvider("opencode-go")?.label === "OpenCode Go" &&
      findLoginProvider("opencode")?.label === "OpenCode Zen" &&
      findLoginProvider("nope") === null,
  );
  const noSecret =
    JSON.stringify(summary1) + JSON.stringify(providers) + JSON.stringify(listLoginProviders());
  check("auth_no_secret_in_summary", !noSecret.includes("acc-secret-1") && !noSecret.includes("ref-secret-1"));

  saveApiCredential("opencode", "zen-secret-key");
  const credStateZen = credentialStateFromAuth();
  check(
    "credential_state_uses_opencode_provider_for_zen",
    credStateZen.go === true && credStateZen.zen === true,
  );
  const providersAfterZen = listLoginProviders();
  check(
    "registry_zen_authed_after_api_key",
    providersAfterZen[1]?.id === "opencode" && providersAfterZen[1]?.authed === true,
  );
  const rowZen = JSON.parse(readStore("opencode", "opencode"));
  check("auth_zen_key_row", rowZen.type === "key" && rowZen.key === "zen-secret-key");
  check(
    "auth_update_api_preserves_go_row",
    JSON.parse(readStore("opencode", "opencode-go")).access === "acc-secret-1" &&
      JSON.parse(readStore("opencode", "other")).key === "other-secret",
  );

  // ensureFresh 无刷新路径：far-future oauth 直接返回 access；api 返回 key；缺失 null
  saveOAuthCredential("opencode-go", { access: "future-acc", refresh: "future-ref", expires: Date.now() + 3600_000 });
  // 重新写入 other / fresh 以验证后续 RMW
  updateCredential("other", { type: "api", key: "other-secret" });
  saveApiCredential("fresh", "fresh-key");
  resetAuthStoreCache();
  const freshFar = await ensureFresh("opencode-go");
  check("ensure_fresh_far_future", freshFar === "future-acc");
  const freshApi = await ensureFresh("fresh");
  check("ensure_fresh_api_key", freshApi === "fresh-key");
  check("ensure_fresh_missing", (await ensureFresh("missing")) === null);

  // 空 store 名 = 无凭证存储面（authContent 仍可生效）
  globalThis.__config.opencodeAuthStore = "";
  resetAuthStoreCache();
  check("auth_empty_store_null", getCredential("opencode-go") === null && (await ensureFresh("opencode-go")) === null);
  globalThis.__config.opencodeAuthStore = "opencode";
  globalThis.__config.opencodeModelsCachePath = dir + "/cache.json";
  resetAuthStoreCache();

  // ---- 6. route_auth：会话头稳定 / credential 解析 ----
  const spath = dir + "/sid.jsonl";
  const sid = opencodeSessionId(spath);
  check("session_id_sha256_derivation", sid === sha256(spath).slice(0, 32) && sid.length === 32);
  check("session_id_stable", opencodeSessionId(spath) === sid);
  const route = {
    model: "m",
    wire: "anthropic-messages",
    auth: "bearer",
    credential: "opencode-go",
    sessionHeader: true,
    headers: ["user-agent: thinkingjs/1.0"],
    contextWindow: 1000,
  };
  // 此时 auth_store 里 opencode-go 是 future-acc
  check("route_key_credential_resolved", resolveRouteApiKey(route, "cfg-key") === "future-acc");
  const noCredRoute = { model: "m", credential: "missing-provider", apiKey: "public" };
  check("route_key_credential_fallback_route_only", resolveRouteApiKey(noCredRoute, "cfg-key") === "public");
  const emptyCredRoute = { model: "m", credential: "missing-provider" };
  check("route_key_credential_no_cfg_leak", resolveRouteApiKey(emptyCredRoute, "cfg-key") === "");
  check("route_key_plain_route", resolveRouteApiKey({ model: "m", apiKey: "r-key" }, "cfg-key") === "r-key");
  check("route_key_plain_cfg_fallback", resolveRouteApiKey({ model: "m" }, "cfg-key") === "cfg-key");
  const opts = routeWireOptions(route, spath);
  check(
    "route_wire_options",
    opts.auth === "bearer" &&
      same(opts.headers, ["user-agent: thinkingjs/1.0", "x-opencode-session: " + sid]),
  );
  // 与 headersForWire 组合：Bearer 鉴权 + session 头 + UA
  const composed = headersForWire("anthropic-messages", resolveRouteApiKey(route, "cfg-key"), opts);
  check(
    "route_headers_composed",
    composed.some((h) => h === "authorization: Bearer future-acc") &&
      !composed.some((h) => h.startsWith("x-api-key:")) &&
      composed.includes("user-agent: thinkingjs/1.0") &&
      composed.includes("x-opencode-session: " + sid),
  );
  check("is_go_model_key", isGoModelKey("opencode-go/glm-5.2") && !isGoModelKey("opencode/grok-build-0.1") && !isGoModelKey("alpha/m"));

  // ---- 7. env 注入面：opencodeAuthContent 优先 > 凭证库 > opencodeApiKey 兜底 ----
  {
    globalThis.__config.opencodeAuthContent = JSON.stringify({
      "opencode-go": { type: "api", key: "content-go-key" },
      envonly: { type: "api", key: "content-env-key" },
    });
    globalThis.__config.opencodeApiKey = "";
    resetAuthStoreCache();
    check(
      "auth_content_overrides_store",
      getCredential("opencode-go") === "content-go-key" &&
        getCredential("opencode") === null &&
        getCredential("envonly") === "content-env-key",
    );
    // 只读视图写操作仍写库并更新内存镜像。
    saveApiCredential("opencode", "content-zen-key");
    check("auth_content_mirror_updated", getCredential("opencode") === "content-zen-key");
    check(
      "auth_content_write_persists_store",
      JSON.parse(readStore("opencode", "opencode")).key === "content-zen-key" &&
        JSON.parse(readStore("opencode", "opencode-go")).access === "future-acc",
    );
    // authContent 覆盖 + 库：content 优先于库条目。
    globalThis.__config.opencodeAuthContent = "";
    resetAuthStoreCache();
    check(
      "auth_entry_overrides_env_key",
      getCredential("opencode-go") === "future-acc" && getCredential("opencode") === "content-zen-key",
    );
    // store 名为空 + authContent：仅内存镜像可写可读。
    globalThis.__config.opencodeAuthStore = "";
    globalThis.__config.opencodeAuthContent = JSON.stringify({});
    resetAuthStoreCache();
    saveApiCredential("opencode", "mem-only-key");
    check("auth_content_memory_only_empty_store", getCredential("opencode") === "mem-only-key");

    // opencodeApiKey 兜底：无条目时对 opencode-go / opencode 生效；其它 provider 不生效。
    // （store 名指向未授予名 → 读失败按无条目处理，纯 env 兜底路径。）
    globalThis.__config.opencodeAuthContent = "";
    globalThis.__config.opencodeAuthStore = "ungranted";
    globalThis.__config.opencodeApiKey = "env-go-zen-key";
    resetAuthStoreCache();
    check(
      "auth_api_key_env_fallback_both",
      getCredential("opencode-go") === "env-go-zen-key" &&
        getCredential("opencode") === "env-go-zen-key" &&
        getAuthSummary("opencode-go").authed === true &&
        getAuthSummary("opencode").authed === true,
    );
    check(
      "auth_api_key_env_fallback_scope",
      getCredential("other") === null && getAuthSummary("other").authed === false,
    );
    const providersEnv = listLoginProviders();
    check(
      "auth_env_key_authed_registry",
      providersEnv.length === 2 && providersEnv.every((p) => p.authed === true),
    );
  }

  try {
    remove(dir);
  } catch {
    // 清理失败不影响断言结果
  }
}

const pass = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "opencode", ok: pass, checks, failures }));
if (!pass) throw new Error("opencode_selftest failed: " + JSON.stringify(failures));
exit(0);
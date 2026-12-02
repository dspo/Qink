// Provider 路由/降级纯函数自测（M15-c）：虚拟模型解析 / 降级顺序与边界 / 路由态
// 序列化与 restore / router-state custom entry 落盘 round-trip / 配置解析容错。
// 经 `harness run tests/router_selftest.js` 执行（ctest router）；
// 结果以 {"kind":"selftest","suite":"router",...} raw JSON 写 stdout。
import { exit, print } from "engine:runtime";
import { mkdir } from "engine:fs";
import * as session from "../business/session.js";
import {
  ProviderRouter,
  ROUTER_STATE_CUSTOM_TYPE,
  loadRouterState,
  parseFallbackModels,
  parseRoutes,
  saveRouterState,
} from "../business/router.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---- 1. 配置解析：routes JSON / fallback 列表（逗号或 JSON 数组） ----
{
  const routes = parseRoutes(
    JSON.stringify({
      fast: {
        model: "claude-haiku",
        baseUrl: "https://fast.example/v1",
        wire: "anthropic-messages",
        apiKey: "k1",
      },
      broken: { model: "" },
      noModel: { baseUrl: "https://x" },
      notObject: "claude-sonnet",
    }),
  );
  check("parse_routes_valid", routes.fast.model === "claude-haiku" &&
    routes.fast.baseUrl === "https://fast.example/v1" &&
    routes.fast.wire === "anthropic-messages" && routes.fast.apiKey === "k1");
  check("parse_routes_skips_invalid_entries",
    routes.broken === undefined && routes.noModel === undefined && routes.notObject === undefined);

  // 原型污染键跳过（JSON.parse 会产生自有 __proto__ 属性）
  const guarded = parseRoutes('{"__proto__":{"model":"evil"},"constructor":{"model":"evil"},"ok":{"model":"m"}}');
  check("parse_routes_guards_proto_keys", guarded.ok.model === "m" &&
    Object.keys(guarded).length === 1 && ({}).model === undefined);

  check("parse_routes_empty", same(parseRoutes(""), {}) && same(parseRoutes(undefined), {}));
  check("parse_routes_bad_json", same(parseRoutes("not json"), {}));
  check("parse_routes_non_object", same(parseRoutes("[1,2,3]"), {}));

  check("parse_fallbacks_comma", parseFallbackModels(" a, b ,, c,a ").join(",") === "a,b,c");
  check("parse_fallbacks_json_array", parseFallbackModels('["x","y",3,"","x"]').join(",") === "x,y");
  check("parse_fallbacks_empty", parseFallbackModels("").length === 0 &&
    parseFallbackModels(undefined).length === 0);
  check("parse_fallbacks_non_array_json_falls_back_to_comma",
    parseFallbackModels('{"a":1}').join(",") === '{"a":1}');
}

// ---- 2. resolve：虚拟名 → 物理 route；未命中 identity；返回副本 ----
const router = new ProviderRouter({
  routes: {
    fast: { model: "claude-haiku", baseUrl: "https://fast.example/v1", apiKey: "k1" },
    slow: { model: "claude-opus", wire: "anthropic-messages" },
  },
  fallbacks: ["fast", "slow", "fast"],
});
{
  const fast = router.resolve("fast");
  check("resolve_virtual_physical", fast.model === "claude-haiku" &&
    fast.baseUrl === "https://fast.example/v1" && fast.apiKey === "k1" && fast.wire === undefined);
  const identity = router.resolve("claude-sonnet");
  check("resolve_identity", same(identity, { model: "claude-sonnet" }));
  const copy = router.resolve("fast");
  copy.model = "mutated";
  check("resolve_returns_copy", router.resolve("fast").model === "claude-haiku");
  const sparse = new ProviderRouter({ routes: { bad: { baseUrl: "https://x" } } });
  check("constructor_skips_invalid_route", same(sparse.resolve("bad"), { model: "bad" }));
}

// ---- 3. nextFallback：顺序 / 跳过当前与已尝试 / 去重 / 耗尽 ----
{
  check("fallback_first", router.nextFallback("primary", []) === "fast");
  check("fallback_skip_current", router.nextFallback("fast", []) === "slow");
  check("fallback_skip_tried", router.nextFallback("primary", ["fast"]) === "slow");
  check("fallback_exhausted", router.nextFallback("slow", ["primary", "fast"]) === null);
  check("fallback_all_tried", router.nextFallback("slow", ["primary", "fast", "slow"]) === null);

  const chain = new ProviderRouter({ fallbacks: ["a", "b", "c"] });
  check("fallback_order_a", chain.nextFallback("p", []) === "a");
  check("fallback_order_b", chain.nextFallback("a", ["p"]) === "b");
  check("fallback_order_c", chain.nextFallback("b", ["p", "a"]) === "c");
  check("fallback_order_exhausted", chain.nextFallback("c", ["p", "a", "b"]) === null);

  const withCurrent = new ProviderRouter({ fallbacks: ["p", "a"] });
  check("fallback_current_in_chain_skipped", withCurrent.nextFallback("p", []) === "a");

  const empty = new ProviderRouter();
  check("fallback_none_configured", empty.nextFallback("m", []) === null);
}

// ---- 4. state / restore：序列化 round-trip、坏数据 fresh ----
{
  const stateful = new ProviderRouter({ fallbacks: ["a", "b"] });
  check("state_initial_fresh", same(stateful.state(), { model: null, tried: [] }));
  stateful.setActive("a");
  stateful.markTried("primary");
  stateful.markTried("primary"); // 去重
  stateful.markTried("a");
  const snapshot = stateful.state();
  check("state_shape", same(snapshot, { model: "a", tried: ["primary", "a"] }));

  const restored = new ProviderRouter({ fallbacks: ["a", "b"] });
  restored.restore(JSON.parse(JSON.stringify(snapshot)));
  check("restore_active", restored.activeModel === "a");
  check("restore_tried", restored.triedModels().join(",") === "primary,a");
  check("restore_state_roundtrip", same(restored.state(), snapshot));

  const fresh = new ProviderRouter();
  fresh.setActive("x");
  fresh.markTried("y");
  fresh.restore(null);
  check("restore_null_fresh", fresh.activeModel === null && fresh.triedModels().length === 0);
  fresh.setActive("x");
  fresh.restore({ model: 42 });
  check("restore_bad_model_fresh", fresh.activeModel === null && fresh.triedModels().length === 0);
  fresh.restore({ model: "z", tried: ["q", 3, "q", ""] });
  check("restore_tolerates_bad_tried", fresh.activeModel === "z" &&
    fresh.triedModels().join(",") === "q");
  fresh.resetTried();
  check("reset_tried_keeps_active", fresh.activeModel === "z" && fresh.triedModels().length === 0);
}

// ---- 5. router-state custom entry：save → load round-trip（latest wins / 坏数据隔离） ----
{
  const dir = "/tmp/tjs-router-selftest-" + Date.now() + "-" + session.genId();
  mkdir(dir);
  const sid = session.genId();
  const path = dir + "/" + sid + ".jsonl";
  session.createSession(path, sid, "/tmp/proj");

  check("load_missing_fresh", loadRouterState(path) === null);

  saveRouterState(path, { model: "fast", tried: ["primary"] });
  check("load_save_roundtrip",
    same(loadRouterState(path), { model: "fast", tried: ["primary"] }));
  check("custom_entry_latest_readable",
    session.latestCustomEntry(path, ROUTER_STATE_CUSTOM_TYPE)?.data.model === "fast");

  saveRouterState(path, { model: "slow", tried: ["primary", "fast"] });
  check("load_latest_wins", same(loadRouterState(path),
    { model: "slow", tried: ["primary", "fast"] }));

  // 无关 customType 不干扰；latest 才是当前态
  session.appendCustomEntry(path, { customType: "other", data: { model: "x" } });
  check("load_ignores_other_custom", loadRouterState(path).model === "slow");

  // 最新一条 router-state 坏数据 → fresh（不回退旧值，避免复活陈旧路由态）
  session.appendCustomEntry(path, { customType: ROUTER_STATE_CUSTOM_TYPE, data: { model: 42 } });
  check("load_invalid_latest_fresh", loadRouterState(path) === null);

  // 之后正常写入可恢复读路径
  saveRouterState(path, { model: "fast", tried: [] });
  check("load_recovers_after_invalid", same(loadRouterState(path), { model: "fast", tried: [] }));

  // 缺失文件 → fresh（不抛）
  check("load_missing_file_fresh", loadRouterState(dir + "/nope.jsonl") === null);
}

const ok = failures.length === 0;
print(
  JSON.stringify({
    kind: "selftest",
    suite: "router",
    ok,
    failures,
    ...checks,
  }),
);
exit(ok ? 0 : 1);

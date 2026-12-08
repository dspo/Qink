/**
 * picker 纯函数层的单测：徽标映射、条目构建、协议过滤、前缀过滤、排序、
 * 默认选中。TUI 壳（runPickerStep）不经这里——它需要真 TTY，列入手动验收。
 */

import { describe, expect, test } from "bun:test";
import type { LauncherModel, LauncherProvider } from "./source";
import {
  BADGE_MARKS,
  buildAgentItems,
  buildModelItems,
  buildProviderItems,
  credentialBadge,
  defaultPickerIndex,
  filterPickerItems,
  modelsForAgent,
  providersForAgent,
  sortProvidersForPicker,
  type PickerItem,
} from "./picker";

function provider(id: string, models: LauncherModel[], api?: string): LauncherProvider {
  return { id, ...(api !== undefined ? { api } : {}), models };
}

const anthropicModel: LauncherModel = { id: "claude-sonnet-4", api: "anthropic-messages" };
const responsesModel: LauncherModel = { id: "gpt-5-codex", api: "openai-responses" };
const completionsModel: LauncherModel = { id: "gpt-4o", api: "openai-completions" };
const googleModel: LauncherModel = { id: "gemini-pro", api: "google-generative-ai" };

// ── 徽标映射 ────────────────────────────────────────────────────────

describe("credentialBadge", () => {
  test("四态映射", () => {
    expect(credentialBadge({ kind: "api-key", key: "k", source: "auth-json" })).toBe("api-key");
    expect(credentialBadge({ kind: "oauth", access: "a", refresh: "r", expires: 1, status: "ready" })).toBe("ready");
    expect(credentialBadge({ kind: "oauth", access: "a", refresh: "r", expires: 1, status: "needs-refresh" })).toBe(
      "needs-refresh",
    );
    expect(credentialBadge({ kind: "not-logged-in" })).toBe("not-logged-in");
  });

  test("徽标符号齐全（目视验收参数）", () => {
    expect(BADGE_MARKS["api-key"]!.glyph).toBe("✓");
    expect(BADGE_MARKS.ready!.glyph).toBe("●");
    expect(BADGE_MARKS["needs-refresh"]!.glyph).toBe("↻");
    expect(BADGE_MARKS["not-logged-in"]!.glyph).toBe("○");
  });
});

// ── 条目构建 ────────────────────────────────────────────────────────

describe("buildProviderItems", () => {
  test("徽标进 label，not-logged-in 置灰不可选", () => {
    const providers = [
      provider("anthropic", [anthropicModel]),
      provider("unauth", [anthropicModel]),
    ];
    const items = buildProviderItems(providers, (p) =>
      p.id === "unauth" ? "not-logged-in" : "api-key",
    );
    expect(items).toHaveLength(2);
    expect(items[0]!.value).toBe("anthropic");
    expect(items[0]!.disabled).toBeUndefined();
    expect(items[0]!.label).toContain("✓");
    expect(items[1]!.disabled).toBe(true);
    expect(items[1]!.label).toContain("○");
    expect(items[1]!.label).toContain("未登录");
  });

  test("agent 条目三个值", () => {
    expect(buildAgentItems().map((item) => item.value)).toEqual(["claude", "codex", "copilot"]);
  });

  test("model 条目带 name 与 reasoning 描述", () => {
    const items = buildModelItems([
      { id: "m1", name: "Model One" },
      { id: "m2", reasoning: true },
    ]);
    expect(items[0]!.value).toBe("m1");
    expect(items[0]!.label).toContain("Model One");
    expect(items[1]!.description).toBe("reasoning");
  });
});

// ── 协议过滤 ────────────────────────────────────────────────────────

describe("providersForAgent / modelsForAgent", () => {
  const providers = [
    provider("anthropic", [anthropicModel]),
    provider("openai", [responsesModel, completionsModel]),
    provider("google", [googleModel]),
  ];

  test("claude 只留 anthropic-messages 的 provider/model", () => {
    expect(providersForAgent(providers, "claude").map((p) => p.id)).toEqual(["anthropic"]);
    expect(modelsForAgent(providers[0]!, "claude").map((m) => m.id)).toEqual(["claude-sonnet-4"]);
  });

  test("codex 吃 openai 系两种协议", () => {
    expect(providersForAgent(providers, "codex").map((p) => p.id)).toEqual(["openai"]);
    expect(modelsForAgent(providers[1]!, "codex").map((m) => m.id)).toEqual(["gpt-5-codex", "gpt-4o"]);
  });

  test("copilot 三协议通吃但不吃 google", () => {
    expect(providersForAgent(providers, "copilot").map((p) => p.id)).toEqual(["anthropic", "openai"]);
  });

  test("模型级 api 覆盖 provider 级", () => {
    const mixed = provider("mixed", [{ id: "a", api: "anthropic-messages" }, { id: "b" }], "openai-responses");
    expect(modelsForAgent(mixed, "claude").map((m) => m.id)).toEqual(["a"]);
  });
});

// ── 过滤 / 排序 / 默认 ──────────────────────────────────────────────

describe("filterPickerItems", () => {
  const items: PickerItem[] = [
    { value: "anthropic", label: "anthropic" },
    { value: "AnthropicX", label: "x" },
    { value: "openai", label: "openai" },
  ];

  test("value 的不区分大小写前缀匹配（与 SelectList.setFilter 同口径）", () => {
    expect(filterPickerItems(items, "ant").map((item) => item.value)).toEqual(["anthropic", "AnthropicX"]);
    expect(filterPickerItems(items, "ANTH").map((item) => item.value)).toEqual(["anthropic", "AnthropicX"]);
    expect(filterPickerItems(items, "")).toHaveLength(3);
    expect(filterPickerItems(items, "zanth")).toHaveLength(0);
  });
});

describe("sortProvidersForPicker", () => {
  test("可选在前（保持原序），置灰垫底", () => {
    const items: PickerItem[] = [
      { value: "a", label: "a", disabled: true },
      { value: "b", label: "b" },
      { value: "c", label: "c", disabled: true },
      { value: "d", label: "d" },
    ];
    expect(sortProvidersForPicker(items).map((item) => item.value)).toEqual(["b", "d", "a", "c"]);
  });
});

describe("defaultPickerIndex", () => {
  test("缺省值命中取之，否则 0", () => {
    const items: PickerItem[] = [{ value: "a", label: "a" }, { value: "b", label: "b" }];
    expect(defaultPickerIndex(items, "b")).toBe(1);
    expect(defaultPickerIndex(items, "zz")).toBe(0);
    expect(defaultPickerIndex(items)).toBe(0);
  });
});

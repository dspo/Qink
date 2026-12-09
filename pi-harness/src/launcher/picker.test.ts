/**
 * picker 纯函数层的单测：徽标映射、条目构建、协议过滤、前缀过滤、排序、
 * 默认选中。TUI 壳（openPickerSession）需要真 TTY，行为契约由
 * picker.smoke.test.ts（@steer/pty 驱动真终端的自动 smoke）覆盖——
 * th_20251209 那类「216 个单测全绿而 picker 永久卡死」的接线回归归它抓。
 */

import { describe, expect, test } from "bun:test";
import type { LauncherModel, LauncherProvider } from "./source";
import {
  BADGE_MARKS,
  breadcrumbFor,
  buildAgentItems,
  buildModelItemsForAgent,
  buildProviderItems,
  credentialBadge,
  defaultPickerIndex,
  filterKeyInput,
  filterPickerItems,
  modelsForAgent,
  PICKER_HINT,
  providersForAgent,
  renderBreadcrumb,
  snapToEnabled,
  sortProvidersForPicker,
  STEP_KEYS,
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

  test("agent 条目三个值；描述不带 wire api 噪音", () => {
    const items = buildAgentItems();
    expect(items.map((item) => item.value)).toEqual(["claude", "codex", "copilot"]);
    expect(items.map((item) => item.description)).toEqual(["Claude Code CLI", "Codex CLI", "GitHub Copilot CLI"]);
  });

  test("agent 视角条目：置灰垫底（与 provider 步同款），可注入项在前保持原序", () => {
    const provider: LauncherProvider = {
      id: "opencode-go",
      models: [
        { id: "beam-free", api: "openai-completions" }, // 对 claude 禁用
        { id: "claude-haiku-5-5", api: "anthropic-messages", name: "Claude Haiku 5.5" },
        { id: "gemini-4-argon", api: "google-generative-ai" }, // 禁用
        { id: "qwen4-max", api: "anthropic-messages", reasoning: true },
      ],
    };
    const items = buildModelItemsForAgent(provider, "claude");
    expect(items.map((item) => item.value)).toEqual(["claude-haiku-5-5", "qwen4-max", "beam-free", "gemini-4-argon"]);
    expect(items[0]!.label).toContain("Claude Haiku 5.5");
    expect(items[1]!.description).toBe("reasoning");
    expect(items[2]!.disabled).toBe(true);
    expect(items[3]!.disabled).toBe(true);
  });
});

// ── 模型条目（agent 视角：不匹配置灰禁用） ──────────────────────────

describe("buildModelItemsForAgent", () => {
  test("可注入条目正常渲染；协议不匹配的置灰禁用并标注实际 api", () => {
    const provider: LauncherProvider = {
      id: "opencode-go",
      models: [
        { id: "claude-haiku-5-5", api: "anthropic-messages", name: "Claude Haiku 5.5", reasoning: true },
        { id: "beam-free", api: "openai-completions" },
        { id: "gemini-4-argon", api: "google-generative-ai" },
        { id: "no-api" },
      ],
    };
    const items = buildModelItemsForAgent(provider, "claude");
    expect(items).toHaveLength(4);
    expect(items[0]!.disabled).toBeUndefined();
    expect(items[0]!.description).toBe("reasoning");
    expect(items[1]!.disabled).toBe(true);
    expect(items[1]!.description).toContain("openai-completions");
    expect(items[1]!.description).toContain("不可注入 claude");
    expect(items[2]!.disabled).toBe(true);
    expect(items[3]!.description).toContain("协议未声明");
  });

  test("copilot 通吃三协议（不含 google）；codex 只吃 openai 系", () => {
    const provider: LauncherProvider = {
      id: "p",
      models: [{ id: "a", api: "anthropic-messages" }, { id: "b", api: "openai-completions" }, { id: "g", api: "google-generative-ai" }],
    };
    expect(buildModelItemsForAgent(provider, "copilot").filter((item) => item.disabled === true)).toHaveLength(1); // google
    expect(buildModelItemsForAgent(provider, "codex").filter((item) => item.disabled === true)).toHaveLength(2); // anthropic + google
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

// ── 三级菜单面包屑 ──────────────────────────────────────────────────

describe("renderBreadcrumb / breadcrumbFor", () => {
  test("首步：当前步加粗，未到步置灰", () => {
    const line = renderBreadcrumb({ steps: STEP_KEYS, current: 0, values: [] });
    expect(line).toBe("\x1b[1mAgents\x1b[22m\x1b[2m › \x1b[22m\x1b[2mProviders\x1b[22m\x1b[2m › \x1b[22m\x1b[2mModels\x1b[22m");
  });

  test("中段：已完成段显示所选值（绿），当前步加粗，未到步置灰", () => {
    const line = renderBreadcrumb({ steps: STEP_KEYS, current: 1, values: ["claude"] });
    expect(line).toBe(
      "\x1b[32mclaude\x1b[39m\x1b[2m › \x1b[22m\x1b[1mProviders\x1b[22m\x1b[2m › \x1b[22m\x1b[2mModels\x1b[22m",
    );
  });

  test("values 缺位回退步名", () => {
    const line = renderBreadcrumb({ steps: STEP_KEYS, current: 2, values: [undefined, "bailian"] });
    expect(line).toContain("\x1b[32mAgents\x1b[39m");
    expect(line).toContain("\x1b[32mbailian\x1b[39m");
    expect(line).toContain("\x1b[1mModels\x1b[22m");
  });

  test("breadcrumbFor：已知步名给面包屑，未知步名回退 undefined", () => {
    expect(breadcrumbFor("Providers", ["claude"])).toContain("\x1b[32mclaude\x1b[39m");
    expect(breadcrumbFor("Providers", ["claude", "bailian"])).not.toContain("bailian"); // 只取 current 之前
    expect(breadcrumbFor("选择 provider")).toBeUndefined();
    expect(breadcrumbFor("Models")).toContain("\x1b[1mModels\x1b[22m");
  });

  test("步名单一事实源：Agents → Providers → Models；提示行含三键", () => {
    expect([...STEP_KEYS]).toEqual(["Agents", "Providers", "Models"]);
    expect(PICKER_HINT).toContain("Enter");
    expect(PICKER_HINT).toContain("Esc");
  });
});

// ── 导航吸附（th_VAGJQB） ───────────────────────────────────────────

describe("snapToEnabled", () => {
  const items: PickerItem[] = [
    { value: "a", label: "a" },
    { value: "d1", label: "d1", disabled: true },
    { value: "d2", label: "d2", disabled: true },
    { value: "b", label: "b" },
    { value: "d3", label: "d3", disabled: true },
  ];

  test("落在可选中项原位返回", () => {
    expect(snapToEnabled(items, "a", 1)).toBe(0);
    expect(snapToEnabled(items, "b", -1)).toBe(3);
  });

  test("落在置灰项沿行进方向找最近可选中（环绕）", () => {
    expect(snapToEnabled(items, "d1", 1)).toBe(3); // d1 向后 → b
    expect(snapToEnabled(items, "d3", 1)).toBe(0); // 尾部置灰向后环绕 → a
    expect(snapToEnabled(items, "d1", -1)).toBe(0); // d1 向前 → a
    expect(snapToEnabled(items, "d3", -1)).toBe(3); // d3 向前 → b
  });

  test("全禁用原位不动", () => {
    const all: PickerItem[] = [{ value: "x", label: "x", disabled: true }];
    expect(snapToEnabled(all, "x", 1)).toBe(0);
  });
});

// ── 输入过滤（pi /model 体验） ──────────────────────────────────────

describe("filterKeyInput", () => {
  test("可打印字符追加（含空格与中文）", () => {
    expect(filterKeyInput("", "k")).toEqual({ query: "k", handled: true });
    expect(filterKeyInput("k", "i")).toEqual({ query: "ki", handled: true });
    expect(filterKeyInput("ki", " ")).toEqual({ query: "ki ", handled: true });
    expect(filterKeyInput("", "模")).toEqual({ query: "模", handled: true });
  });

  test("Backspace 回删；空 query 时未处理（防 setFilter(\"\") 抹预选，th_ZYQEGP）", () => {
    expect(filterKeyInput("kim", "\x7f")).toEqual({ query: "ki", handled: true });
    expect(filterKeyInput("", "\x7f")).toEqual({ query: "", handled: false });
    expect(filterKeyInput("k", "\b")).toEqual({ query: "", handled: true });
  });

  test("modifyOtherKeys=2 形态可打印键（xterm，th_2BZG63）", () => {
    expect(filterKeyInput("", "\x1b[27;1;97~")).toEqual({ query: "a", handled: true });
    expect(filterKeyInput("", "\x1b[27;2;65~")).toEqual({ query: "A", handled: true });
    expect(filterKeyInput("ki", "\x1b[27;1;109~")).toEqual({ query: "kim", handled: true });
  });

  test("控制键与转义序列不处理（交给列表键位）", () => {
    expect(filterKeyInput("k", "\r")).toEqual({ query: "k", handled: false });
    expect(filterKeyInput("k", "\x1b")).toEqual({ query: "k", handled: false });
    expect(filterKeyInput("k", "\x1b[C")).toEqual({ query: "k", handled: false });
    expect(filterKeyInput("k", "\x1b[B")).toEqual({ query: "k", handled: false });
    expect(filterKeyInput("k", "\x1b[200~paste\x1b[201~")).toEqual({ query: "k", handled: false });
    // modifyOtherKeys 编码出的控制键也不进过滤词（Enter/Esc/Backspace）
    expect(filterKeyInput("k", "\x1b[27;1;13~")).toEqual({ query: "k", handled: false });
    expect(filterKeyInput("k", "\x1b[27;1;27~")).toEqual({ query: "k", handled: false });
    expect(filterKeyInput("k", "\x1b[27;1;127~")).toEqual({ query: "k", handled: false });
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

describe("defaultPickerIndex（高亮不变量，th_BGVGHH）", () => {
  test("缺省值命中且可选中取之，否则第一个可选中项", () => {
    const items: PickerItem[] = [{ value: "a", label: "a" }, { value: "b", label: "b" }];
    expect(defaultPickerIndex(items, "b")).toBe(1);
    expect(defaultPickerIndex(items, "zz")).toBe(0);
    expect(defaultPickerIndex(items)).toBe(0);
  });

  test("preferred 命中禁用项 / 无 preferred → 退到第一个可选中项", () => {
    const mixed: PickerItem[] = [
      { value: "disabled-a", label: "a", disabled: true },
      { value: "disabled-b", label: "b", disabled: true },
      { value: "ok", label: "ok" },
    ];
    expect(defaultPickerIndex(mixed)).toBe(2);
    expect(defaultPickerIndex(mixed, "disabled-a")).toBe(2);
    expect(defaultPickerIndex(mixed, "ok")).toBe(2);
  });

  test("全禁用才落 0（死键诚实态）", () => {
    const allDisabled: PickerItem[] = [
      { value: "a", label: "a", disabled: true },
      { value: "b", label: "b", disabled: true },
    ];
    expect(defaultPickerIndex(allDisabled)).toBe(0);
  });

  test("过滤后首行是禁用项 → 重建列表时高亮落到第一个可选中（filter×index 组合）", () => {
    const stepItems: PickerItem[] = [
      { value: "claude-haiku-5-5", label: "claude-haiku-5-5" },
      { value: "beam-free", label: "beam-free" },
      { value: "kimi-k3", label: "kimi-k3" },
    ];
    // opencode-go × codex 现场：过滤 "kimi" 只剩禁用项前缀命中 → 全禁用退 0；
    // 过滤 "beam" 命中可注入项 → 高亮落在它上面。
    const filtered = filterPickerItems(stepItems, "beam");
    expect(defaultPickerIndex(filtered, "claude-haiku-5-5")).toBe(0);
    const disabledOnly = filterPickerItems(
      [
        { value: "claude-haiku-5-5", label: "x" },
        { value: "kimi-k3", label: "y", disabled: true },
      ],
      "kimi",
    );
    expect(disabledOnly.map((item) => item.value)).toEqual(["kimi-k3"]);
    expect(defaultPickerIndex(disabledOnly, "claude-haiku-5-5")).toBe(0);
  });
});

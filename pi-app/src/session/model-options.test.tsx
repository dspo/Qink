/**
 * 模型选择浮层的条目形状（model-options）：composer 页脚的模型菜单、委派面板的
 * 模型菜单、装载块子代理配置的模型列表共用同一份——provider 显示名 + id 的组头、
 * 模型名 +「id · 上下文」次行、搜索串收 provider 与模型的各类名字；条目的 testID、
 * 选中判据、选中动作由调用方给。触发钮文案与 composer 页脚同一个写法。目录经
 * 假桥的 `_zu/providers/list` + `get_available_models` 落 store。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup } from "@testing-library/react";
import { FakeSessionBridge } from "@/bridge/fake";
import { firstModelValue, modelMenuLabel, modelPickerGroups } from "./model-options";
import { bindBridge, loadSessionModels, resetStore } from "@/store/sessions";

const SESSION = "test-session";

async function tick(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

/** 绑定 + 快照 + 模型目录（两个 provider：anthropic 带显示名，acme 带显示名） */
async function mountCatalog(): Promise<void> {
  const bridge = new FakeSessionBridge(SESSION, "/tmp");
  bindBridge(bridge);
  respond(bridge, "get_state", {
    model: undefined,
    thinkingLevel: undefined,
    isStreaming: false,
    isCompacting: false,
    steeringMode: "all",
    followUpMode: "all",
    sessionId: SESSION,
    autoCompactionEnabled: true,
    messageCount: 0,
    pendingMessageCount: 0,
  });
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  await act(async () => {
    void loadSessionModels(SESSION);
    await tick();
    respond(bridge, "_zu/providers/list", { providers: [{ id: "anthropic", name: "Anthropic" }, { id: "acme", name: "Acme" }] });
    respond(bridge, "get_available_models", {
      models: [
        { id: "claude-x", name: "Claude X", api: "anthropic-messages", provider: "anthropic", baseUrl: "", input: ["text"], cost: {}, contextWindow: 200000, maxTokens: 8192 },
        { id: "mini", name: "Mini", api: "openai-completions", provider: "acme", baseUrl: "", input: ["text"], cost: {}, contextWindow: 128000, maxTokens: 4096 },
      ],
    });
    await tick();
  });
}

beforeEach(() => {
  resetStore();
});

afterEach(() => {
  cleanup();
  resetStore();
});

describe("模型选择浮层的条目形状（model-options）", () => {
  test("modelPickerGroups：按目录次序分组，组头带显示名 + id 与调用方给的 testID，条目带次行、搜索串、勾与动作", async () => {
    await mountCatalog();
    const chosen: string[] = [];
    const groups = modelPickerGroups(SESSION, {
      itemTestID: (model) => `menu-${model.provider}-${model.id}`,
      providerTestID: (providerId) => `heading-${providerId}`,
      checked: (value) => value === "anthropic/claude-x",
      onSelect: (value) => chosen.push(value),
    });
    expect(groups.map((group) => group.key)).toEqual(["anthropic", "acme"]);
    // 组头是 ProviderHeading：显示名、id、调用方给的 testID
    expect((groups[0]!.heading as { props: Record<string, unknown> }).props).toMatchObject({
      name: "Anthropic",
      providerId: "anthropic",
      "data-testid": "heading-anthropic",
    });
    expect(groups[0]!.items).toEqual([
      {
        value: "anthropic/claude-x",
        label: "Claude X",
        detail: "claude-x · 200k",
        searchValue: "Anthropic anthropic Claude X claude-x",
        testID: "menu-anthropic-claude-x",
        checked: true,
        onSelect: expect.any(Function),
      },
    ]);
    expect(groups[1]!.items[0]).toMatchObject({ value: "acme/mini", label: "Mini", detail: "mini · 128k", testID: "menu-acme-mini", checked: false });
    // 选中动作收全名
    groups[1]!.items[0]!.onSelect("acme/mini");
    expect(chosen).toEqual(["acme/mini"]);
    // 没给 providerTestID 就没有组头 testID
    expect((modelPickerGroups(SESSION, { itemTestID: () => "x", checked: () => false, onSelect: () => {} })[0]!.heading as { props: Record<string, unknown> }).props["data-testid"]).toBeUndefined();
  });

  test("modelMenuLabel：目录里有就是「provider 显示名 · 模型 id」，没有（目录未到）原样；firstModelValue 取目录第一项", async () => {
    expect(modelMenuLabel(SESSION, "anthropic/claude-x")).toBe("anthropic/claude-x");
    expect(firstModelValue(SESSION)).toBe("");
    await mountCatalog();
    expect(modelMenuLabel(SESSION, "anthropic/claude-x")).toBe("Anthropic · claude-x");
    expect(modelMenuLabel(SESSION, "acme/mini")).toBe("Acme · mini");
    expect(modelMenuLabel(SESSION, "nope/unknown")).toBe("nope/unknown");
    expect(modelMenuLabel(SESSION, "default")).toBe("default");
    expect(firstModelValue(SESSION)).toBe("anthropic/claude-x");
  });
});

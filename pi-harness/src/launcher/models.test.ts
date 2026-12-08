/**
 * `zu models` 的单测：--agent/--json 解析、协议过滤后的清单与徽标、--json
 * 帧与人话行。凭据经 deps 注入，不建真实 auth.json；临时 agent 目录只放
 * models.json。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildModelRows, formatModelRow, parseModelsArgv, runModels, type ModelRow } from "./models";
import type { CredentialBadge } from "./picker";
import type { LauncherConfig, LauncherProvider } from "./source";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempAgentDir(models?: object): string {
  const dir = mkdtempSync(join(tmpdir(), "zu-models-"));
  roots.push(dir);
  if (models !== undefined) writeFileSync(join(dir, "models.json"), JSON.stringify(models));
  return dir;
}

function provider(id: string, models: LauncherProvider["models"], api = "anthropic-messages"): LauncherProvider {
  return { id, api, models };
}

function config(providers: LauncherProvider[]): LauncherConfig {
  return { agentDir: "/tmp/models-test-agent-dir", providers, settings: {}, issues: [] };
}

// ── parseModelsArgv ─────────────────────────────────────────────────

describe("parseModelsArgv", () => {
  test("--agent 与 --json", () => {
    expect(parseModelsArgv(["--agent", "claude", "--json"])).toEqual({ agent: "claude", json: true });
    expect(parseModelsArgv(["-a", "codex"])).toEqual({ agent: "codex", json: false });
    expect(parseModelsArgv(["--agent=copilot"])).toEqual({ agent: "copilot", json: false });
    expect(parseModelsArgv([])).toEqual({ agent: undefined, json: false });
  });

  test("非法 agent / 缺值 / 未知旗标 → usage 文案（exit 2 用）", () => {
    expect(parseModelsArgv(["--agent", "cursor"])).toEqual({
      error: "未知 agent「cursor」；合法值：claude, codex, copilot",
    });
    expect(parseModelsArgv(["--agent"])).toEqual({ error: "option --agent needs a value" });
    expect(parseModelsArgv(["--wat"])).toEqual({ error: "unknown option: --wat" });
  });
});

// ── buildModelRows（纯层） ──────────────────────────────────────────

describe("buildModelRows", () => {
  const cfg = config([
    provider("anthropic", [{ id: "sonnet" }, { id: "opus" }]),
    provider("openai", [{ id: "gpt-5", api: "openai-responses" }], "openai-responses"),
    provider("empty", []),
  ]);

  test("无 agent：全量 provider×model，api 生效值随行", () => {
    const rows = buildModelRows(cfg, () => "api-key");
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => `${row.provider}/${row.model}`)).toEqual([
      "anthropic/sonnet",
      "anthropic/opus",
      "openai/gpt-5",
    ]);
    expect(rows[0]!.api).toBe("anthropic-messages");
    expect(rows[2]!.api).toBe("openai-responses");
  });

  test("--agent 过滤：claude 只剩 anthropic-messages 的行", () => {
    const rows = buildModelRows(cfg, () => "ready", "claude");
    expect(rows.map((row) => `${row.provider}/${row.model}`)).toEqual(["anthropic/sonnet", "anthropic/opus"]);
    expect(rows.every((row) => row.badge === "ready")).toBe(true);
  });

  test("codex 只剩 openai 系", () => {
    expect(buildModelRows(cfg, () => "api-key", "codex").map((row) => `${row.provider}/${row.model}`)).toEqual([
      "openai/gpt-5",
    ]);
  });

  test("徽标按 provider 逐个解析", () => {
    const badges: Record<string, CredentialBadge> = { anthropic: "not-logged-in", openai: "needs-refresh" };
    const rows = buildModelRows(cfg, (p) => badges[p.id]!);
    expect(rows.find((row) => row.provider === "anthropic")!.badge).toBe("not-logged-in");
    expect(rows.find((row) => row.provider === "openai")!.badge).toBe("needs-refresh");
  });
});

// ── formatModelRow ──────────────────────────────────────────────────

describe("formatModelRow", () => {
  test("provider/model + api + 徽标符号", () => {
    const row: ModelRow = { provider: "anthropic", model: "sonnet", api: "anthropic-messages", badge: "api-key" };
    const line = formatModelRow(row);
    expect(line).toContain("anthropic/sonnet");
    expect(line).toContain("(anthropic-messages)");
    expect(line).toContain("✓");
    const noApi = formatModelRow({ provider: "a", model: "b", badge: "not-logged-in" });
    expect(noApi).not.toContain("(");
    expect(noApi).toContain("○");
  });
});

// ── runModels（薄层编排） ───────────────────────────────────────────

describe("runModels", () => {
  test("--json 一行一帧（临时 agent 目录 + 注入徽标）", async () => {
    const agentDir = tempAgentDir({
      providers: { anthropic: { api: "anthropic-messages", models: [{ id: "sonnet" }, { id: "haiku" }] } },
    });
    const out: string[] = [];
    const code = await runModels(["--json", "--agent", "claude"], {
      agentDir,
      credentialOf: () => "ready",
      out: (line) => out.push(line),
    });
    expect(code).toBe(0);
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0]!)).toMatchObject({
      type: "model",
      provider: "anthropic",
      model: "sonnet",
      badge: "ready",
      api: "anthropic-messages",
    });
    expect(JSON.parse(out[1]!)).toMatchObject({ model: "haiku" });
  });

  test("人话行 + 徽标；空清单给提示", async () => {
    const out: string[] = [];
    const code = await runModels([], {
      agentDir: tempAgentDir({ providers: { anthropic: { models: [{ id: "sonnet" }] } } }),
      credentialOf: () => "not-logged-in",
      out: (line) => out.push(line),
    });
    expect(code).toBe(0);
    expect(out[0]).toContain("anthropic/sonnet");
    expect(out[0]).toContain("○");

    const empty: string[] = [];
    const emptyCode = await runModels([], {
      agentDir: tempAgentDir(),
      out: (line) => empty.push(line),
    });
    expect(emptyCode).toBe(0);
    expect(empty[0]).toContain("没有可注入的 provider×model");
  });

  test("用法错误 → exit 2 结构化错误行", async () => {
    const err: string[] = [];
    const code = await runModels(["--agent", "cursor"], { agentDir: tempAgentDir(), err: (line) => err.push(line) });
    expect(code).toBe(2);
    expect(JSON.parse(err[0]!)).toMatchObject({ type: "error", code: "usage" });
  });

  test("生产凭据路径：没建 auth.json 的 provider 呈现未登录徽标", async () => {
    const out: string[] = [];
    const code = await runModels([], {
      agentDir: tempAgentDir({ providers: { anthropic: { models: [{ id: "sonnet" }] } } }),
      out: (line) => out.push(line),
    });
    expect(code).toBe(0);
    expect(out[0]).toContain("○");
  });
});

/**
 * slashCandidates 的模糊匹配与评分单测：子序列命中、连续/词首/前缀加分、
 * 本地加权、排序稳定（同分本地在前）、去重、空 term 全量（本地在前）。
 * slashFuzzyScore 是纯函数直测；带广告命令的排序走 store（假桥给一份
 * get_commands）。runSlash 的动作路径由 composer.test 覆盖。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeSessionBridge } from "../bridge/fake";
import { bindBridge, resetStore, viewFor } from "../store/sessions";
import { slashCandidates, slashFuzzyScore } from "./slash";

const SESSION = "slash-test-session";

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const STATE_DATA = {
  model: {
    id: "claude-x",
    name: "Claude X",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://example.invalid",
    input: ["text"],
    cost: {},
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: true,
  },
  thinkingLevel: "medium",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "all",
  followUpMode: "all",
  sessionId: SESSION,
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

beforeEach(() => resetStore());
afterEach(() => resetStore());

describe("slashFuzzyScore", () => {
  test("子序列不命中即 null；空 term 记 0", () => {
    expect(slashFuzzyScore("model", "zz")).toBeNull();
    expect(slashFuzzyScore("model", "om")).toBeNull(); // 顺序反了不算
    expect(slashFuzzyScore("model", "")).toBe(0);
  });

  test("连续命中比散命中分高；词首（含 -_ 分隔后）加分；整串前缀再加分", () => {
    const spread = slashFuzzyScore("rename", "em")!; // e@1、m@4：散命中，起点都不是词首
    const together = slashFuzzyScore("rename", "na")!; // n@2、a@3：连续
    expect(together).toBeGreaterThan(spread);
    const wordStart = slashFuzzyScore("get-model", "m")!; // 词首（- 分隔后）
    const mid = slashFuzzyScore("sum", "m")!; // 词中
    expect(wordStart).toBeGreaterThan(mid);
    const prefix = slashFuzzyScore("model", "mo")!;
    const subsequence = slashFuzzyScore("model", "ml")!;
    expect(prefix).toBeGreaterThan(subsequence);
  });

  test("大小写不敏感（调用方折小写；函数本身对大小写敏感的输入按原样比）", () => {
    expect(slashFuzzyScore("model", "MO".toLowerCase())).not.toBeNull();
    expect(slashFuzzyScore("MODEL".toLowerCase(), "mo")).not.toBeNull();
  });
});

describe("slashCandidates 模糊匹配", () => {
  test("空 term 返回全部，本地命令在前", () => {
    const all = slashCandidates("/");
    expect(all.map((command) => command.name)).toEqual(["model", "thinking", "compact", "quit", "rename"]);
    expect(all.every((command) => command.kind === "local")).toBe(true);
    // 无前导斜杠同款（slashDraft 只保证以 / 开头才出候选，这里测函数本身）
    expect(slashCandidates("").map((command) => command.name)).toEqual(all.map((command) => command.name));
  });

  test("前缀命中排最前：/mo → model；不命中的命令不出", () => {
    const names = slashCandidates("/mo").map((command) => command.name);
    expect(names).toContain("model");
    expect(names).not.toContain("quit");
    expect(names[0]).toBe("model");
  });

  test("子序列命中（非前缀）也出：/ct → compact", () => {
    const names = slashCandidates("/ct").map((command) => command.name);
    expect(names).toContain("compact");
  });

  test("大小写不敏感：/QU → quit", () => {
    expect(slashCandidates("/QU").map((command) => command.name)).toContain("quit");
  });

  test("按名字去重（广告命令与本地重名时只留本地）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    respond(bridge, "get_commands", {
      commands: [
        { name: "repeat", description: "广告命令" },
        { name: "repeat", description: "重复的广告命令" },
        { name: "model", description: "与本地重名的广告命令" },
      ],
    });
    await tick();
    expect(viewFor(SESSION)!.commands.length).toBe(3);
    const all = slashCandidates("/", SESSION);
    const names = all.map((command) => command.name);
    // 本地 model 赢（先到先得），repeat 只留第一份
    expect(names.filter((name) => name === "model")).toHaveLength(1);
    expect(all.find((command) => command.name === "model")!.kind).toBe("local");
    expect(names.filter((name) => name === "repeat")).toHaveLength(1);
  });

  test("广告命令参与同一评分；本地加权压近因（同分本地在前）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    // repeat-thing 与本地 rename 同吃「re」前缀：本地加权后 rename 先出
    respond(bridge, "get_commands", {
      commands: [{ name: "repeat-thing", description: "广告" }],
    });
    await tick();
    const names = slashCandidates("/re", SESSION).map((command) => command.name);
    expect(names[0]).toBe("rename");
    expect(names).toContain("repeat-thing");
  });
});

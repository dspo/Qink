/**
 * 会话 store 的单测：经假桥走完整链路——快照加载与当前分支、
 * 挂起界面请求的应答、三个失败信号、未知的行不报错。
 */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { AskResponse, SubagentRun, TodoFile } from "@steer/pi-contracts";
import { FakeSessionBridge } from "../bridge/fake";
import {
  answerAsk,
  answerSelect,
  bindBridge,
  bootFacts,
  bootPhases,
  boundId,
  dark,
  chooseSessionModel,
  clearStaging,
  compactSession,
  contextCompositionFor,
  customEntries,
  extensionEvents,
  fastTrackFirst,
  interruptMessage,
  loadSessionModels,
  abortInFlight,
  abortSubagentRun,
  dispatchSubagentRun,
  subagentsFor,
  subagentStagingRuns,
  subagentAbortPending,
  pendingUi,
  pendingAnswerCount,
  providerNameOf,
  queueMessage,
  removeEntry,
  planCurrentItem,
  planErrorOf,
  planFor,
  planGroupStatus,
  renameSession,
  resetStore,
  retrySession,
  send,
  sendEntryNow,
  sessionContextComposition,
  sessionModels,
  sessionReadOnly,
  setContextCompositionOpen,
  setThinkingLevel,
  stagingFor,
  steerMessage,
  stop,
  takeEntryForEdit,
  toggleEntrySteer,
  unbind,
  usageFor,
  viewFor,
  views,
  writeTodo,
  type SessionView,
} from "./sessions";
import { deliveredSubagentRuns, transcriptRows, type ModelChangeEntry } from "./transcript";
import { composerFor, setOpenSection } from "./composer";
import { askJumpSeq } from "./ask-drafts";
import { appendSelectionComment, selectionCommentsFor, type SelectionCommentItem } from "./selection-comments";

const SESSION = "11111111-2222-3333-4444-555555555555";

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** fake timers 下把 Promise 链冲到落定（微任务不经过定时器） */
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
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
  sessionFile: "/home/x/.pi/sessions/abc.jsonl",
  sessionId: SESSION,
  sessionName: "测试会话",
  autoCompactionEnabled: true,
  messageCount: 2,
  pendingMessageCount: 1,
};

const USAGE = {
  input: 90000,
  output: 10000,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 100000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

let entrySeq = 0;
// 消息 timestamp（毫秒）是实时行与快照行对齐的身份钥匙：每条消息给唯一值
//（模拟 Pi 的 Date.now()），事件夹具直接复用 entry.message 保证一致。
let messageTs = 1764200000000;
function messageEntry(
  role: string,
  content: unknown,
  parentId: string | null,
  messageOverrides: Record<string, unknown> = {},
): { id: string; message: { role: string; timestamp: number } & Record<string, unknown> } {
  entrySeq += 1;
  messageTs += 1000;
  const message: Record<string, unknown> =
    role === "assistant"
      ? { role, content, provider: "anthropic", model: "claude-x", usage: USAGE, stopReason: "stop", timestamp: messageTs, ...messageOverrides }
      : role === "toolResult"
        ? { role, toolCallId: "toolu_1", toolName: "read", content, isError: false, timestamp: messageTs, ...messageOverrides }
        : { role, content, timestamp: messageTs, ...messageOverrides };
  return {
    type: "message",
    id: `entry_${entrySeq}`,
    parentId,
    timestamp: "2026-11-27T00:00:00.000Z",
    message,
  } as unknown as { id: string; message: { role: string; timestamp: number } & Record<string, unknown> };
}

/** 回注一条成功应答给 bridge 上最早发出的指定命令 */
function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

async function loadSnapshot(bridge: FakeSessionBridge, entries: Array<Record<string, unknown>>, leafId: string | null): Promise<void> {
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries, leafId });
  await tick();
}

beforeEach(() => {
  resetStore();
});

async function boundView(): Promise<SessionView> {
  const bridge = new FakeSessionBridge(SESSION);
  bindBridge(bridge);
  return (await tick(), viewFor(SESSION)!);
}

describe("快照加载与当前分支", () => {
  test("get_state 与 get_entries 的快照折进视图，分支路径成行", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    // 启动顺序：模型目录排最前（应答按序回来，目录先于 loaded 翻转落进
    // store，composer 挂载时已在，首点 picker 零等待），provider 的显示名紧随
    // 目录（同样先于快照落定），快照两连发跟后
    expect(bridge.sent.map((line) => JSON.parse(line).type)).toEqual([
      "get_available_models",
      "_zu/providers/list",
      "get_state",
      "get_entries",
    ]);
    const root = messageEntry("user", "问题", null);
    const reply = messageEntry("assistant", [{ type: "text", text: "答复" }], root.id);
    await loadSnapshot(bridge, [root, reply], reply.id);

    const view = viewFor(SESSION)!;
    expect(view.loaded).toBe(true);
    expect(view.loading).toBe(false);
    expect(view.sessionState).toBe("ready");
    expect(view.name).toBe("测试会话");
    expect(view.path).toBe(STATE_DATA.sessionFile);
    expect(view.model?.provider).toBe("anthropic");
    expect(view.thinkingLevel).toBe("medium");
    expect(view.queued).toBe(1);
    // 会话名经桥上报（页签句柄链的页面端）
    expect(bridge.titles).toContain("测试会话");
    const rows = transcriptRows(view.transcript);
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant"]);
    expect((rows[0] as { kind: string; text: string }).text).toBe("问题");
  });

  test("换模型后重取条目快照：转录落出模型切换分隔行；这次重取不剪批注（issues-1209 #3）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const root = messageEntry("user", "问题", null);
    const reply = messageEntry("assistant", [{ type: "text", text: "答复" }], root.id);
    await loadSnapshot(bridge, [root, reply], reply.id);
    // 批注锚在一条快照里还没有的实时行上（流式定稿行）：换模型的重取不删行，
    // 不能把它当失锚剪掉——剪除只属于 rewind/retry/分支切换
    appendSelectionComment(SESSION, { messageId: "assistant:live-only", text: "在途行上的批注" });
    expect(transcriptRows(viewFor(SESSION)!.transcript).map((row) => row.kind)).toEqual(["user", "assistant"]);

    // 后端在 set_model 里落了 model_change 条目；线上没有切换事件，靠重取快照拿到
    const change = {
      type: "model_change",
      id: "entry_mc",
      parentId: reply.id,
      timestamp: new Date(messageTs + 500).toISOString(),
      provider: "anthropic",
      modelId: "claude-y",
    };
    const choosing = chooseSessionModel(SESSION, "anthropic", "claude-y");
    respond(bridge, "set_model", { ...STATE_DATA.model, id: "claude-y" });
    expect(await choosing).toBe(true);
    // 切换成功即发出一次 get_entries（启动快照那回之外的第二回）
    expect(bridge.sent.filter((line) => JSON.parse(line).type === "get_entries")).toHaveLength(2);
    respond(bridge, "get_entries", { entries: [root, reply, change], leafId: change.id });
    await tick();
    const rows = transcriptRows(viewFor(SESSION)!.transcript);
    // 新模型还没回复：分隔行排在转录末尾
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant", "model"]);
    expect((rows[2] as ModelChangeEntry).modelId).toBe("claude-y");
    expect(selectionCommentsFor(SESSION).map((entry) => entry.text)).toEqual(["在途行上的批注"]);
  });

  test("分支岔路时只渲染根到 leafId 的路径", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const root = messageEntry("user", "第一条", null);
    const main = messageEntry("assistant", [{ type: "text", text: "主干" }], root.id);
    const fork = messageEntry("user", "岔路", root.id);
    await loadSnapshot(bridge, [root, main, fork], fork.id);
    const rows = transcriptRows(viewFor(SESSION)!?.transcript ?? undefined);
    expect(rows.map((row) => (row as { text?: string }).text)).toEqual(["第一条", "岔路"]);
  });

  test("快照失败把错误放上视图", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const stateCommand = JSON.parse(bridge.sent.find((line) => JSON.parse(line).type === "get_state")!);
    bridge.pushLine(JSON.stringify({ id: stateCommand.id, type: "response", command: "get_state", success: false, error: "会话未打开" }));
    // get_entries 正常返回：快照要等两份应答都落定才下结论
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const view = viewFor(SESSION)!;
    expect(view.loaded).toBe(false);
    expect(view.error).toBe("会话未打开");
  });
});

describe("快照命令的超时（后端活着但不回应答）", () => {
  afterEach(() => jest.useRealTimers());

  test("15 秒无应答按快照失败处理：中断面给原因，retrySession 可恢复", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    // fake timers 要在绑定之前装：快照的超时计时器在 bindBridge 的同步前缀里创建
    jest.useFakeTimers();
    bindBridge(bridge);
    // 应答一直不来：到点前页面停在加载态
    jest.advanceTimersByTime(14_000);
    await flush();
    expect(viewFor(SESSION)!.loading).toBe(true);
    jest.advanceTimersByTime(1_000);
    await flush();
    const view = viewFor(SESSION)!;
    expect(view.loaded).toBe(false);
    expect(view.loading).toBe(false);
    expect(view.sessionState).toBe("interrupted");
    expect(view.error).toContain("无应答");
    // 超时路径不拉档位与命令清单（它们等快照成功后才发）；模型目录是绑定即发的
    // 预取且排最前，不依赖快照（provider 显示名紧随其后）
    expect(bridge.sent.map((line) => JSON.parse(line).type)).toEqual([
      "get_available_models",
      "_zu/providers/list",
      "get_state",
      "get_entries",
    ]);
    jest.useRealTimers();
    // 重试在现有连接上重发两条快照命令；这次回得正常
    const retrying = retrySession(SESSION);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await retrying;
    expect(viewFor(SESSION)!.loaded).toBe(true);
    expect(viewFor(SESSION)!.sessionState).toBe("ready");
  });
});

describe("应答形状不对（后端的应答是不可信输入）", () => {
  test("get_entries 缺 entries 数组：按失败处理，会话落中断面并给出原因", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    // 自检的测试桩就是这样回的：success:true，data:{stub:true}
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { stub: true });
    await tick();
    const view = viewFor(SESSION)!;
    expect(view.loaded).toBe(false);
    expect(view.loading).toBe(false);
    expect(view.sessionState).toBe("interrupted");
    expect(view.error).toContain("get_entries");
  });

  test("get_entries 的条目不是对象：同样按失败处理", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [null], leafId: null });
    await tick();
    const view = viewFor(SESSION)!;
    expect(view.loaded).toBe(false);
    expect(view.sessionState).toBe("interrupted");
    expect(view.error).toContain("get_entries");
  });

  test("get_state 缺 data：按失败处理，也不去拉档位列表", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const command = JSON.parse(bridge.sent.find((line) => JSON.parse(line).type === "get_state")!);
    bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: "get_state", success: true }));
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    expect(viewFor(SESSION)!.error).toContain("get_state");
    expect(bridge.sent.map((line) => JSON.parse(line).type)).not.toContain("get_available_thinking_levels");
  });

  test("get_available_models 缺 models 数组：选择器落 error，不抛", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const loading = loadSessionModels(SESSION);
    respond(bridge, "get_available_models", { nope: 1 });
    await loading;
    expect(sessionModels.value[SESSION]).toMatchObject({ status: "error" });
    expect(sessionModels.value[SESSION]?.error).toContain("get_available_models");
  });

  test("get_available_thinking_levels 与 get_commands 形状不对：保持现状，不抛", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    // 快照就绪后 store 自己发了 get_available_thinking_levels
    respond(bridge, "get_available_thinking_levels", { nope: 1 });
    await tick();
    expect(viewFor(SESSION)!.configOptions.some((option) => option.id === "thought_level")).toBe(false);

    // 快照落定后 store 自己也发了 get_commands；形状不对保持空清单，不抛
    respond(bridge, "get_commands", "nope");
    await tick();
    expect(viewFor(SESSION)!.commands).toEqual([]);
  });
});

describe("发送与去重", () => {
  test("send 先落乐观行再发 prompt；用户消息事件把它原地认领（无条目）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);

    send("你好");
    const view = viewFor(SESSION)!;
    expect(view.streaming).toBe(true);
    expect(view.sessionState).toBe("streaming");
    const prompt = JSON.parse(bridge.sent[bridge.sent.length - 1]!);
    expect(prompt.type).toBe("prompt");
    expect(prompt.message).toBe("你好");
    expect(typeof prompt.id).toBe("string");

    // 用户消息的 message_start/message_end 到达（真实协议：常规消息不带条目）：
    // pending 行原地认领，重键为规范 id，settled 即真；entryId 留给快照补
    bridge.pushLine(JSON.stringify({ type: "message_start", message: { role: "user", content: "你好", timestamp: 1000 } }));
    bridge.pushLine(JSON.stringify({ type: "message_end", message: { role: "user", content: "你好", timestamp: 1000 } }));
    // patchView 整体替换视图对象：断言前重新取
    const rows = transcriptRows(viewFor(SESSION)!.transcript);
    expect(rows.length).toBe(1);
    expect((rows[0] as { kind: string; id: string }).id).toBe("user:1000");
    expect((rows[0] as { pi?: { settled?: boolean; entryId?: string } }).pi?.settled).toBe(true);
    expect((rows[0] as { pi?: { entryId?: string } }).pi?.entryId).toBeUndefined();

    // prompt 受理成功（带 disposition）
    respond(bridge, "prompt", { disposition: "started" });
    await tick();
    expect(viewFor(SESSION)!.streaming).toBe(true);
  });

  test("脚本化夹具的 entry_appended（旧时序）到达：同一行幂等确认，不重复", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    send("你好");
    bridge.pushLine(JSON.stringify({ type: "message_end", message: { role: "user", content: "你好", timestamp: 1000 } }));
    const entry = messageEntry("user", "你好", null, { timestamp: 1000 });
    bridge.pushLine(JSON.stringify({ type: "entry_appended", entry }));
    const rows = transcriptRows(viewFor(SESSION)!.transcript);
    expect(rows.length).toBe(1);
    expect((rows[0] as { kind: string; id: string }).id).toBe("user:1000");
    expect((rows[0] as { pi?: { entryId?: string } }).pi?.entryId).toBe(entry.id);
  });

  test("一轮的 message_update/message_end 只留一行（无条目）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const root = messageEntry("user", "问题", null);
    await loadSnapshot(bridge, [root], root.id);

    bridge.pushLine(JSON.stringify({ type: "message_start", message: { role: "assistant", content: [], timestamp: 1 } }));
    bridge.pushLine(
      JSON.stringify({
        type: "message_update",
        usage: USAGE,
        // Zu 扩展字段：harness 单一测量源算好送来，app 只落投影不再本地推算
        contextUsage: { tokens: 100000, contextWindow: 200000, percent: 50, usageTokens: 100000 },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "答" },
      }),
    );
    bridge.pushLine(
      JSON.stringify({
        type: "message_update",
        usage: USAGE,
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "案" },
      }),
    );
    // 用量折进用量专线（不进 views）；contextUsage 节流缺省时保持上一次测量
    expect(usageFor(SESSION)!.usage?.totalTokens).toBe(100000);
    expect(usageFor(SESSION)!.contextUsage).toEqual({ tokens: 100000, contextWindow: 200000, percent: 50, usageTokens: 100000 });

    bridge.pushLine(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "答案" }], provider: "anthropic", model: "claude-x", usage: USAGE, stopReason: "stop", timestamp: 1000 } }));
    const rows = transcriptRows(viewFor(SESSION)!.transcript);
    expect(rows.length).toBe(2);
    const assistant = rows[1] as { kind: string; id: string; text: string; pi?: { settled?: boolean } };
    expect(assistant.id).toBe("assistant:1000");
    expect(assistant.text).toBe("答案");
    expect(assistant.pi?.settled).toBe(true);
  });

  test("contextUsage 是不可信输入：形状不对丢弃、缺省保持；换模型清掉旧测量", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const push = (contextUsage: unknown) =>
      bridge.pushLine(
        JSON.stringify({
          type: "message_update",
          usage: USAGE,
          ...(contextUsage !== undefined ? { contextUsage } : {}),
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
        }),
      );
    // 形状不对（tokens 是字符串）：丢弃，usage 照常落
    push({ tokens: "100000", contextWindow: 200000, percent: 50, usageTokens: 100000 });
    expect(usageFor(SESSION)!.usage?.totalTokens).toBe(100000);
    expect(usageFor(SESSION)!.contextUsage).toBeUndefined();
    // 合法测量落投影；随后的缺省（relay 节流）与非法形状都不清掉它
    push({ tokens: 90000, contextWindow: 200000, percent: 45, usageTokens: 88000 });
    push(undefined);
    push({ tokens: 1 });
    expect(usageFor(SESSION)!.contextUsage).toEqual({ tokens: 90000, contextWindow: 200000, percent: 45, usageTokens: 88000 });
    // tokens:null 是合法的诚实未知态（post-compaction），照落
    push({ tokens: null, contextWindow: 200000, percent: null, usageTokens: 0 });
    expect(usageFor(SESSION)!.contextUsage).toEqual({ tokens: null, contextWindow: 200000, percent: null, usageTokens: 0 });
    // 换模型：旧窗口的测量不再描述新模型 → 清掉，回未知态直到下一次响应
    push({ tokens: 90000, contextWindow: 200000, percent: 45, usageTokens: 88000 });
    const choosing = chooseSessionModel(SESSION, "anthropic", "claude-y");
    respond(bridge, "set_model", { ...STATE_DATA.model, id: "claude-y", contextWindow: 400000 });
    expect(await choosing).toBe(true);
    expect(usageFor(SESSION)!.contextUsage).toBeUndefined();
    expect(usageFor(SESSION)!.usage?.totalTokens).toBe(100000);
  });

  test("压缩落定与前缀变更条目清 contextUsage：头条与小环回未知态直到下一次响应", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const MEASURED = { tokens: 90000, contextWindow: 200000, percent: 45, usageTokens: 88000 };
    const push = () =>
      bridge.pushLine(
        JSON.stringify({
          type: "message_update",
          usage: USAGE,
          contextUsage: MEASURED,
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
        }),
      );
    push();
    expect(usageFor(SESSION)!.contextUsage).toEqual(MEASURED);
    // 手动压缩落定：摘要走 completeSimple 不产生 message_update，到下一次响应前
    // 没有 relay 测量——旧测量必须清掉（否则头条/小环无限期展示压缩前旧数字）
    bridge.pushLine(
      JSON.stringify({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "摘要", firstKeptEntryId: "e1", tokensBefore: 90000 },
        aborted: false,
        willRetry: false,
      }),
    );
    expect(usageFor(SESSION)!.contextUsage).toBeUndefined();
    expect(usageFor(SESSION)!.usage?.totalTokens).toBe(100000);
    // 中止的压缩不改前缀：保留原测量
    push();
    bridge.pushLine(
      JSON.stringify({ type: "compaction_end", reason: "manual", result: undefined, aborted: true, willRetry: false }),
    );
    expect(usageFor(SESSION)!.contextUsage).toEqual(MEASURED);
    // 改变前缀构成的条目经 entry_appended 到达同样清：1.5.0 真实可达的只有
    // context_edit（替换/移除早期消息）与 compaction（boundary-draft 压缩路径
    // 不发 compaction_end，entry_appended 是唯一清信号；双清幂等）
    const entries: Array<Record<string, unknown>> = [
      { id: "ce1", parentId: null, type: "context_edit", targetId: "e0", replacement: null },
      { id: "cp1", parentId: null, type: "compaction", summary: "摘要", firstKeptEntryId: "e0", tokensBefore: 90000 },
    ];
    for (const entry of entries) {
      push();
      expect(usageFor(SESSION)!.contextUsage).toEqual(MEASURED);
      bridge.pushLine(JSON.stringify({ type: "entry_appended", entry }));
      expect(usageFor(SESSION)!.contextUsage).toBeUndefined();
      expect(usageFor(SESSION)!.usage?.totalTokens).toBe(100000);
    }
    // 不改前缀的条目（label 等会话元数据）不清
    push();
    bridge.pushLine(
      JSON.stringify({ type: "entry_appended", entry: { id: "lb1", parentId: null, type: "label", targetId: "e0", label: "书签" } }),
    );
    expect(usageFor(SESSION)!.contextUsage).toEqual(MEASURED);
  });

  test("防御性处理器行为：branch_summary/model_change 的假想 entry_appended 也清 contextUsage（1.5.0 真实系统不发）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const MEASURED = { tokens: 90000, contextWindow: 200000, percent: 45, usageTokens: 88000 };
    const push = () =>
      bridge.pushLine(
        JSON.stringify({
          type: "message_update",
          usage: USAGE,
          contextUsage: MEASURED,
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
        }),
      );
    // 这不是「外部换模型已覆盖」的宣称：1.5.0 里 branch_summary/model_change
    // 不经 entry_appended（navigateTree/setModel 只发扩展面 session_tree/
    // model_select，不上 wire）。这里用假想输入测
    // CONTEXT_INVALIDATING_ENTRY_TYPES 防御性成员的处理器行为（SDK 未来若
    // 上 wire 即自动生效）；外部换模型当前靠下一次响应重测自愈。
    const entries: Array<Record<string, unknown>> = [
      { id: "bs1", parentId: null, type: "branch_summary", fromId: "e0", summary: "分支摘要" },
      { id: "mc1", parentId: null, type: "model_change", provider: "anthropic", modelId: "claude-y" },
    ];
    for (const entry of entries) {
      push();
      expect(usageFor(SESSION)!.contextUsage).toEqual(MEASURED);
      bridge.pushLine(JSON.stringify({ type: "entry_appended", entry }));
      expect(usageFor(SESSION)!.contextUsage).toBeUndefined();
      expect(usageFor(SESSION)!.usage?.totalTokens).toBe(100000);
    }
  });

  test("prompt 被拒（success:false）把等待中的一轮标失败，行不丢", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    send("没有凭据也要看得见");
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "prompt")!;
    const command = JSON.parse(line);
    bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: "prompt", success: false, error: "没有凭据" }));
    await tick();
    const view = viewFor(SESSION)!;
    expect(view.streaming).toBe(false);
    expect(view.interrupted).toBe(true);
    expect(view.error).toBe("没有凭据");
    expect(view.sessionState).toBe("interrupted");
    const rows = transcriptRows(view.transcript);
    expect((rows[0] as { kind: string; text: string }).text).toBe("没有凭据也要看得见");
  });

  test("stop 发 abort；agent_settled 收 streaming", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    send("跑着");
    void stop();
    expect(JSON.parse(bridge.sent[bridge.sent.length - 1]!).type).toBe("abort");
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: true }));
    const view = viewFor(SESSION)!;
    expect(view.streaming).toBe(false);
    expect(view.sessionState).toBe("ready");
  });

  test("被中止的一轮（实测时序）：stopReason aborted 落行、无工具卡、agent_settled(aborted) 回就绪", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    send("跑着");
    // 真实中止时序：agent_start → turn_start → 用户消息的 start/end（无条目）→
    // 助手消息流式一半被中止 → turn_end(toolResults 为空) → agent_end → agent_settled(aborted)
    bridge.pushLine(JSON.stringify({ type: "agent_start" }));
    bridge.pushLine(JSON.stringify({ type: "turn_start" }));
    const userMessage = { role: "user", content: "跑着", timestamp: 1000 };
    bridge.pushLine(JSON.stringify({ type: "message_start", message: userMessage }));
    bridge.pushLine(JSON.stringify({ type: "message_end", message: userMessage }));
    bridge.pushLine(JSON.stringify({ type: "message_start", message: { role: "assistant", content: [], timestamp: 2000 } }));
    bridge.pushLine(
      JSON.stringify({
        type: "message_update",
        usage: USAGE,
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "写一半" },
      }),
    );
    const abortedMessage = {
      role: "assistant",
      content: [{ type: "text", text: "写一半" }],
      provider: "anthropic",
      model: "claude-x",
      usage: USAGE,
      stopReason: "aborted",
      errorMessage: "已中止",
      timestamp: 2000,
    };
    bridge.pushLine(JSON.stringify({ type: "message_end", message: abortedMessage }));
    bridge.pushLine(JSON.stringify({ type: "turn_end", message: abortedMessage, toolResults: [] }));
    bridge.pushLine(JSON.stringify({ type: "agent_end", messages: [], willRetry: false }));
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: true }));

    const view = viewFor(SESSION)!;
    const rows = transcriptRows(view.transcript);
    // 乐观用户行被收领；被中止的助手行落定；没有工具卡（toolResults 为空）
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant"]);
    expect((rows[0] as unknown as { id: string }).id).toBe("user:1000");
    const assistant = rows[1] as unknown as { id: string; text: string; pi?: { stopReason?: string; error?: string; settled?: boolean } };
    expect(assistant.id).toBe("assistant:2000");
    expect(assistant.text).toBe("写一半");
    expect(assistant.pi?.stopReason).toBe("aborted");
    expect(assistant.pi?.error).toBe("已中止");
    expect(assistant.pi?.settled).toBe(true);
    expect(view.transcript.draft).toBeNull();
    // 中止是用户自己按的停：回就绪，不是中断面
    expect(view.streaming).toBe(false);
    expect(view.sessionState).toBe("ready");
    expect(view.interrupted).toBe(false);
  });
});

describe("工具调用与挂起的界面请求", () => {
  test("select 请求挂起等应答，应答送回 extension_ui_response", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);

    bridge.pushLine(
      JSON.stringify({
        type: "extension_ui_request",
        id: "req_1",
        method: "select",
        title: "选一个",
        options: ["甲", "乙"],
      }),
    );
    const pending = Object.values(pendingUi.value)[0]!;
    expect(pending.request.id).toBe("req_1");
    const view = viewFor(SESSION)!;
    expect(view.sessionState).toBe("waiting_user");

    answerSelect("req_1", "甲");
    const response = JSON.parse(bridge.sent[bridge.sent.length - 1]!);
    expect(response).toEqual({ type: "extension_ui_response", id: "req_1", value: "甲" });
    expect(Object.keys(pendingUi.value).length).toBe(0);
    expect(viewFor(SESSION)!.sessionState).toBe("ready");
  });

  test("notify 不等应答，直接进转录；setTitle 折进视图名", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    bridge.pushLine(JSON.stringify({ type: "extension_ui_request", id: "n1", method: "notify", message: "压缩开始", notifyType: "info" }));
    bridge.pushLine(JSON.stringify({ type: "extension_ui_request", id: "t1", method: "setTitle", title: "新标题" }));
    const view = viewFor(SESSION)!;
    const notes = view.transcript.entries.filter((row) => row.kind === "note");
    expect(notes.length).toBe(1);
    expect((notes[0] as { text: string }).text).toBe("压缩开始");
    expect(view.name).toBe("新标题");
    expect(view.sessionState).not.toBe("waiting_user");
  });
});

describe("界面请求的 timeout（页面侧计时）", () => {
  afterEach(() => jest.useRealTimers());

  function selectLine(id: string, timeout?: number): string {
    return JSON.stringify({
      type: "extension_ui_request",
      id,
      method: "select",
      title: "选一个",
      options: ["甲", "乙"],
      ...(timeout !== undefined ? { timeout } : {}),
    });
  }

  test("到点撤下请求与会话的等待面，不发应答（后端已自行取消）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    jest.useFakeTimers();
    bridge.pushLine(selectLine("req_t", 5000));
    expect(viewFor(SESSION)!.sessionState).toBe("waiting_user");
    expect(Object.keys(pendingUi.value)).toEqual(["req_t"]);
    // 未到点不受影响
    jest.advanceTimersByTime(4_999);
    expect(Object.keys(pendingUi.value)).toEqual(["req_t"]);
    expect(viewFor(SESSION)!.sessionState).toBe("waiting_user");
    jest.advanceTimersByTime(1);
    expect(Object.keys(pendingUi.value).length).toBe(0);
    expect(viewFor(SESSION)!.sessionState).toBe("ready");
    // 到点不发应答：应答会被后端静默忽略
    expect(bridge.sent.some((line) => JSON.parse(line).type === "extension_ui_response")).toBe(false);
  });

  test("流式中到点回 streaming，不落回 ready", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    jest.useFakeTimers();
    send("跑着");
    bridge.pushLine(selectLine("req_s", 1000));
    expect(viewFor(SESSION)!.sessionState).toBe("waiting_user");
    jest.advanceTimersByTime(1_000);
    expect(Object.keys(pendingUi.value).length).toBe(0);
    expect(viewFor(SESSION)!.sessionState).toBe("streaming");
  });

  test("timeout 缺省的请求不过期；用户晚点应答照常送回", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    jest.useFakeTimers();
    bridge.pushLine(selectLine("req_none"));
    jest.advanceTimersByTime(10 * 60_000);
    expect(Object.keys(pendingUi.value)).toEqual(["req_none"]);
    expect(viewFor(SESSION)!.sessionState).toBe("waiting_user");
    answerSelect("req_none", "允许一次");
    const responses = bridge.sent.filter((line) => JSON.parse(line).type === "extension_ui_response");
    expect(responses).toHaveLength(1);
    expect(JSON.parse(responses[0]!)).toEqual({ type: "extension_ui_response", id: "req_none", value: "允许一次" });
    expect(Object.keys(pendingUi.value).length).toBe(0);
    expect(viewFor(SESSION)!.sessionState).toBe("ready");
  });

  test("解绑撤下挂起的请求并清计时器：换绑后到点不扰动新绑定", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    jest.useFakeTimers();
    bridge.pushLine(selectLine("req_old", 1000));
    expect(Object.keys(pendingUi.value)).toEqual(["req_old"]);
    // 换绑：旧会话的等待面与计时器一并撤下（旧桥已断，这些请求再也应答不了）
    const next = new FakeSessionBridge("next-session");
    bindBridge(next);
    respond(next, "get_state", STATE_DATA);
    respond(next, "get_entries", { entries: [], leafId: null });
    await flush();
    expect(Object.keys(pendingUi.value).length).toBe(0);
    jest.advanceTimersByTime(5_000);
    expect(Object.keys(pendingUi.value).length).toBe(0);
    expect(viewFor("next-session")!.sessionState).toBe("ready");
    expect(bridge.sent.filter((line) => JSON.parse(line).type === "extension_ui_response")).toHaveLength(0);
  });

  test("正常应答与后端退出都清计时器：到点不再扰动会话态", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    jest.useFakeTimers();
    // 正常应答：计时器已清，推进过 timeout 会话态不变、应答只有一条
    bridge.pushLine(selectLine("req_a", 1000));
    answerSelect("req_a", "始终允许");
    expect(viewFor(SESSION)!.sessionState).toBe("ready");
    jest.advanceTimersByTime(60_000);
    expect(viewFor(SESSION)!.sessionState).toBe("ready");
    expect(bridge.sent.filter((line) => JSON.parse(line).type === "extension_ui_response")).toHaveLength(1);
    // 后端退出：请求撤下、计时器一并清掉，中断面不被到点扰动
    send("跑着");
    bridge.pushLine(selectLine("req_b", 1000));
    bridge.emitBackendExited(9);
    expect(viewFor(SESSION)!.sessionState).toBe("interrupted");
    jest.advanceTimersByTime(60_000);
    expect(viewFor(SESSION)!.sessionState).toBe("interrupted");
    expect(Object.keys(pendingUi.value).length).toBe(0);
  });
});

describe("失败信号", () => {
  test("backendExited 非 0：在途轮标失败，界面请求撤下", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    send("跑着");
    bridge.pushLine(
      JSON.stringify({ type: "extension_ui_request", id: "req_2", method: "confirm", title: "确认", message: "继续吗" }),
    );
    bridge.emitBackendExited(9);
    await tick();
    const view = viewFor(SESSION)!;
    expect(view.streaming).toBe(false);
    expect(view.interrupted).toBe(true);
    expect(view.sessionState).toBe("interrupted");
    expect(view.error).toContain("exitCode 9");
    expect(Object.keys(pendingUi.value).length).toBe(0);
  });

  test("backendExited 0（空闲回收）：安静回到就绪", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    bridge.emitBackendExited(0);
    expect(viewFor(SESSION)!.sessionState).toBe("ready");
    expect(viewFor(SESSION)!.interrupted).toBe(false);
  });

  test("openFailed：标失败并给原因", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    send("hi");
    bridge.emitOpenFailed("cwd 不存在");
    const view = viewFor(SESSION)!;
    expect(view.interrupted).toBe(true);
    expect(view.error).toContain("cwd 不存在");
    expect(view.sessionState).toBe("interrupted");
  });

  test("pendingDropped：在途命令失败，会话回到中断面", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    send("hi");
    bridge.emitPendingDropped();
    await tick();
    const view = viewFor(SESSION)!;
    expect(view.streaming).toBe(false);
    expect(view.interrupted).toBe(true);
    expect(view.error).toContain("作废");
  });
});

describe("重载时序（宿主现状：open 先重放在途一轮，快照应答后到）", () => {
  function streamingState(): Record<string, unknown> {
    return { ...STATE_DATA, isStreaming: true, pendingMessageCount: 0 };
  }

  test("实时行先于快照到达：按身份键合并，每条一份、id 沿用实时行、entryId 补上", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    // 在途一轮的事件行先到（open 的重放；常规消息不带条目）
    const earlier = messageEntry("user", "早前的问题", null); // 只在快照里（重放不覆盖之前的分支）
    const userEntryRow = messageEntry("user", "跑着", earlier.id);
    const replyContent = [
      { type: "text", text: "回复" },
      { type: "toolCall", id: "toolu_r", name: "write", arguments: { path: "/x" } },
    ];
    const reply = messageEntry("assistant", replyContent, userEntryRow.id);
    bridge.pushLine(JSON.stringify({ type: "agent_start" }));
    bridge.pushLine(JSON.stringify({ type: "turn_start" }));
    bridge.pushLine(JSON.stringify({ type: "message_end", message: userEntryRow.message }));
    bridge.pushLine(JSON.stringify({ type: "message_start", message: { role: "assistant", content: [], timestamp: 1 } }));
    bridge.pushLine(
      JSON.stringify({ type: "message_update", usage: USAGE, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "回复" } }),
    );
    bridge.pushLine(JSON.stringify({ type: "message_end", message: reply.message }));
    bridge.pushLine(JSON.stringify({ type: "tool_execution_start", toolCallId: "toolu_r", toolName: "write", args: { path: "/x" } }));
    // 快照应答这时才到（同一批消息已落盘，timestamp 一致）
    respond(bridge, "get_state", streamingState());
    respond(bridge, "get_entries", { entries: [earlier, userEntryRow, reply], leafId: reply.id });
    await tick();

    const view = viewFor(SESSION)!;
    expect(view.loaded).toBe(true);
    expect(view.sessionState).toBe("streaming");
    const rows = transcriptRows(view.transcript);
    // 每条只有一份；早前的条目在最前（不是简单追加在实时行之后）
    expect(rows.map((row) => row.kind)).toEqual(["user", "user", "assistant", "tool"]);
    expect((rows[0] as { id: string }).id).toBe(`user:${earlier.message.timestamp}`);
    expect((rows[1] as { id: string }).id).toBe(`user:${userEntryRow.message.timestamp}`);
    expect((rows[2] as { id: string }).id).toBe(`assistant:${reply.message.timestamp}`);
    // 实时行沿用（React 身份不变），entryId 由快照补上
    expect((rows[1] as { pi?: { entryId?: string; settled?: boolean } }).pi?.entryId).toBe(userEntryRow.id);
    expect((rows[2] as { pi?: { entryId?: string; settled?: boolean } }).pi?.entryId).toBe(reply.id);
    expect((rows[2] as { pi?: { settled?: boolean } }).pi?.settled).toBe(true);
    const card = rows[3] as unknown as { status: string; rawInput?: unknown };
    expect(card.status).toBe("in_progress");
    expect(card.rawInput).toEqual({ path: "/x" });
    expect(view.transcript.draft).toBeNull();
    // 去重：同一批再快照一次也不翻倍
    respond(bridge, "get_entries", { entries: [earlier, userEntryRow, reply], leafId: reply.id });
    await tick();
    expect(transcriptRows(viewFor(SESSION)!?.transcript).length).toBe(4);
  });

  test("草稿未落盘时快照到达：草稿与执行中的卡保留，后续 message_end 照常定稿", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const earlier = messageEntry("user", "早前的问题", null);
    const userEntryRow = messageEntry("user", "跑着", earlier.id);
    // 在途一轮：用户消息已落盘（重放定稿成行），助手消息还在流式，工具执行中
    bridge.pushLine(JSON.stringify({ type: "message_end", message: userEntryRow.message }));
    bridge.pushLine(JSON.stringify({ type: "message_start", message: { role: "assistant", content: [], timestamp: 1 } }));
    bridge.pushLine(
      JSON.stringify({ type: "message_update", usage: USAGE, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "写一半" } }),
    );
    bridge.pushLine(JSON.stringify({ type: "tool_execution_start", toolCallId: "toolu_b", toolName: "read", args: { path: "/b" } }));
    // 快照应答这时才到（助手消息还没落盘，条目不在里面）
    respond(bridge, "get_state", streamingState());
    respond(bridge, "get_entries", { entries: [earlier, userEntryRow], leafId: userEntryRow.id });
    await tick();

    let rows = transcriptRows(viewFor(SESSION)!?.transcript);
    expect(rows.map((row) => row.kind)).toEqual(["user", "user", "tool", "assistant"]);
    const draft = rows[3] as unknown as { text: string; id: string };
    expect(draft.text).toBe("写一半");
    expect(viewFor(SESSION)!?.transcript.draft).not.toBeNull();
    // 流式继续：message_end 照常定稿，行落在自己的工具卡之前
    const replyContent = [
      { type: "text", text: "写一半" },
      { type: "toolCall", id: "toolu_b", name: "read", arguments: { path: "/b" } },
    ];
    const reply = messageEntry("assistant", replyContent, userEntryRow.id);
    bridge.pushLine(JSON.stringify({ type: "message_end", message: reply.message }));
    rows = transcriptRows(viewFor(SESSION)!?.transcript);
    expect(rows.map((row) => row.kind)).toEqual(["user", "user", "assistant", "tool"]);
    expect((rows[2] as unknown as { id: string }).id).toBe(`assistant:${reply.message.timestamp}`);
    expect((rows[3] as unknown as { id: string }).id).toBe("toolu_b");
  });
});

describe("configOptions（档位选择器）", () => {
  test("get_available_thinking_levels 产出 thought_level 项（PiConfigOption 形状）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    expect(bridge.sent.some((line) => JSON.parse(line).type === "get_available_thinking_levels")).toBe(true);
    respond(bridge, "get_available_thinking_levels", { levels: ["off", "medium", "high"] });
    await tick();
    const view = viewFor(SESSION)!;
    expect(view.configOptions).toEqual([
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "off", name: "off" },
          { value: "medium", name: "medium" },
          { value: "high", name: "high" },
        ],
      },
    ]);
  });

  test("set_thinking_level 成功刷新 currentValue；换模型后重新拉档位列表", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    respond(bridge, "get_available_thinking_levels", { levels: ["off", "medium", "high"] });
    await tick();

    const levelSet = setThinkingLevel(SESSION, "high");
    respond(bridge, "set_thinking_level", undefined);
    expect(await levelSet).toBe(true);
    await tick();
    // 应答成功即刷新 currentValue（thinking_level_changed 事件随后也会确认）
    bridge.pushLine(JSON.stringify({ type: "thinking_level_changed", level: "high" }));
    expect(viewFor(SESSION)!.thinkingLevel).toBe("high");
    expect(viewFor(SESSION)!.configOptions[0]!.currentValue).toBe("high");

    const before = bridge.sent.filter((line) => JSON.parse(line).type === "get_available_thinking_levels").length;
    const chosen = chooseSessionModel(SESSION, "anthropic", "claude-x");
    respond(bridge, "set_model", STATE_DATA.model);
    expect(await chosen).toBe(true);
    await tick();
    const after = bridge.sent.filter((line) => JSON.parse(line).type === "get_available_thinking_levels").length;
    expect(after).toBe(before + 1);
    expect(viewFor(SESSION)!.model?.id).toBe("claude-x");
  });
});

describe("装载播报与装载事实（bootPhases/bootFacts，协议 §4.2：channel.state loading 的 data.boot 经桥转发）", () => {
  test("活阶段按到达序进两 store；后端退出清播报不清事实", () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    // 冷启动：绑定后频道还没开也没报过状态，桥合成「正在启动」进活流（不进
    // 事实——事实只认线上载荷）
    expect(bootPhases.value.map((phase) => phase.phase)).toEqual(["starting"]);
    expect(bootFacts.value).toEqual([]);
    bridge.emitBootProgress({ phase: "models", providers: ["anthropic"], models: 3, elapsedMs: 12 });
    expect(bootPhases.value.map((phase) => phase.phase)).toEqual(["starting", "models"]);
    expect(bootFacts.value.map((phase) => phase.phase)).toEqual(["models"]);
    // 后端退出 = 装载没在进行：播报清零（重试会重播），事实保留（横幅的已装载
    // 明细跨后端退出一直有得画）
    bridge.emitBackendExited(9);
    expect(bootPhases.value).toEqual([]);
    expect(bootFacts.value.map((phase) => phase.phase)).toEqual(["models"]);
  });

  test("热重开：频道的保留现值只进事实（横幅），不进播报（加载屏不回放上一轮装载）", () => {
    // 页面重载订阅时频道已开、报过 ready，data.boot 还留着上一轮装载的现值
    // （宿主保留语义）：它是「本会话最近装载了什么」的正确事实，但不是
    // 「本次重开正在装载什么」——播报不回放，也不合成「正在启动」
    const bridge = new FakeSessionBridge(SESSION);
    bridge.established = true;
    bridge.state = "ready";
    bridge.bootState = {
      phase: "resources",
      contextFiles: ["/tmp/workdir/AGENTS.md"],
      skills: ["alpha"],
      skillWarnings: [],
      extensions: ["echo.ts"],
      extensionErrors: [],
      trusted: true,
      tools: [],
      mcps: [],
      subagents: [],
      elapsedMs: 128,
    };
    bindBridge(bridge);
    expect(bootPhases.value).toEqual([]);
    expect(bootFacts.value.map((phase) => phase.phase)).toEqual(["resources"]);
    // 现值之后的活阶段照常进两 store（唤醒重附着真在装载，照播照记）
    bridge.emitBootProgress({ phase: "models", providers: [], models: 0, elapsedMs: 4 });
    expect(bootPhases.value.map((phase) => phase.phase)).toEqual(["models"]);
    expect(bootFacts.value.map((phase) => phase.phase)).toEqual(["resources", "models"]);
    // 同阶段重复通知按阶段去重（每阶段只留最新一份，上限即阶段种数）
    bridge.emitBootProgress({ phase: "models", providers: ["openai"], models: 7, elapsedMs: 9 });
    expect(bootPhases.value.map((phase) => phase.phase)).toEqual(["models", "models"]);
    expect(bootFacts.value.map((phase) => phase.phase)).toEqual(["resources", "models"]);
  });

  test("后端休眠后重载：频道未开但留着旧状态——不合成「正在启动」，首份 loading 报告照收", () => {
    const bridge = new FakeSessionBridge(SESSION);
    bridge.state = "ready";
    bindBridge(bridge);
    expect(bootPhases.value).toEqual([]);
    bridge.emitBootProgress({ phase: "models", providers: ["anthropic"], models: 3, elapsedMs: 12 });
    expect(bootPhases.value.map((phase) => phase.phase)).toEqual(["models"]);
  });

  test("重新绑定：播报清零重来，事实跨绑定保留", () => {
    const first = new FakeSessionBridge(SESSION);
    bindBridge(first);
    first.emitBootProgress({ phase: "models", providers: ["anthropic"], models: 3, elapsedMs: 12 });
    expect(bootPhases.value.map((phase) => phase.phase)).toEqual(["starting", "models"]);
    // 换绑（页面重载）：播报清零；新桥已开且报过状态，保留现值只进事实（同阶段
    // 去重：上一轮的 models 被本轮现值顶替，不再堆积）
    const second = new FakeSessionBridge(SESSION);
    second.established = true;
    second.state = "ready";
    second.bootState = { phase: "models", providers: [], models: 0, elapsedMs: 4 };
    bindBridge(second);
    expect(bootPhases.value).toEqual([]);
    expect(bootFacts.value.map((phase) => phase.phase)).toEqual(["models"]);
  });
});

describe("斜杠命令清单（get_commands）", () => {
  test("快照落定后才拉；应答折进 view.commands（slash 补全的数据源）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    // 启动顺序：命令清单快照应答之前不发（此前清单从未被拉过，斜杠候选只剩
    // 本地三条）；模型目录预取排最前，provider 显示名紧随
    expect(bridge.sent.map((line) => JSON.parse(line).type)).toEqual([
      "get_available_models",
      "_zu/providers/list",
      "get_state",
      "get_entries",
    ]);
    await loadSnapshot(bridge, [], null);
    expect(bridge.sent.some((line) => JSON.parse(line).type === "get_commands")).toBe(true);
    respond(bridge, "get_commands", {
      commands: [
        { name: "review", description: "审查当前改动", source: "extension", sourceInfo: { path: "/ext/review.ts", source: "review", scope: "user", origin: "top-level" } },
        { name: "plan", description: "先想后做", source: "prompt", sourceInfo: { path: "/prompts/plan.md", source: "plan", scope: "project", origin: "package" } },
      ],
    });
    await tick();
    expect(viewFor(SESSION)!.commands).toEqual([
      { name: "review", description: "审查当前改动", source: "extension", sourceInfo: { path: "/ext/review.ts", source: "review", scope: "user", origin: "top-level" } },
      { name: "plan", description: "先想后做", source: "prompt", sourceInfo: { path: "/prompts/plan.md", source: "plan", scope: "project", origin: "package" } },
    ]);
  });
});

describe("桥的 dark 属性", () => {
  test("可读、darkChanged 可订阅、退订生效", () => {
    const bridge = new FakeSessionBridge(SESSION);
    expect(bridge.dark).toBe(false);
    const seen: boolean[] = [];
    const off = bridge.onDarkChanged((dark) => seen.push(dark));
    bridge.dark = true;
    bridge.emitDarkChanged();
    off();
    bridge.emitDarkChanged();
    expect(seen).toEqual([true]);
  });
});

describe("模型选择器", () => {
  const MODEL = (provider: string, id: string, name: string) => ({
    id,
    name,
    api: "openai-completions",
    provider,
    baseUrl: "",
    input: ["text"],
    cost: {},
    contextWindow: 128000,
    maxTokens: 4096,
    reasoning: false,
  });
  const PROVIDER_NAMES = [
    { id: "anthropic", name: "Anthropic" },
    { id: "acme", name: "Acme 自建" },
    { id: "plain", name: "plain" },
  ];
  const outline = (id = SESSION) =>
    (sessionModels.value[id]?.data?.providers ?? []).map((provider) => `${provider.id}→${provider.name}`);
  const CATALOG = [MODEL("anthropic", "claude-x", "Claude X"), MODEL("acme", "acme-one", "Acme One"), MODEL("plain", "p1", "P1")];

  /** 回注一条失败应答给 bridge 上最早发出的指定命令 */
  function fail(bridge: FakeSessionBridge, commandType: string, error: string): void {
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
    if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
    bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: commandType, success: false, error }));
  }

  test("get_available_models 按提供方分组，状态机走 loading → ready", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const loading = loadSessionModels();
    expect(sessionModels.value[SESSION]!.status).toBe("loading");
    respond(bridge, "get_available_models", {
      models: [
        { id: "claude-x", name: "Claude X", api: "anthropic-messages", provider: "anthropic", baseUrl: "", input: ["text"], cost: {}, contextWindow: 200000, maxTokens: 8192, reasoning: true },
        { id: "gpt-y", name: "GPT Y", api: "openai-completions", provider: "openai", baseUrl: "", input: ["text"], cost: {}, contextWindow: 128000, maxTokens: 4096, reasoning: false },
      ],
    });
    await loading;
    const models = sessionModels.value[SESSION]!;
    expect(models.status).toBe("ready");
    expect(models.data?.providers.map((provider) => provider.id)).toEqual(["anthropic", "openai"]);
    expect(models.data?.current?.id).toBe("claude-x");
    expect(models.data?.thinkingLevel).toBe("medium");
  });

  test("provider 行：第一行显示名、第二行 id（显示名已在时建组直接用上）", async () => {
    // Pi 原生的 get_available_models 只带 provider id；显示名走 _zu/providers/list
    // （内置目录名、models.json 的 name；没写 name 的自定义 provider 就是 id）
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    // 目录排最前，显示名紧随（启动顺序，见 bindBridge）；应答按发送序回来
    expect(bridge.sent.slice(0, 2).map((line) => JSON.parse(line).type)).toEqual(["get_available_models", "_zu/providers/list"]);
    respond(bridge, "_zu/providers/list", { providers: PROVIDER_NAMES });
    respond(bridge, "get_available_models", { models: CATALOG });
    await tick();
    expect(sessionModels.value[SESSION]!.status).toBe("ready");
    expect(outline()).toEqual(["anthropic→Anthropic", "acme→Acme 自建", "plain→plain"]);
    expect(providerNameOf("anthropic")).toBe("Anthropic");
    // 清单里没有的 provider 取不到名字：回 id，不编
    expect(providerNameOf("deepseek")).toBe("deepseek");
  });

  test("目录先落定、显示名后到：行上先按 id 画，名字到了翻过来（换新值发布，订阅方重读）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const loading = loadSessionModels();
    respond(bridge, "get_available_models", { models: CATALOG });
    await loading;
    // 显示名还没到：第一行暂按 id——不是把 id 当名字，是名字在路上
    expect(outline()).toEqual(["anthropic→anthropic", "acme→acme", "plain→plain"]);
    const before = sessionModels.value;
    respond(bridge, "_zu/providers/list", { providers: PROVIDER_NAMES });
    await tick();
    expect(sessionModels.value).not.toBe(before);
    expect(outline()).toEqual(["anthropic→Anthropic", "acme→Acme 自建", "plain→plain"]);
    // 目录里的模型原样保留：翻的只是分组上的名字
    expect(sessionModels.value[SESSION]!.data?.providers.map((group) => group.models.map((model) => model.id))).toEqual([
      ["claude-x"],
      ["acme-one"],
      ["p1"],
    ]);
  });

  test("显示名拿不到（后端拒绝 / 形状不对）：目录照常就绪，行上按 id 画；重拉目录时再试", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const first = loadSessionModels();
    respond(bridge, "get_available_models", { models: CATALOG });
    await first;
    fail(bridge, "_zu/providers/list", "unknown command: _zu/providers/list");
    await tick();
    expect(sessionModels.value[SESSION]!.status).toBe("ready");
    expect(outline()).toEqual(["anthropic→anthropic", "acme→acme", "plain→plain"]);

    // 重拉（force）：显示名一并重发；这次形状不对仍按 id 画
    const retry = loadSessionModels(SESSION, true);
    respond(bridge, "_zu/providers/list", { nope: 1 });
    respond(bridge, "get_available_models", { models: CATALOG });
    await retry;
    await tick();
    expect(outline()).toEqual(["anthropic→anthropic", "acme→acme", "plain→plain"]);

    // 再重拉：拿到了
    const third = loadSessionModels(SESSION, true);
    respond(bridge, "_zu/providers/list", { providers: PROVIDER_NAMES });
    respond(bridge, "get_available_models", { models: CATALOG });
    await third;
    await tick();
    expect(outline()).toEqual(["anthropic→Anthropic", "acme→Acme 自建", "plain→plain"]);
  });

  test("目录可复用而显示名在途：两条都不重发；应答到了照翻", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const first = loadSessionModels();
    respond(bridge, "get_available_models", { models: CATALOG });
    await first;
    const sent = bridge.sent.length;
    await loadSessionModels();
    expect(bridge.sent).toHaveLength(sent);
    respond(bridge, "_zu/providers/list", { providers: PROVIDER_NAMES });
    await tick();
    expect(outline()).toEqual(["anthropic→Anthropic", "acme→Acme 自建", "plain→plain"]);
  });

  test("目录可复用而显示名上一次没拿到：只补发显示名，不重拉目录", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const first = loadSessionModels();
    respond(bridge, "get_available_models", { models: CATALOG });
    await first;
    fail(bridge, "_zu/providers/list", "后端一时没答上");
    await tick();
    const catalogSent = bridge.sent.filter((line) => JSON.parse(line).type === "get_available_models").length;
    await loadSessionModels();
    expect(bridge.sent.filter((line) => JSON.parse(line).type === "get_available_models")).toHaveLength(catalogSent);
    expect(bridge.sent.filter((line) => JSON.parse(line).type === "_zu/providers/list")).toHaveLength(2);
    respond(bridge, "_zu/providers/list", { providers: PROVIDER_NAMES });
    await tick();
    expect(outline()).toEqual(["anthropic→Anthropic", "acme→Acme 自建", "plain→plain"]);
  });

  test("换绑：旧桥悬着的显示名请求不挡新桥；旧桥晚到的应答作废", async () => {
    // unbind 不作废旧 client 的未决命令——旧桥的应答永不到，在途位按 client 认
    const stale = new FakeSessionBridge(SESSION);
    bindBridge(stale);
    const OTHER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const bridge = new FakeSessionBridge(OTHER);
    bindBridge(bridge);
    expect(bridge.sent.slice(0, 2).map((line) => JSON.parse(line).type)).toEqual(["get_available_models", "_zu/providers/list"]);
    respond(bridge, "get_available_models", { models: CATALOG });
    respond(bridge, "_zu/providers/list", { providers: PROVIDER_NAMES });
    await tick();
    expect(outline(OTHER)).toEqual(["anthropic→Anthropic", "acme→Acme 自建", "plain→plain"]);

    // 旧桥这时候才回话：不是当前绑定问的，不落
    respond(stale, "_zu/providers/list", { providers: [{ id: "anthropic", name: "旧桥的说法" }] });
    await tick();
    expect(outline(OTHER)).toEqual(["anthropic→Anthropic", "acme→Acme 自建", "plain→plain"]);
    expect(providerNameOf("anthropic")).toBe("Anthropic");
  });
});

describe("结构化提问（ask_user_question）", () => {
  const QUESTIONS = [
    {
      question: "用哪个数据库？",
      header: "数据库",
      multiSelect: false,
      options: [
        { label: "SQLite", description: "零运维" },
        { label: "Postgres", description: "更强" },
      ],
    },
  ];

  function announce(toolCallId: string, questions = QUESTIONS): Record<string, unknown> {
    return {
      type: "custom",
      id: `ask-announce-${toolCallId}`,
      parentId: null,
      timestamp: "2026-11-27T00:00:01.000Z",
      customType: "zu.ask",
      data: { toolCallId, args: { questions } },
    };
  }

  function receipt(toolCallId: string, response: unknown): Record<string, unknown> {
    return {
      type: "custom",
      id: `ask-receipt-${toolCallId}`,
      parentId: null,
      timestamp: "2026-11-27T00:00:02.000Z",
      customType: "zu.ask.answer",
      data: { toolCallId, response },
    };
  }

  function pushEntry(bridge: FakeSessionBridge, entry: Record<string, unknown>): void {
    bridge.pushLine(JSON.stringify({ type: "entry_appended", entry }));
  }

  function askCommands(bridge: FakeSessionBridge): Array<Record<string, unknown>> {
    return bridge.sent
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((command) => command.type === "_zu/ask/answer");
  }

  test("entry_appended 的 zu.ask 挂卡；收据到达即退休", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);

    pushEntry(bridge, announce("tc-live"));
    let view = viewFor(SESSION)!;
    expect(view.pendingAsks).toHaveLength(1);
    expect(view.pendingAsks[0]).toMatchObject({ toolCallId: "tc-live", seeded: false, questions: QUESTIONS });
    expect(view.sessionState).toBe("waiting_user");

    pushEntry(bridge, receipt("tc-live", { action: "accept", answers: [{ kind: "option", labels: ["SQLite"] }] }));
    view = viewFor(SESSION)!;
    expect(view.pendingAsks).toEqual([]);
    expect(view.sessionState).toBe("ready");
  });

  test("快照落定后 _zu/ask/pending 种卡（seeded）；已在推送里挂上的不降级", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    // 推送先到（活等待者），随后信箱扫描也会列出同一条：按 toolCallId 去重
    pushEntry(bridge, announce("tc-live"));
    respond(bridge, "_zu/ask/pending", {
      asks: [
        { toolCallId: "tc-live", args: { questions: QUESTIONS } },
        { toolCallId: "tc-seed", args: { questions: QUESTIONS } },
      ],
    });
    await tick();

    const view = viewFor(SESSION)!;
    expect(view.pendingAsks.map((ask) => [ask.toolCallId, ask.seeded])).toEqual([
      ["tc-live", false],
      ["tc-seed", true],
    ]);
    expect(view.sessionState).toBe("waiting_user");

    // 有收据的旧提问不再种回来
    pushEntry(bridge, receipt("tc-seed", { action: "cancel" }));
    respond(bridge, "_zu/ask/pending", { asks: [{ toolCallId: "tc-seed", args: { questions: QUESTIONS } }] });
    await tick();
    expect(viewFor(SESSION)!.pendingAsks.map((ask) => ask.toolCallId)).toEqual(["tc-live"]);
  });

  test("answerAsk 把结构化答案送上 _zu/ask/answer；卡片等收据退休", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    pushEntry(bridge, announce("tc-1"));

    const answer: AskResponse = { action: "accept", answers: [{ kind: "option", labels: ["SQLite"], text: "先用着" }] };
    const sending = answerAsk(SESSION, "tc-1", answer);
    const sent = askCommands(bridge);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "_zu/ask/answer", toolCallId: "tc-1", response: answer });
    respond(bridge, "_zu/ask/answer", { delivered: "live" });
    await sending;
    // 应答本身不撤卡：收据（entry_appended）才是退休凭据
    expect(viewFor(SESSION)!.pendingAsks).toHaveLength(1);

    pushEntry(bridge, receipt("tc-1", answer));
    expect(viewFor(SESSION)!.pendingAsks).toEqual([]);
  });

  test("delivered:none 的答案撤下孤儿卡", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    pushEntry(bridge, announce("tc-orphan"));

    const sending = answerAsk(SESSION, "tc-orphan", { action: "cancel" });
    respond(bridge, "_zu/ask/answer", { delivered: "none" });
    await sending;
    expect(viewFor(SESSION)!.pendingAsks).toEqual([]);
    expect(viewFor(SESSION)!.sessionState).toBe("ready");
  });

  test("send 退休活卡由后端 supersedeAll 结算；seeded 卡补发 supersede 哨兵", async () => {
    const live = new FakeSessionBridge(SESSION);
    bindBridge(live);
    await loadSnapshot(live, [], null);
    pushEntry(live, announce("tc-live"));
    send("继续");
    expect(viewFor(SESSION)!.pendingAsks).toEqual([]);
    expect(askCommands(live)).toHaveLength(0);
    expect(live.sent.map((line) => JSON.parse(line).type)).toContain("prompt");
    unbind();

    const seeded = new FakeSessionBridge(SESSION);
    bindBridge(seeded);
    await loadSnapshot(seeded, [], null);
    respond(seeded, "_zu/ask/pending", { asks: [{ toolCallId: "tc-seed", args: { questions: QUESTIONS } }] });
    await tick();
    expect(viewFor(SESSION)!.pendingAsks[0]!.seeded).toBe(true);
    send("继续");
    expect(viewFor(SESSION)!.pendingAsks).toEqual([]);
    expect(askCommands(seeded)).toHaveLength(1);
    expect(askCommands(seeded)[0]).toMatchObject({
      type: "_zu/ask/answer",
      toolCallId: "tc-seed",
      response: { action: "supersede" },
    });
  });

  test("引导（运行中）对活卡补 supersede；排队纯暂存不立即结算（投递时才结算）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    bridge.pushLine(JSON.stringify({ type: "agent_start" })); // 进入 streaming
    pushEntry(bridge, announce("tc-steer"));
    steerMessage("换个做法");
    expect(viewFor(SESSION)!.pendingAsks).toEqual([]);
    expect(askCommands(bridge).at(-1)).toMatchObject({
      type: "_zu/ask/answer",
      toolCallId: "tc-steer",
      response: { action: "supersede" },
    });
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "换个做法", steer: true });

    pushEntry(bridge, announce("tc-queue"));
    queueMessage("下一轮再说");
    // 排队纯客户端暂存：卡片仍在，等 turn 落定投递时才结算
    expect(viewFor(SESSION)!.pendingAsks).toHaveLength(1);
    expect(stagingFor(SESSION).entries[1]).toMatchObject({ text: "下一轮再说", steer: false });
  });
});

describe("发送三道引擎裁决（空闲岔的陈旧分叉免疫）", () => {
  const BUSY_ERROR = "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.";

  function promptCommand(bridge: FakeSessionBridge): Record<string, unknown> {
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "prompt");
    if (!line) throw new Error("桥上没有发出过 prompt");
    return JSON.parse(line);
  }

  function lastPendingUserRow(bridge: FakeSessionBridge): Record<string, unknown> | undefined {
    const rows = transcriptRows(viewFor(SESSION)!.transcript);
    return rows.findLast((row) => (row as { id: string }).id.startsWith("pending:")) as Record<string, unknown> | undefined;
  }

  test("Enter 空闲岔：prompt 恒带 streamingBehavior followUp；引擎闲 ACK started 照常直发", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);

    send("你好");
    expect(promptCommand(bridge).streamingBehavior).toBe("followUp");
    respond(bridge, "prompt", { disposition: "started" });
    await tick();
    const row = lastPendingUserRow(bridge);
    expect(row).toBeDefined();
    expect(row?.queued).toBeUndefined();
    expect(viewFor(SESSION)!.streaming).toBe(true);
  });

  test("Enter 空闲岔陈旧（引擎本就在跑）：ACK queued → 乐观行就地转 queued，不再硬拒砖死", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);

    send("你好");
    expect(lastPendingUserRow(bridge)?.queued).toBeUndefined();
    respond(bridge, "prompt", { disposition: "queued" });
    await tick();
    const row = lastPendingUserRow(bridge);
    expect(row?.queued).toBe(true);
    expect(viewFor(SESSION)!.streaming).toBe(true);
    expect(viewFor(SESSION)!.error).toBeUndefined();
  });

  test("⌘Enter 空闲岔陈旧（引擎忙）：queued 应答即确认收录，注入后退休（确认 queue_update 先于应答也不漏）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);

    steerMessage("换个做法");
    // 裁决前不落暂存、不落乐观行（review P3-3：空闲直发不闪停靠区）
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    expect(lastPendingUserRow(bridge)).toBeUndefined();
    const command = promptCommand(bridge);
    expect(command.streamingBehavior).toBe("steer");
    expect(command.message).toBe("换个做法");

    // 真实后端时序（真 SDK 实测）：入队确认 queue_update 先于 queued 应答发出，
    // 此时条目还没落——确认事件被错过，不能靠它再认领；应答本身就是收录证明
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["换个做法"], followUp: [] }));
    respond(bridge, "prompt", { disposition: "queued" });
    await tick();
    // 引擎忙：此刻才落暂存待引导，直接带 steerAck: true；视图对齐引擎真相
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "换个做法", steer: true, steerAck: true });
    expect(lastPendingUserRow(bridge)).toBeUndefined();
    expect(viewFor(SESSION)!.streaming).toBe(true);
    expect(viewFor(SESSION)!.error).toBeUndefined();

    // 后端注入后 queue_update 按全文对账：退休
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("⌘Enter 空闲岔不陈旧（引擎闲）：ACK started 直发，全程不落暂存", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);

    steerMessage("换个做法");
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    respond(bridge, "prompt", { disposition: "started" });
    await tick();
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    expect(lastPendingUserRow(bridge)).toMatchObject({ text: "换个做法" });
    expect(viewFor(SESSION)!.streaming).toBe(true);
  });

  test("⇧⌘Enter 空闲岔陈旧（引擎忙拒裸 prompt）：升级 _zu/interrupt 接管，不落错误不降级排队", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);

    interruptMessage("直接打断");
    // 裸 prompt：打断意图不带排队行为
    expect(promptCommand(bridge).streamingBehavior).toBeUndefined();
    bridge.pushLine(
      JSON.stringify({ id: promptCommand(bridge).id, type: "response", command: "prompt", success: false, error: BUSY_ERROR }),
    );
    await flush();
    // 升级为原子接管：乐观行只此一条（升级前的裸 prompt 行已撤）、无错误横幅
    const interruptLine = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/interrupt");
    expect(interruptLine).toBeDefined();
    expect(JSON.parse(interruptLine!).message).toBe("直接打断");
    expect(viewFor(SESSION)!.error).toBeUndefined();
    expect(viewFor(SESSION)!.interrupted).toBe(false);
    const rows = transcriptRows(viewFor(SESSION)!.transcript).filter((row) => (row as { id: string }).id.startsWith("pending:"));
    expect(rows).toHaveLength(1);
    expect((rows[0] as { queued?: boolean }).queued).toBe(true);
  });

  test("⇧⌘Enter 空闲岔不陈旧（引擎闲）：裸 prompt 直发不受忙拒升级影响", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);

    interruptMessage("直接打断");
    respond(bridge, "prompt", { disposition: "started" });
    await tick();
    expect(bridge.sent.some((candidate) => JSON.parse(candidate).type === "_zu/interrupt")).toBe(false);
    expect(lastPendingUserRow(bridge)).toMatchObject({ text: "直接打断" });
  });
});

describe("扩展缝（A2UI 预留）", () => {
  test("custom 条目原样保留在分支顺序里，可按 customType 读取", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const root = messageEntry("user", "问题", null);
    const a2ui = { type: "custom", id: "c1", parentId: root.id, timestamp: "2026-11-27T00:00:01.000Z", customType: "a2ui/message", data: { surface: "one" } };
    const other = { type: "custom", id: "c2", parentId: "c1", timestamp: "2026-11-27T00:00:02.000Z", customType: "zu/other", data: { x: 1 } };
    await loadSnapshot(bridge, [root, a2ui, other], other.id);

    // 原样保留、按分支顺序；转录里不产生行
    const view = viewFor(SESSION)!;
    expect(view.customEntries.map((entry) => entry.id)).toEqual(["c1", "c2"]);
    expect(view.transcript.entries.map((row) => row.kind)).toEqual(["user"]);

    // 按 customType 读取
    const found = customEntries(SESSION, "a2ui/message");
    expect(found.length).toBe(1);
    expect(found[0]!.data).toEqual({ surface: "one" });
    expect(customEntries(SESSION)).toHaveLength(2);

    // 增量到达：追加；同一条目重复到达：按 id 去重
    const third = { type: "custom", id: "c3", parentId: "c2", timestamp: "2026-11-27T00:00:03.000Z", customType: "a2ui/message", data: { surface: "two" } };
    bridge.pushLine(JSON.stringify({ type: "entry_appended", entry: third }));
    expect(viewFor(SESSION)!.customEntries.map((entry) => entry.id)).toEqual(["c1", "c2", "c3"]);
    expect(customEntries(SESSION, "a2ui/message")).toHaveLength(2);
    bridge.pushLine(JSON.stringify({ type: "entry_appended", entry: third }));
    expect(viewFor(SESSION)!.customEntries).toHaveLength(3);
  });

  test("快照应答前经 entry_appended 到达的 custom 条目按 id 合并，不被快照覆盖", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const root = messageEntry("user", "问题", null);
    const snap = { type: "custom", id: "c1", parentId: root.id, timestamp: "2026-11-27T00:00:01.000Z", customType: "a2ui/message", data: { surface: "snap" } };
    const live = { type: "custom", id: "c2", parentId: "c1", timestamp: "2026-11-27T00:00:02.000Z", customType: "a2ui/message", data: { surface: "live" } };
    const dup = { ...snap, data: { surface: "stale" } };
    // 快照计算之后、应答到达之前的窗口：c2 是快照里没有的新条目，dup 与快照的 c1 同 id
    bridge.pushLine(JSON.stringify({ type: "entry_appended", entry: live }));
    bridge.pushLine(JSON.stringify({ type: "entry_appended", entry: dup }));
    expect(viewFor(SESSION)!.customEntries.map((entry) => entry.id)).toEqual(["c2", "c1"]);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [root, snap], leafId: snap.id });
    await tick();
    const entries = viewFor(SESSION)!.customEntries;
    // 快照的为准（c1 用快照版本），快照里没有的 c2 追加在后、保持相对顺序
    expect(entries.map((entry) => entry.id)).toEqual(["c1", "c2"]);
    expect(entries[0]!.data).toEqual({ surface: "snap" });
    expect(entries[1]!.data).toEqual({ surface: "live" });
  });

  test("未知 method 的界面请求与未知 type 的行进扩展事件流，不报错也不丢", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    bridge.pushLine(JSON.stringify({ type: "extension_ui_request", id: "x1", method: "a2ui/render", surface: { component: "panel" } }));
    bridge.pushLine(JSON.stringify({ type: "a2ui_event", payload: { op: "show" } }));
    const events = extensionEvents.value;
    expect(events.map((event) => event.kind)).toEqual(["uiRequest", "line"]);
    expect(events[0]!.payload).toMatchObject({ method: "a2ui/render" });
    expect(events[1]!.payload).toMatchObject({ type: "a2ui_event" });
    // 不进 pendingUi，也不把会话置成等待面
    expect(Object.keys(pendingUi.value).length).toBe(0);
    expect(viewFor(SESSION)!.sessionState).toBe("ready");
  });

  test("扩展事件环保留最近 500 条（评审 nit 6：长寿命 sheet 不无界增长）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    for (let i = 0; i < 505; i += 1) bridge.pushLine(JSON.stringify({ type: "evt", seq: i }));
    expect(extensionEvents.value.length).toBe(500);
    expect(extensionEvents.value[0]!.payload).toMatchObject({ seq: 5 });
    expect(extensionEvents.value[499]!.payload).toMatchObject({ seq: 504 });
  });
});

describe("未知的行", () => {
  test("未知事件与畸形 JSON 都不报错、不动视图", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const before = JSON.stringify(views.value);
    expect(() => bridge.pushLine("不是 JSON")).not.toThrow();
    expect(() => bridge.pushLine(JSON.stringify({ noType: true }))).not.toThrow();
    expect(() => bridge.pushLine(JSON.stringify({ id: "zz", type: "response", command: "mystery", success: true }))).not.toThrow();
    expect(JSON.stringify(views.value)).toBe(before);
  });

  test("unbind 后不再收线；resetStore 清空", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    expect(boundId.value).toBe(SESSION);
    unbind();
    expect(() => bridge.pushLine(JSON.stringify({ type: "turn_start" }))).not.toThrow();
    expect(viewFor(SESSION)!.streaming).toBe(false);
    resetStore();
    expect(boundId.value).toBeNull();
    expect(viewFor(SESSION)).toBeUndefined();
  });
});

describe("主题", () => {
  test("绑定取桥的 dark 初值，onDarkChanged 跟随，resetStore 归位", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bridge.dark = true;
    bindBridge(bridge);
    expect(dark.value).toBe(true);
    bridge.dark = false;
    bridge.emitDarkChanged();
    expect(dark.value).toBe(false);
    resetStore();
    expect(dark.value).toBe(false);
  });
});

describe("只读形态（快照 get_state 的 readOnly）", () => {
  test("拿快照前 false；get_state 带 readOnly:true 落视图并派生 sessionReadOnly；换绑归零，resetStore 归位", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    // 拿快照前 readOnly 未知：视图 false（与 cwd 空串同款）
    expect(viewFor(SESSION)!.readOnly).toBe(false);
    expect(sessionReadOnly.value).toBe(false);
    respond(bridge, "get_state", { ...STATE_DATA, readOnly: true, cwd: "/tmp/workdir" });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    expect(viewFor(SESSION)!.readOnly).toBe(true);
    expect(sessionReadOnly.value).toBe(true);
    // cwd 同在快照里落视图
    expect(viewFor(SESSION)!.cwd).toBe("/tmp/workdir");

    // 换绑：bindBridge 先走 unbind 并把视图的 readOnly/cwd 归零——形态不留在
    // 上一座桥上，等新快照再定
    const next = new FakeSessionBridge(SESSION);
    bindBridge(next);
    expect(sessionReadOnly.value).toBe(false);
    expect(viewFor(SESSION)!.cwd).toBe("");

    respond(next, "get_state", { ...STATE_DATA, readOnly: true });
    respond(next, "get_entries", { entries: [], leafId: null });
    await tick();
    expect(sessionReadOnly.value).toBe(true);
    resetStore();
    expect(sessionReadOnly.value).toBe(false);
  });

  test("只读不发自动请求、不写标题：快照后的预取与 renameSession 短路；快照前的模型目录预取照发但不落 error 态", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, readOnly: true });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const types = bridge.sent.map((line) => JSON.parse(line).type as string);
    expect(types.filter((type) => type === "get_state" || type === "get_entries")).toHaveLength(2);
    // 快照落定后的预取一律不发（预取闸读视图的 readOnly）
    for (const prefetch of [
      "get_commands",
      "get_available_thinking_levels",
      "_zu/ask/pending",
      "_zu/todos/list",
      "_zu/subagents/list",
      "_zu/tasks/list",
      "_zu/loadout/get",
    ])
      expect(types).not.toContain(prefetch);
    // 模型目录的预取排在绑定（早于快照）：readOnly 未知时照发——镜像回绝的应答
    // 不落 error 态（composer 不渲染，没有读目录的界面）
    expect(types).toContain("get_available_models");
    const catalog = JSON.parse(bridge.sent.find((line) => JSON.parse(line).type === "get_available_models")!);
    bridge.pushLine(JSON.stringify({ id: catalog.id, type: "response", command: "get_available_models", success: false, error: "read-only subagent session" }));
    await tick();
    expect(sessionModels.value[SESSION]?.status).not.toBe("error");
    // 标题：快照的 sessionName 不写桥的 title（页签名归宿主的描述符）
    expect(bridge.titles).toEqual([]);
    // 改名路同样短路（只读页没有改名入口，但页面侧不能留一条能发出去的写命令）
    expect(await renameSession(SESSION, "新名字")).toBe(false);
  });
});

describe("title 上报的等值守卫", () => {
  test("同名不重报：流式期间 views 反复变化，reportTitle 只走一次 IPC", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    // 快照的 sessionName 报一次
    expect(bridge.titles).toEqual(["测试会话"]);
    // 流式事件反复改 views：同名不再报
    bridge.pushLine(JSON.stringify({ type: "agent_start" }));
    bridge.pushLine(JSON.stringify({ type: "message_start", message: { role: "assistant", content: [], timestamp: 1 } }));
    bridge.pushLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } }));
    expect(bridge.titles).toEqual(["测试会话"]);
    // 改名才再报
    bridge.pushLine(JSON.stringify({ type: "extension_ui_request", id: "t1", method: "setTitle", title: "新名字" }));
    expect(bridge.titles).toEqual(["测试会话", "新名字"]);
  });
});

describe("共享 TODO 计划（todos）", () => {
  const PLAN: TodoFile = {
    v: 1,
    todos: [
      { id: "t-1", title: "想清楚", status: "done", origin: "agent", summary: "想完了" },
      { id: "t-2", title: "写计划面板", status: "in_progress", origin: "user", note: "用户备注" },
      { id: "t-3", title: "散件草稿", status: "pending", origin: "user" },
    ],
    groups: [{ id: "g-1", title: "交付", todos: [{ id: "t-4", title: "评审", status: "pending", origin: "agent" }] }],
  };

  /** 装载快照并把 list 的初始应答喂进来 */
  async function bindWithPlan(bridge: FakeSessionBridge, plan: TodoFile = PLAN, enabled = true): Promise<void> {
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    respond(bridge, "_zu/todos/list", { enabled, plan });
    await tick();
  }

  test("装载时 _zu/todos/list 取初始：enabled 与 plan 落投影，当前项与组状态推导", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    // 首答之前投影不存在（enabled unknown，横幅不画）
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    expect(planFor(SESSION)).toBeUndefined();
    respond(bridge, "_zu/todos/list", { enabled: true, plan: PLAN });
    await tick();

    const record = planFor(SESSION)!;
    expect(record.enabled).toBe(true);
    expect(record.plan).toEqual(PLAN);
    // 当前项：进行中的一步优先
    expect(planCurrentItem(record.plan)).toEqual({ title: "写计划面板", active: true });
    // 组状态：有未完成的步骤且无进行中 → pending
    expect(planGroupStatus(record.plan.groups[0]!)).toBe("pending");
  });

  test("enabled:false（todos 扩展被关）也落投影：通道保留，面板仍可编辑", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithPlan(bridge, PLAN, false);
    expect(planFor(SESSION)!.enabled).toBe(false);
    expect(planFor(SESSION)!.plan).toEqual(PLAN);
  });

  test("todo_* 工具结束：result.details.plan 换投影；别的工具的 details 不看", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithPlan(bridge);
    const after = {
      ...PLAN,
      groups: [{ id: "g-1", title: "交付", todos: [{ ...PLAN.groups[0]!.todos[0]!, status: "done" as const, verification: "看过" }] }],
    };
    bridge.pushLine(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "tc-todo",
        toolName: "todo_update",
        result: { content: [{ type: "text", text: "[x] t-4 评审" }], details: { plan: after } },
        isError: false,
        durationMs: 1,
      }),
    );
    expect(planFor(SESSION)!.plan.groups[0]!.todos[0]!.status).toBe("done");
    // 读计划的工具失败（isError）也带现状：投影照换，错误清掉
    bridge.pushLine(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "tc-todo2",
        toolName: "todo_list",
        result: { content: [{ type: "text", text: "boom" }], details: { plan: PLAN, reason: "unknown-id" } },
        isError: true,
        durationMs: 1,
      }),
    );
    expect(planFor(SESSION)!.plan).toEqual(PLAN);
    // 非 todo_* 工具就算带了 plan 形状的 details 也不动投影
    bridge.pushLine(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "tc-read",
        toolName: "read",
        result: { content: [{ type: "text", text: "x" }], details: { plan: after } },
        isError: false,
        durationMs: 1,
      }),
    );
    expect(planFor(SESSION)!.plan).toEqual(PLAN);
  });

  test("writeTodo 应用 op：命令原样上桥，应答的 plan 更新投影（无乐观补丁）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithPlan(bridge);
    const after = {
      ...PLAN,
      groups: [{ id: "g-1", title: "交付", todos: [{ ...PLAN.groups[0]!.todos[0]!, status: "done" as const, verification: "看过" }] }],
    };
    const op = { kind: "update", id: "t-4", status: "done", verification: "看过" } as const;
    const sending = writeTodo(SESSION, op);
    // 发出时尚未更新（应答驱动，不做乐观补丁）
    expect(planFor(SESSION)!.plan).toEqual(PLAN);
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/todos/write");
    if (!line) throw new Error("桥上没有发出过 _zu/todos/write");
    expect(JSON.parse(line)).toMatchObject({ type: "_zu/todos/write", op });
    respond(bridge, "_zu/todos/write", { plan: after });
    expect(await sending).toBe(true);
    expect(planFor(SESSION)!.plan).toEqual(after);
    expect(planErrorOf(SESSION)).toBeUndefined();
  });

  test("writeTodo 失败：error 上的原因码落投影安静展示，计划保持后端现状", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithPlan(bridge);
    const sending = writeTodo(SESSION, { kind: "promote", id: "t-404" });
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/todos/write");
    if (!line) throw new Error("桥上没有发出过 _zu/todos/write");
    bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: "_zu/todos/write", success: false, error: "unknown-id" }));
    expect(await sending).toBe(false);
    expect(planErrorOf(SESSION)).toBe("unknown-id");
    expect(planFor(SESSION)!.plan).toEqual(PLAN);
  });

  test("形状不对的 plan 宁可不投影（不可信输入的纪律）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    respond(bridge, "_zu/todos/list", { enabled: true, plan: { v: 2, todos: [], groups: [] } });
    await tick();
    expect(planFor(SESSION)).toBeUndefined();
  });

  test("条目缺 status/origin 按默认补齐，不整体丢弃", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    respond(bridge, "_zu/todos/list", { enabled: true, plan: { v: 1, todos: [{ id: "t-9", title: "好的" }], groups: [] } });
    await tick();
    expect(planFor(SESSION)!.plan.todos[0]).toEqual({ id: "t-9", title: "好的", status: "pending", origin: "agent" });
  });
});

describe("会话标题（zu.session_title 权威条目）", () => {
  const titleEntry = (id: string, data: unknown, parentId: string | null = null) => ({
    type: "custom",
    id,
    parentId,
    timestamp: "2026-11-30T00:00:00.000Z",
    customType: "zu.session_title",
    data,
  });
  const appendedLine = (entry: Record<string, unknown>) => JSON.stringify({ type: "entry_appended", entry });

  test("增量权威条目驱动投影与上报", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    expect(bridge.titles).toEqual(["测试会话"]);
    bridge.pushLine(appendedLine(titleEntry("t1", { v: 1, title: "登录超时修复", source: "generated" })));
    expect(viewFor(SESSION)!.name).toBe("登录超时修复");
    expect(bridge.titles).toEqual(["测试会话", "登录超时修复"]);
  });

  test("快照恢复标题：最后一条合法权威条目赢", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(
      bridge,
      [
        titleEntry("t1", { v: 1, title: "首条截断", source: "first_input" }),
        titleEntry("t2", { v: 1, title: "用户改名", source: "custom" }, "t1"),
      ],
      "t2",
    );
    expect(viewFor(SESSION)!.name).toBe("用户改名");
    expect(bridge.titles).toContain("用户改名");
  });

  test("坏形状与空标题不动 name（占位不覆盖真值）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [titleEntry("t1", { v: 1, title: "真标题", source: "custom" })], "t1");
    const before = bridge.titles.length;
    bridge.pushLine(appendedLine(titleEntry("t2", { v: 2, title: "坏版本", source: "custom" }, "t1")));
    bridge.pushLine(appendedLine(titleEntry("t3", { v: 1, title: "   ", source: "custom" }, "t1")));
    bridge.pushLine(appendedLine(titleEntry("t4", { v: 1, title: "x", source: "bogus" }, "t1")));
    expect(viewFor(SESSION)!.name).toBe("真标题");
    expect(bridge.titles.length).toBe(before);
  });

  test("renameSession：命令原样上桥，应答驱动回画（无乐观补丁）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const sending = renameSession(SESSION, "  我的会话  ");
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "set_session_name");
    if (!line) throw new Error("桥上没有发出过 set_session_name");
    expect(JSON.parse(line)).toMatchObject({ type: "set_session_name", name: "我的会话" });
    // 应答前不动投影
    expect(viewFor(SESSION)!.name).toBe("测试会话");
    respond(bridge, "set_session_name", undefined);
    bridge.pushLine(appendedLine(titleEntry("t1", { v: 1, title: "我的会话", source: "custom" })));
    expect(await sending).toBe(true);
    expect(viewFor(SESSION)!.name).toBe("我的会话");
    expect(bridge.titles).toContain("我的会话");
  });

  test("renameSession：空白名页面侧先拒；未绑定会话拒绝", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const sentBefore = bridge.sent.length;
    expect(await renameSession(SESSION, "   ")).toBe(false);
    expect(await renameSession("not-bound", "名字")).toBe(false);
    expect(bridge.sent.length).toBe(sentBefore);
  });

  test("renameSession 失败应答回 false，投影不动", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const sending = renameSession(SESSION, "新名字");
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "set_session_name");
    if (!line) throw new Error("桥上没有发出过 set_session_name");
    bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: "set_session_name", success: false, error: "name is required" }));
    expect(await sending).toBe(false);
    expect(viewFor(SESSION)!.name).toBe("测试会话");
  });
});

describe("子代理名册（_zu/subagents/*）", () => {
  const RUNS: SubagentRun[] = [
    {
      runId: "run-1",
      captainId: SESSION,
      agent: "scout",
      task: "找一下入口",
      status: "running",
      startedAt: 100,
    },
    {
      runId: "run-2",
      captainId: SESSION,
      agent: "worker",
      task: "改文件",
      status: "settled",
      startedAt: 50,
      settledAt: 90,
      verdict: "completed",
      output: "改完了 /x/y.ts",
      collected: true,
    },
  ];

  /** 装载快照并把 list 的初始应答喂进来 */
  async function bindWithRuns(bridge: FakeSessionBridge, runs: unknown[] = RUNS): Promise<void> {
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    respond(bridge, "_zu/subagents/list", { runs });
    await tick();
  }

  test("装载时 _zu/subagents/list 取初始：runs 落投影", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    // 首答之前投影不存在（横幅不画）
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    expect(subagentsFor(SESSION)).toBeUndefined();
    respond(bridge, "_zu/subagents/list", { runs: RUNS });
    await tick();
    expect(subagentsFor(SESSION)!.runs).toEqual(RUNS);
  });

  test("形状不对的清单宁可不投影；坏条目丢掉、好条目保留（不可信输入的纪律）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    // 整体不是数组：不投影
    respond(bridge, "_zu/subagents/list", { runs: "nope" });
    await tick();
    expect(subagentsFor(SESSION)).toBeUndefined();
    // 触发一次重拉（zu.dispatch 条目），坏条目丢、好条目保留
    bridge.pushLine(
      JSON.stringify({
        type: "entry_appended",
        entry: { type: "custom", id: "ce-9", customType: "zu.dispatch", data: {}, timestamp: "2026-11-30T00:00:00.000Z" },
      }),
    );
    await tick();
    respond(bridge, "_zu/subagents/list", {
      runs: [{ runId: "run-x", agent: "scout", task: "t", status: "bogus", startedAt: 1 }, RUNS[0]],
    });
    await tick();
    expect(subagentsFor(SESSION)!.runs).toEqual([RUNS[0]]);
  });

  test("zu.dispatch / zu.delivery 条目经 entry_appended 触发重拉；别的 custom 条目不触发", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithRuns(bridge);
    const listsBefore = bridge.sent.filter((line) => JSON.parse(line).type === "_zu/subagents/list").length;
    const appended = (customType: string, id: string) =>
      bridge.pushLine(
        JSON.stringify({
          type: "entry_appended",
          entry: { type: "custom", id, customType, data: { runId: "run-1" }, timestamp: "2026-11-30T00:00:00.000Z" },
        }),
      );
    appended("zu.session_title", "ce-1"); // 别的条目：不刷新
    expect(bridge.sent.filter((line) => JSON.parse(line).type === "_zu/subagents/list").length).toBe(listsBefore);
    appended("zu.dispatch", "ce-2");
    expect(bridge.sent.filter((line) => JSON.parse(line).type === "_zu/subagents/list").length).toBe(listsBefore + 1);
    respond(bridge, "_zu/subagents/list", { runs: [...RUNS, { ...RUNS[0], runId: "run-3", agent: "planner" }] });
    await tick();
    expect(subagentsFor(SESSION)!.runs.map((run) => run.runId)).toEqual(["run-1", "run-2", "run-3"]);
    // 名册刷新时序里没有 entry_appended 的 custom 归档线：customEntries 也收着（原样保留）
    expect(customEntries(SESSION, "zu.dispatch")).toHaveLength(1);
  });

  test("abortSubagentRun：命令原样上桥，成功后重拉名册", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithRuns(bridge);
    const sending = abortSubagentRun(SESSION, "run-1");
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/abort");
    if (!line) throw new Error("桥上没有发出过 _zu/subagents/abort");
    expect(JSON.parse(line)).toMatchObject({ type: "_zu/subagents/abort", runId: "run-1" });
    // abort 的应答先到（带终态），随后的 list 重拉把 aborted 回画
    respond(bridge, "_zu/subagents/abort", { runId: "run-1", status: "aborted" });
    await tick();
    respond(bridge, "_zu/subagents/list", { runs: [{ ...RUNS[0], status: "aborted" }, RUNS[1]] });
    expect(await sending).toBe(true);
    expect(subagentsFor(SESSION)!.runs[0]!.status).toBe("aborted");
    expect(subagentsFor(SESSION)!.error).toBeUndefined();
  });

  test("abortSubagentRun 失败：原因上投影安静展示；未绑定的会话拒绝", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithRuns(bridge);
    const sending = abortSubagentRun(SESSION, "run-404");
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/abort");
    if (!line) throw new Error("桥上没有发出过 _zu/subagents/abort");
    bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: "_zu/subagents/abort", success: false, error: "run not found" }));
    expect(await sending).toBe(false);
    expect(subagentsFor(SESSION)!.error).toBe("run not found");
    expect(await abortSubagentRun("not-bound", "run-1")).toBe(false);
  });

  test("abortSubagentRun 带期望世代：execution 上桥；缺省时线上不出现 execution 键（Q45）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithRuns(bridge);
    const abortLines = () => bridge.sent.filter((candidate) => JSON.parse(candidate).type === "_zu/subagents/abort");
    // 带世代：runId 与 execution 一同上线
    const sending = abortSubagentRun(SESSION, "run-1", "exec-1");
    expect(JSON.parse(abortLines()[0]!)).toMatchObject({ type: "_zu/subagents/abort", runId: "run-1", execution: "exec-1" });
    // 应答不带终态（真后端 abort 一个已 started 的运行，status 仍是 running）：页面只重拉
    respond(bridge, "_zu/subagents/abort", { runId: "run-1", status: "running" });
    await tick();
    respond(bridge, "_zu/subagents/list", { runs: [{ ...RUNS[0], status: "aborted" }, RUNS[1]] });
    expect(await sending).toBe(true);
    // 不带世代：键本身不上线（照仓库「可选就不带」的惯例，也兼容不认世代的旧后端）
    const sendingPlain = abortSubagentRun(SESSION, "run-2");
    const plain = JSON.parse(abortLines().at(-1)!);
    expect(plain.runId).toBe("run-2");
    expect(Object.prototype.hasOwnProperty.call(plain, "execution")).toBe(false);
    respond(bridge, "_zu/subagents/abort", { runId: "run-2", status: "settled" });
    await tick();
    respond(bridge, "_zu/subagents/list", { runs: RUNS });
    expect(await sendingPlain).toBe(true);
    expect(abortLines()).toHaveLength(2);
  });

  test("abortSubagentRun 在途门：未出结论不重发，结论后放开；resetStore 清门（Q45）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithRuns(bridge);
    const abortLines = () => bridge.sent.filter((candidate) => JSON.parse(candidate).type === "_zu/subagents/abort");
    const first = abortSubagentRun(SESSION, "run-1", "exec-1");
    const second = abortSubagentRun(SESSION, "run-1", "exec-1");
    // 同一行的重复点击：只发一发，第二发当场本地拒掉（不上桥、不走失败行）
    expect(abortLines()).toHaveLength(1);
    expect(await second).toBe(false);
    expect(subagentsFor(SESSION)!.error).toBeUndefined();
    expect(abortInFlight(SESSION, "run-1", "exec-1")).toBe(true);
    // 在途位比的是期望世代：新一代是另一个合法中止目标，没被旧请求锁住
    expect(abortInFlight(SESSION, "run-1", "exec-2")).toBe(false);
    expect(abortInFlight(SESSION, "run-1")).toBe(false);
    expect(subagentAbortPending.value[SESSION]!["run-1"]).toBe("exec-1");
    respond(bridge, "_zu/subagents/abort", { runId: "run-1", status: "running" });
    await tick();
    respond(bridge, "_zu/subagents/list", { runs: [{ ...RUNS[0], status: "aborted" }, RUNS[1]] });
    expect(await first).toBe(true);
    // 结论已下：门放开，同一行能再发一发
    expect(abortInFlight(SESSION, "run-1", "exec-1")).toBe(false);
    const third = abortSubagentRun(SESSION, "run-1", "exec-1");
    expect(abortLines()).toHaveLength(2);
    respond(bridge, "_zu/subagents/abort", { runId: "run-1", status: "aborted" });
    await tick();
    respond(bridge, "_zu/subagents/list", { runs: RUNS });
    expect(await third).toBe(true);
    // resetStore 清门（单测夹具与重绑不留残余在途位）
    void abortSubagentRun(SESSION, "run-2", "exec-2");
    expect(abortInFlight(SESSION, "run-2", "exec-2")).toBe(true);
    resetStore();
    expect(subagentAbortPending.value).toEqual({});
  });

  test("execution 与 stopControl 的形状校验：非空串才收、runId 必须与本行同指，否则能力位整字段丢（Q45）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    const base = { captainId: SESSION, agent: "scout", task: "找一下入口", status: "running", startedAt: 100 };
    const rows = [
      { ...base, runId: "run-blank-exec", execution: "" },
      { ...base, runId: "run-number-exec", execution: 42 },
      { ...base, runId: "run-half", stopControl: { runId: "run-half" } },
      { ...base, runId: "run-empty-exec", stopControl: { runId: "run-empty-exec", execution: "" } },
      { ...base, runId: "run-no-runid", stopControl: { execution: "exec-no-runid" } },
      { ...base, runId: "run-number-runid", stopControl: { runId: 5, execution: "exec-number-runid" } },
      { ...base, runId: "run-not-record", stopControl: "yes" },
      // 错位的能力位：两键齐备但 runId 指向另一条运行（abort 会用这把 runId，收下就等于停错目标）
      { ...base, runId: "run-cross-target", execution: "exec-cross", stopControl: { runId: "run-somebody-else", execution: "exec-cross" } },
      { ...base, runId: "run-good", execution: "exec-good", stopControl: { runId: "run-good", execution: "exec-good" } },
    ];
    await bindWithRuns(bridge, rows);
    const runs = subagentsFor(SESSION)!.runs;
    // 字段形状不对不连累整行：九行都在（宁缺毋错只针对可选字段）
    expect(runs.map((run) => run.runId)).toEqual(rows.map((row) => row.runId));
    const rowOf = (runId: string) => runs.find((run) => run.runId === runId)!;
    // execution：非空串才收
    expect("execution" in rowOf("run-blank-exec")).toBe(false);
    expect("execution" in rowOf("run-number-exec")).toBe(false);
    expect(rowOf("run-good").execution).toBe("exec-good");
    // stopControl：半残的整字段丢（不留键，页面就不会画出按不下去的钮）
    for (const runId of ["run-half", "run-empty-exec", "run-no-runid", "run-number-runid", "run-not-record"]) {
      expect("stopControl" in rowOf(runId)).toBe(false);
    }
    // runId 不同指：能力位丢，但行本身的世代与状态留着（只废钮，不废行）
    const cross = rowOf("run-cross-target");
    expect("stopControl" in cross).toBe(false);
    expect(cross.execution).toBe("exec-cross");
    expect(cross.status).toBe("running");
    expect(rowOf("run-good").stopControl).toEqual({ runId: "run-good", execution: "exec-good" });
  });

  test("dispatchSubagentRun：agent/task trim 后上桥，成功重拉名册；空白拒绝", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithRuns(bridge);
    const sending = dispatchSubagentRun(SESSION, " worker ", "  新任务  ");
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/dispatch");
    if (!line) throw new Error("桥上没有发出过 _zu/subagents/dispatch");
    expect(JSON.parse(line)).toMatchObject({ type: "_zu/subagents/dispatch", agent: "worker", task: "新任务" });
    respond(bridge, "_zu/subagents/dispatch", { run: { ...RUNS[0], runId: "run-9", task: "新任务", status: "queued" } });
    await tick();
    respond(bridge, "_zu/subagents/list", { runs: [RUNS[0], RUNS[1], { ...RUNS[0], runId: "run-9", status: "queued" }] });
    expect(await sending).toBe(true);
    expect(subagentsFor(SESSION)!.runs).toHaveLength(3);
    // 空白 agent / task 页面侧先拒，不上桥
    const sentBefore = bridge.sent.length;
    expect(await dispatchSubagentRun(SESSION, "  ", "任务")).toBe(false);
    expect(await dispatchSubagentRun(SESSION, "worker", "")).toBe(false);
    expect(bridge.sent.length).toBe(sentBefore);
  });

  test("dispatchSubagentRun 失败（未知代理）：原因上投影，名册不动", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithRuns(bridge);
    const sending = dispatchSubagentRun(SESSION, "ghost", "任务");
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/dispatch");
    if (!line) throw new Error("桥上没有发出过 _zu/subagents/dispatch");
    bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: "_zu/subagents/dispatch", success: false, error: "unknown agent: ghost" }));
    expect(await sending).toBe(false);
    expect(subagentsFor(SESSION)!.error).toBe("unknown agent: ghost");
    expect(subagentsFor(SESSION)!.runs).toHaveLength(2);
  });

});

describe("上下文组成（_zu/context/composition）", () => {
  /** 分解应答的最小夹具（store 只关心 enabled/revision，其余字段面板测试覆盖） */
  function composition(revision: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      enabled: true,
      revision,
      phase: "draft-preview",
      measuredAt: 1764200000000,
      tokenMethod: "estimated",
      model: { providerId: "anthropic", modelId: "claude-x", contextWindow: 200000 },
      estimatedTokens: 20000,
      providerInputTokens: null,
      providerContextTokens: null,
      freeTokens: 180000,
      categories: [],
      coarse: [],
      cache: { hitRate: null, read: 0, write: 0, input: 0 },
      ...overrides,
    };
  }

  function compositionRequests(bridge: FakeSessionBridge): number {
    return bridge.sent.map((line) => JSON.parse(line).type).filter((type) => type === "_zu/context/composition").length;
  }

  /** 绑定并打开面板（首发拉取在途），回首答 revision 1 */
  async function opened(bridge: FakeSessionBridge): Promise<void> {
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    setContextCompositionOpen(SESSION, true);
    respond(bridge, "_zu/context/composition", composition(1));
    await tick();
  }

  test("打开拉一次，应答落投影；关闭后 wire 事件不再拉", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await opened(bridge);
    expect(compositionRequests(bridge)).toBe(1);
    expect(contextCompositionFor(SESSION)?.enabled).toBe(true);
    expect(contextCompositionFor(SESSION)?.data?.revision).toBe(1);
    // 打开期间：agent_settled 是变更信号，再拉一次
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    expect(compositionRequests(bridge)).toBe(2);
    respond(bridge, "_zu/context/composition", composition(2));
    await tick();
    expect(contextCompositionFor(SESSION)?.data?.revision).toBe(2);
    // 关闭停拉：后续事件不再发请求
    setContextCompositionOpen(SESSION, false);
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    expect(compositionRequests(bridge)).toBe(2);
  });

  test("revision 丢弃：晚到的旧修订不覆盖新投影", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await opened(bridge);
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    respond(bridge, "_zu/context/composition", composition(5));
    await tick();
    expect(contextCompositionFor(SESSION)?.data?.revision).toBe(5);
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    respond(bridge, "_zu/context/composition", composition(4));
    await tick();
    expect(contextCompositionFor(SESSION)?.data?.revision).toBe(5);
  });

  test("单在途 + 合并：在途期间的事件不并发轰后端，应答后补拉一次", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    setContextCompositionOpen(SESSION, true);
    expect(compositionRequests(bridge)).toBe(1);
    // 首答未到：连发变更信号只记脏，不另发请求
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    expect(compositionRequests(bridge)).toBe(1);
    respond(bridge, "_zu/context/composition", composition(1));
    await tick();
    // 脏位结算：补拉一次（合并成一次，不是两次）
    expect(compositionRequests(bridge)).toBe(2);
  });

  test("enabled:false / 失败 → 空态；关闭后在途应答不落投影", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await opened(bridge);
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    respond(bridge, "_zu/context/composition", composition(2, { enabled: false }));
    await tick();
    expect(contextCompositionFor(SESSION)?.enabled).toBe(false);
    expect(contextCompositionFor(SESSION)?.data).toBeUndefined();
    // 传输失败（success:false）也是空态
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/context/composition")!;
    bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: "_zu/context/composition", success: false, error: "boom" }));
    await tick();
    expect(contextCompositionFor(SESSION)?.enabled).toBe(false);
    // 开着时中途关掉：在途应答不再落投影
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    setContextCompositionOpen(SESSION, false);
    respond(bridge, "_zu/context/composition", composition(9));
    await tick();
    expect(contextCompositionFor(SESSION)?.enabled).toBe(false);
    expect(sessionContextComposition.value[SESSION]?.data).toBeUndefined();
  });

  test("换模型应答是变更信号：面板开着即重拉（pi 无独立 model_change wire 事件）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await opened(bridge);
    const choosing = chooseSessionModel(SESSION, "anthropic", "claude-y");
    respond(bridge, "set_model", { ...STATE_DATA.model, id: "claude-y" });
    expect(await choosing).toBe(true);
    await tick();
    expect(compositionRequests(bridge)).toBe(2);
  });

  test("只读镜像不预取；resetStore 清投影与打开位", async () => {
    const mirror = new FakeSessionBridge(SESSION);
    bindBridge(mirror);
    respond(mirror, "get_state", { ...STATE_DATA, readOnly: true });
    respond(mirror, "get_entries", { entries: [], leafId: null });
    await tick();
    setContextCompositionOpen(SESSION, true);
    expect(compositionRequests(mirror)).toBe(0);
    resetStore();
    expect(sessionContextComposition.value).toEqual({});
    const bridge = new FakeSessionBridge(SESSION);
    await opened(bridge);
    expect(contextCompositionFor(SESSION)?.enabled).toBe(true);
    resetStore();
    expect(sessionContextComposition.value).toEqual({});
  });
});

describe("quotes-only 三道门", () => {
  const QUOTES: SelectionCommentItem[] = [{ id: "sel:1", messageId: "m1", text: "被选原文", comment: "这里要改" }];
  const sentOf = (bridge: FakeSessionBridge) => bridge.sent.map((line) => JSON.parse(line));

  test("send quotes-only：prompt 尾块非空，乐观行带 quotes、正文空；三者全空仍拒发", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    send("", [], QUOTES);
    const prompts = sentOf(bridge).filter((m) => m.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toContain("# userselect:");
    expect(prompts[0].message).toContain("被选原文");
    const rows = viewFor(SESSION)!.transcript.entries.filter((row) => row.kind === "user");
    expect(rows.at(-1)).toMatchObject({ text: "", quotes: [{ text: "被选原文", comment: "这里要改" }] });
    send("", [], []);
    expect(sentOf(bridge).filter((m) => m.type === "prompt").length).toBe(1);
  });

  test("运行中：queueMessage quotes-only 入暂存；steerMessage quotes-only 走引导道（wire 非空可认领）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    bridge.pushLine(JSON.stringify({ type: "agent_start" }));
    queueMessage("", [], QUOTES);
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "", steer: false });
    expect(stagingFor(SESSION).entries[0].quotes).toHaveLength(1);
    steerMessage("", [], QUOTES);
    const steers = sentOf(bridge).filter((m) => m.type === "steer");
    expect(steers.length).toBe(1);
    expect(steers[0].message).toContain("# userselect:");
    expect(stagingFor(SESSION).entries[1]).toMatchObject({ text: "", steer: true });
    expect(stagingFor(SESSION).entries[1].wire).toContain("# userselect:");
  });

  test("运行中：interruptMessage quotes-only 经 _zu/interrupt 带尾块", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    bridge.pushLine(JSON.stringify({ type: "agent_start" }));
    interruptMessage("", [], QUOTES);
    const interrupts = sentOf(bridge).filter((m) => m.type === "_zu/interrupt");
    expect(interrupts.length).toBe(1);
    expect(interrupts[0].message).toContain("# userselect:");
    expect(interrupts[0].message).toContain("被选原文");
  });

  test("toggleEntrySteer：排队→引导经 wire（批注尾块不丢）；quotes-only 亦可转", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    bridge.pushLine(JSON.stringify({ type: "agent_start" }));
    queueMessage("可见正文", [], QUOTES);
    const first = stagingFor(SESSION).entries[0]!.id;
    toggleEntrySteer(first);
    const steers = sentOf(bridge).filter((m) => m.type === "steer");
    expect(steers.length).toBe(1);
    expect(steers[0].message).toContain("可见正文");
    expect(steers[0].message).toContain("# userselect:");
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ steer: true });
    expect(stagingFor(SESSION).entries[0].wire).toContain("# userselect:");

    queueMessage("", [], QUOTES);
    const second = stagingFor(SESSION).entries[1]!.id;
    toggleEntrySteer(second);
    expect(stagingFor(SESSION).entries[1]).toMatchObject({ steer: true });
    const steers2 = sentOf(bridge).filter((m) => m.type === "steer");
    expect(steers2.length).toBe(2);
    expect(steers2[1].message).toContain("# userselect:");
  });
});

/** 系统通知内联回复：宿主把回复文本经桥递回来源页，store 当作当前会话的
 * 用户消息发送（与 composer 发送同路）；只读镜像与空/空白文本忽略 */
describe("系统通知内联回复", () => {
  const promptsOf = (bridge: FakeSessionBridge) =>
    bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "prompt");

  test("回复文本经 send → prompt（与 composer 同路，先落乐观行）；空白与只读镜像忽略；退订后不再发送", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);

    bridge.emitNotificationReply("  继续  ");
    const prompts = promptsOf(bridge);
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toBe("继续");
    expect(viewFor(SESSION)!.streaming).toBe(true);
    expect(viewFor(SESSION)!.sessionState).toBe("streaming");
    const rows = viewFor(SESSION)!.transcript.entries.filter((row) => row.kind === "user");
    expect(rows.at(-1)).toMatchObject({ kind: "user", text: "继续" });
    expect((rows.at(-1) as { id?: string }).id).toMatch(/^pending:/);

    // 空 / 纯空白文本忽略
    bridge.emitNotificationReply("");
    bridge.emitNotificationReply("   \n\t ");
    expect(promptsOf(bridge).length).toBe(1);

    // 退订后不再发送
    unbind();
    bridge.emitNotificationReply("退了");
    expect(promptsOf(bridge).length).toBe(1);

    // 只读镜像页忽略（不提交用户消息）
    const mirror = new FakeSessionBridge(SESSION);
    bindBridge(mirror);
    respond(mirror, "get_state", { ...STATE_DATA, readOnly: true });
    respond(mirror, "get_entries", { entries: [], leafId: null });
    await tick();
    expect(viewFor(SESSION)!.readOnly).toBe(true);
    mirror.emitNotificationReply("镜像不能发");
    expect(promptsOf(mirror).length).toBe(0);
  });
});

/** ask 跳转的 store 投影（issue_14）：桥信号 → 信号根，滚动归 UI（AskCard），
 * 这里只断言投影与退订纪律（跨 sheet 注意力 toast 已归宿主窗口级层） */
describe("ask 跳转（issue_14）", () => {
  test("宿主的 jumpToPending 通知到达 → 本地跳转意图（事件不是属性，没有基准）；退订后不再跟随", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    expect(askJumpSeq.value).toBe(0);
    bridge.emitAskJump();
    expect(askJumpSeq.value).toBe(1);
    bridge.emitAskJump();
    expect(askJumpSeq.value).toBe(2);
    unbind();
    bridge.emitAskJump();
    expect(askJumpSeq.value).toBe(2); // 退订后不再跟随
  });

  test("pendingAnswerCount：待答提问 + 挂起界面请求，与 waitingUser 谓词同源", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    expect(pendingAnswerCount(SESSION)).toBe(0);
    // ask 公告挂卡
    bridge.pushLine(JSON.stringify({
      type: "entry_appended",
      entry: {
        type: "custom", id: "ask-c1", parentId: null, timestamp: "2026-11-30T00:00:01.000Z",
        customType: "zu.ask",
        data: { toolCallId: "tc-c1", args: { questions: [{ question: "?", header: "h", multiSelect: false, options: [{ label: "a", description: "d" }] }] } },
      },
    }));
    expect(pendingAnswerCount(SESSION)).toBe(1);
    expect(viewFor(SESSION)!.sessionState).toBe("waiting_user");
    // elicitation 请求叠加
    bridge.pushLine(JSON.stringify({ type: "extension_ui_request", id: "ui-c1", method: "confirm", title: "确认？" }));
    expect(pendingAnswerCount(SESSION)).toBe(2);
    // 别的会话的请求不算进来
    expect(pendingAnswerCount("other")).toBe(0);
    // 应答 elicitation → 回落 1；收据退休 ask → 归零回 ready
    answerSelect("ui-c1", "x");
    expect(pendingAnswerCount(SESSION)).toBe(1);
    bridge.pushLine(JSON.stringify({
      type: "entry_appended",
      entry: {
        type: "custom", id: "ask-r1", parentId: null, timestamp: "2026-11-30T00:00:02.000Z",
        customType: "zu.ask.answer",
        data: { toolCallId: "tc-c1", response: { action: "cancel" } },
      },
    }));
    expect(pendingAnswerCount(SESSION)).toBe(0);
    expect(viewFor(SESSION)!.sessionState).toBe("ready");
  });
});

describe("compact 命令与压缩进行中态（issue_10）", () => {
  /** 回注一条失败应答给 bridge 上最近发出的指定命令 */
  function respondFailure(bridge: FakeSessionBridge, commandType: string, error: string): void {
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
    if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
    const command = JSON.parse(line);
    bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: false, error }));
  }

  const COMPACTION_RESULT = { summary: "摘要", firstKeptEntryId: "e1", tokensBefore: 90000 };

  test("compactSession 透传 customInstructions；裸调用不带字段（Pi TUI parity）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const withInstructions = compactSession(SESSION, "重点保留接口约定");
    const sent = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "compact");
    expect(sent.length).toBe(1);
    expect(sent[0].customInstructions).toBe("重点保留接口约定");
    respond(bridge, "compact", COMPACTION_RESULT);
    await withInstructions;
    // 裸 /compact：信纸不带 customInstructions 键（现状不变）
    const bare = compactSession(SESSION);
    const sentAgain = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "compact");
    expect(sentAgain.length).toBe(2);
    expect("customInstructions" in sentAgain[1]).toBe(false);
    respond(bridge, "compact", COMPACTION_RESULT);
    await bare;
    expect(viewFor(SESSION)!.error).toBeUndefined();
  });

  test("SDK 拒绝照实落 view.error（error note 机制不变），不夹带排队语义", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    const rejecting = compactSession(SESSION);
    respondFailure(bridge, "compact", "Compaction failed: Nothing to compact (session too small)");
    await rejecting;
    expect(viewFor(SESSION)!.error).toContain("Nothing to compact");
    // 拒绝不改转录、不进 prompt/队列
    expect(viewFor(SESSION)!.transcript.entries.length).toBe(0);
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "prompt")).toBe(false);
  });

  test("compaction_start 置位 compacting；compaction_end 清（成功/中止都清）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    expect(viewFor(SESSION)!.compacting).toBe(false);
    bridge.pushLine(JSON.stringify({ type: "compaction_start", reason: "manual" }));
    expect(viewFor(SESSION)!.compacting).toBe(true);
    bridge.pushLine(JSON.stringify({ type: "compaction_end", reason: "manual", result: COMPACTION_RESULT, aborted: false, willRetry: false }));
    expect(viewFor(SESSION)!.compacting).toBe(false);
    // 中止/失败的 end 同样清（SDK 两条路都发 end）
    bridge.pushLine(JSON.stringify({ type: "compaction_start", reason: "threshold" }));
    expect(viewFor(SESSION)!.compacting).toBe(true);
    bridge.pushLine(JSON.stringify({ type: "compaction_end", reason: "threshold", result: undefined, aborted: true, willRetry: false }));
    expect(viewFor(SESSION)!.compacting).toBe(false);
  });

  test("boundary-draft 路径：compaction 条目到达清 compacting（双清幂等），摘要行带来源标识", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    bridge.pushLine(JSON.stringify({ type: "compaction_start", reason: "threshold" }));
    expect(viewFor(SESSION)!.compacting).toBe(true);
    bridge.pushLine(JSON.stringify({
      type: "entry_appended",
      entry: { id: "cp1", parentId: null, type: "compaction", summary: "摘要", firstKeptEntryId: "e0", tokensBefore: 90000 },
    }));
    expect(viewFor(SESSION)!.compacting).toBe(false);
    const notes = viewFor(SESSION)!.transcript.entries.filter((row) => row.kind === "note");
    expect(notes.length).toBe(1);
    expect((notes[0] as { source?: string }).source).toBe("compaction");
    // 晚到的 compaction_end 双清幂等
    bridge.pushLine(JSON.stringify({ type: "compaction_end", reason: "threshold", result: COMPACTION_RESULT, aborted: false, willRetry: false }));
    expect(viewFor(SESSION)!.compacting).toBe(false);
  });

  test("get_state 的 isCompacting 种初值：压缩途中重载仍有进行中态，end 清", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, isCompacting: true });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    expect(viewFor(SESSION)!.compacting).toBe(true);
    bridge.pushLine(JSON.stringify({ type: "compaction_end", reason: "manual", result: COMPACTION_RESULT, aborted: false, willRetry: false }));
    expect(viewFor(SESSION)!.compacting).toBe(false);
  });
});

/** 交付批的 message_end 线（与 pi sendMessage 落盘同形：role=custom + details.runs） */
function deliveryLine(runIds: string[]): string {
  return JSON.stringify({
    type: "message_end",
    message: {
      role: "custom",
      customType: "zu.subagent.completion",
      content: [{ type: "text", text: "Subagent results:" }],
      details: { runs: runIds },
      display: true,
      timestamp: 123,
    },
  });
}

describe("子代理交付收敛（zu.subagent.completion）", () => {
  const PENDING: SubagentRun[] = [
    { runId: "run-a", captainId: SESSION, agent: "worker", task: "t-a", status: "settled", startedAt: 10, output: "done-a" },
    { runId: "run-b", captainId: SESSION, agent: "scout", task: "t-b", status: "settled", startedAt: 20, collected: true },
  ];

  async function bindWithRuns(bridge: FakeSessionBridge): Promise<void> {
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    respond(bridge, "_zu/subagents/list", { runs: PENDING });
    await tick();
  }

  test("交付批 message_end：乐观置 collected（暂存卡即刻退场）＋一拍后权威重拉", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithRuns(bridge);
    // 待交付投影只含未 collected 的终态行
    expect(subagentStagingRuns(SESSION).map((run) => run.runId)).toEqual(["run-a"]);
    const listsBefore = bridge.sent.filter((line) => JSON.parse(line).type === "_zu/subagents/list").length;
    // 风琴槽指着结果节：退场即清 null（不留幽灵开合位）
    setOpenSection(SESSION, "subagent-results");
    bridge.pushLine(deliveryLine(["run-a"]));
    // 乐观：message_end 一到，run-a 置 collected（暂存卡退场），run-b 不动
    expect(subagentStagingRuns(SESSION)).toEqual([]);
    expect(composerFor(SESSION).openSection).toBeNull();
    expect(subagentsFor(SESSION)!.runs.find((run) => run.runId === "run-a")!.collected).toBe(true);
    expect(subagentsFor(SESSION)!.runs.find((run) => run.runId === "run-b")!.collected).toBe(true);
    // 同一拍只安排一次重拉；后端权威同值，状态稳定
    await tick();
    expect(bridge.sent.filter((line) => JSON.parse(line).type === "_zu/subagents/list").length).toBe(listsBefore + 1);
    respond(bridge, "_zu/subagents/list", { runs: PENDING.map((run) => ({ ...run, collected: true })) });
    await tick();
    expect(subagentsFor(SESSION)!.runs.every((run) => run.collected)).toBe(true);
  });

  test("权威重拉收干净同一批也不留幽灵开合位：结果节退场即清 openSection", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithRuns(bridge);
    expect(subagentStagingRuns(SESSION).map((run) => run.runId)).toEqual(["run-a"]);
    setOpenSection(SESSION, "subagent-results");
    // 没有交付 message_end 的那条路（dispatch(wait:true) 抢先认领）：zu.delivery
    // 条目到达触发名册重拉，后端权威说整批已 collected
    bridge.pushLine(
      JSON.stringify({
        type: "entry_appended",
        entry: { id: "delivery-1", type: "custom", customType: "zu.delivery", content: [], timestamp: 1 },
      }),
    );
    await tick();
    respond(bridge, "_zu/subagents/list", { runs: PENDING.map((run) => ({ ...run, collected: true })) });
    await tick();
    expect(subagentStagingRuns(SESSION)).toEqual([]);
    expect(composerFor(SESSION).openSection).toBeNull();
  });

  test("deliveredSubagentRuns 只认交付 message_end（别的 type/customType/形状给 undefined）", () => {
    const custom = (details: unknown, customType = "zu.subagent.completion") => ({
      type: "message_end",
      message: { role: "custom", customType, details },
    });
    expect(deliveredSubagentRuns({ type: "agent_start" } as never)).toBeUndefined();
    expect(deliveredSubagentRuns(custom(undefined) as never)).toBeUndefined();
    expect(deliveredSubagentRuns(custom({ runs: "nope" }) as never)).toBeUndefined();
    expect(deliveredSubagentRuns(custom({ runs: ["run-a"] }, "zu.ask") as never)).toBeUndefined();
    expect(deliveredSubagentRuns(custom({ runs: ["run-a", "run-b"] }) as never)).toEqual(["run-a", "run-b"]);
  });

  test("unbind 撤下未到点的重拉：换绑后旧会话的计时器不在新桥上发名册请求", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bindWithRuns(bridge);
    // 交付 message_end 一到即乐观置 collected；权威重拉排在一拍之后
    bridge.pushLine(deliveryLine(["run-a"]));
    expect(subagentsFor(SESSION)!.runs.every((run) => run.collected)).toBe(true);
    // 那一拍到来之前桥被拆下（换绑/卸载）
    unbind();
    // 换绑另一场会话：旧计时器若还活着，会在这座新桥上发 _zu/subagents/list
    const OTHER = "99999999-8888-7777-6666-555555555555";
    const next = new FakeSessionBridge(OTHER);
    bindBridge(next);
    await tick();
    await tick();
    // 新桥上只有启动序列的四连发；快照未应答，装载期的名册预取还没轮到
    expect(next.sent.map((line) => JSON.parse(line).type)).toEqual([
      "get_available_models",
      "_zu/providers/list",
      "get_state",
      "get_entries",
    ]);
  });
});

describe("引导对账的已知边角：同文多条（reconcileSteer 按全文认领）", () => {
  test("两条同文引导、后端注入最老一条：退休错位（留下的是已注入的较早那条），但行数与退场时机不变、话不丢", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    bridge.pushLine(JSON.stringify({ type: "agent_start" })); // 进入 streaming：引导落暂存
    steerMessage("同一段话");
    steerMessage("同一段话");
    expect(stagingFor(SESSION).entries.map((entry) => entry.steerAck)).toEqual([false, false]);
    // 后端两条都收录
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["同一段话", "同一段话"], followUp: [] }));
    expect(stagingFor(SESSION).entries.map((entry) => entry.steerAck)).toEqual([true, true]);

    // 后端注入最老一条：队列里剩的是较新那条，但对账按暂存序认领——留下的
    // 是较早（已注入）的那条，退休的是较晚（仍在队列）的那条。只换身份
    const [older, newer] = stagingFor(SESSION).entries;
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["同一段话"], followUp: [] }));
    expect(stagingFor(SESSION).entries.map((entry) => entry.id)).toEqual([older.id]);
    expect(newer.id).not.toBe(older.id);
    // 行数仍与后端队列一致（一条待注入）；已注入的话本体经消息条目落转录，
    // 不依赖暂存行的去留——话不丢
    bridge.pushLine(
      JSON.stringify({ type: "entry_appended", entry: messageEntry("user", "同一段话", null) }),
    );
    expect(transcriptRows(viewFor(SESSION)!.transcript).filter((row) => row.kind === "user")).toHaveLength(1);
    expect(stagingFor(SESSION).entries).toHaveLength(1);

    // 较新那条也被注入：队列清空，留下的行随即退休——退场时机与对齐无误时相同
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });
});

describe("skill 乐观行（§6：认领前后显示一致）", () => {
  const SKILL_COMMANDS = [
    {
      name: "scripted",
      description: "演示命令",
      source: "prompt",
      sourceInfo: { path: "inline:scripted", source: "inline", scope: "temporary", origin: "top-level" },
    },
    {
      name: "skill:review",
      description: "代码评审技能",
      source: "skill",
      sourceInfo: { path: "/home/x/.pi/skills/review/SKILL.md", source: "local", scope: "project", origin: "top-level" },
    },
  ];
  const EXPANDED = `<skill name="review" location="/home/x/.pi/skills/review/SKILL.md">\nReferences are relative to /home/x/.pi/skills/review.\n\n先读 src/，再按步骤检查。\n</skill>\n\n修复登录页`;

  async function boundWithCommands(bridge: FakeSessionBridge, commands: unknown[] = SKILL_COMMANDS): Promise<void> {
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    respond(bridge, "get_commands", { commands });
    await tick();
  }

  test("已知技能：乐观行 text 是参数、invocation 只有 name/args；线上 prompt 仍是原文", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await boundWithCommands(bridge);
    send("/skill:review 修复登录页");
    const rows = transcriptRows(viewFor(SESSION)!.transcript);
    expect(rows.length).toBe(1);
    const row = rows[0] as { kind: string; text: string; invocation?: { name: string; args: string } };
    expect(row.text).toBe("修复登录页");
    expect(row.invocation).toEqual({ name: "review", args: "修复登录页" });
    // 线上不掺假：SDK 要拿到原样命令才能展开
    const prompt = JSON.parse(bridge.sent.findLast((line) => JSON.parse(line).type === "prompt")!);
    expect(prompt.message).toBe("/skill:review 修复登录页");
  });

  test("已知技能无参数：乐观行 text 空串但 invocation 在", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await boundWithCommands(bridge);
    send("/skill:review");
    const row = transcriptRows(viewFor(SESSION)!.transcript)[0] as { text: string; invocation?: { name: string; args: string } };
    expect(row.text).toBe("");
    expect(row.invocation).toEqual({ name: "review", args: "" });
  });

  test("清单里没有的技能名：乐观行按普通文本落（SDK 会原样透传）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await boundWithCommands(bridge);
    send("/skill:nope 参数");
    const row = transcriptRows(viewFor(SESSION)!.transcript)[0] as { text: string; invocation?: unknown };
    expect(row.text).toBe("/skill:nope 参数");
    expect(row.invocation).toBeUndefined();
  });

  test("清单缺席（get_commands 没应答）：同一命令也不猜", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge, [], null);
    send("/skill:review 修复登录页");
    const row = transcriptRows(viewFor(SESSION)!.transcript)[0] as { text: string; invocation?: unknown };
    expect(row.text).toBe("/skill:review 修复登录页");
    expect(row.invocation).toBeUndefined();
  });

  test("落盘展开文本认领乐观行：一行、invocation 补齐 body/location", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await boundWithCommands(bridge);
    send("/skill:review 修复登录页");
    bridge.pushLine(JSON.stringify({ type: "message_end", message: { role: "user", content: EXPANDED, timestamp: 1000 } }));
    const rows = transcriptRows(viewFor(SESSION)!.transcript);
    expect(rows.length).toBe(1);
    const row = rows[0] as { kind: string; id: string; text: string; invocation?: Record<string, string>; pi?: { settled?: boolean } };
    expect(row.id).toBe("user:1000");
    expect(row.pi?.settled).toBe(true);
    expect(row.text).toBe("修复登录页");
    expect(row.invocation).toEqual({
      name: "review",
      args: "修复登录页",
      body: "先读 src/，再按步骤检查。",
      location: "/home/x/.pi/skills/review/SKILL.md",
    });
  });
});

/**
 * 转录归约的单测：快照重放与当前分支、事件定稿（message_end 即定稿）、
 * 乐观行认领、重载合并、工具卡、entry_appended 的幂等确认。
 * 夹具按真实协议造：常规消息（user / assistant / toolResult）落盘**不发**
 * entry_appended（对照 Pi SDK 1.5.0 源码核实），只有特殊条目才发。
 */
import { describe, expect, test } from "bun:test";
import type { JsonAgentSessionEvent } from "@steer/pi-contracts";
import {
  branchPath,
  emptyTranscript,
  entryText,
  isPendingId,
  mergeSnapshot,
  reduceEntry,
  reduceEvent,
  transcriptRows,
  visibleBranch,
  type Entry,
  type ModelChangeEntry,
  type NoteEntry,
  type SessionEntry,
  type ToolEntry,
  type TranscriptState,
  type UserEntry,
} from "./transcript";

// --- 线上夹具 ----------------------------------------------------------------

let seq = 0;
function entryId(): string {
  seq += 1;
  return `e${seq}`;
}

// 消息 timestamp（毫秒）是实时行与快照行对齐的身份钥匙：夹具每条消息给唯一
// 值，模拟 Pi 的 Date.now()（同一毫秒的碰撞是规范 id 的已知风险，见测试注释）。
let tsSeq = 1764200000000;
function nextTs(): number {
  tsSeq += 1000;
  return tsSeq;
}

function userEntry(text: string, parentId: string | null, messageOverrides: Record<string, unknown> = {}): SessionEntry {
  return {
    type: "message",
    id: entryId(),
    parentId,
    timestamp: "2026-11-27T00:00:00.000Z",
    message: { role: "user", content: text, timestamp: nextTs(), ...messageOverrides },
  } as unknown as SessionEntry;
}

const USAGE = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantEntry(
  parentId: string | null,
  content: Array<Record<string, unknown>>,
  messageOverrides: Record<string, unknown> = {},
): SessionEntry {
  return {
    type: "message",
    id: entryId(),
    parentId,
    timestamp: "2026-11-27T00:00:01.000Z",
    message: {
      role: "assistant",
      content,
      provider: "anthropic",
      model: "claude-x",
      usage: USAGE,
      stopReason: "stop",
      timestamp: nextTs(),
      ...messageOverrides,
    },
  } as unknown as SessionEntry;
}

function toolResultEntry(parentId: string | null, toolCallId: string, output: string, isError = false): SessionEntry {
  return {
    type: "message",
    id: entryId(),
    parentId,
    timestamp: "2026-11-27T00:00:02.000Z",
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "read",
      content: [{ type: "text", text: output }],
      isError,
      timestamp: nextTs(),
    },
  } as unknown as SessionEntry;
}

function text(delta: string, contentIndex = 0): JsonAgentSessionEvent {
  return { type: "message_update", usage: USAGE, assistantMessageEvent: { type: "text_delta", contentIndex, delta } };
}

function thought(delta: string, contentIndex = 0): JsonAgentSessionEvent {
  return { type: "message_update", usage: USAGE, assistantMessageEvent: { type: "thinking_delta", contentIndex, delta } };
}

const ASSISTANT_MESSAGE = {
  role: "assistant",
  content: [{ type: "text", text: "你好" }],
  provider: "anthropic",
  model: "claude-x",
  usage: USAGE,
  stopReason: "stop",
  timestamp: 1,
};

function assistantMessage(content: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...ASSISTANT_MESSAGE, content, ...overrides };
}

/** 消息的规范行 id（与 transcript.ts 的推导同一式）：user:<timestamp> / assistant:<timestamp> */
function rowIdOf(message: { role?: string; timestamp?: number }): string {
  return `${message.role}:${message.timestamp}`;
}

/** 条目里的消息（快照条目的 message 字段；测试夹具都是 message 条目） */
function messageOf(entry: SessionEntry): { role?: string; timestamp?: number; content?: unknown } {
  return (entry as unknown as { message: { role?: string; timestamp?: number; content?: unknown } }).message;
}

function rowsOf(state: TranscriptState): Entry[] {
  return transcriptRows(state);
}

// --- 快照与当前分支 ----------------------------------------------------------

describe("快照与当前分支", () => {
  test("branchPath 从 leafId 走根路径", () => {
    const root = userEntry("第一条", null);
    const child = assistantEntry(root.id, [{ type: "text", text: "答复" }]);
    const fork = userEntry("岔路", root.id);
    const entries = [root, child, fork];
    expect(branchPath(entries, child.id).map((e) => e.id)).toEqual([root.id, child.id]);
    expect(branchPath(entries, root.id).map((e) => e.id)).toEqual([root.id]);
    expect(branchPath(entries, null)).toEqual([]);
  });

  test("visibleBranch 在压缩处截断：压缩条目 + 保留段 + 其后全部", () => {
    const e1 = userEntry("旧消息", null);
    const e2 = assistantEntry(e1.id, [{ type: "text", text: "旧答复" }]);
    const kept = userEntry("保留的消息", e2.id);
    const compaction: SessionEntry = {
      type: "compaction",
      id: entryId(),
      parentId: kept.id,
      timestamp: "2026-11-27T00:00:03.000Z",
      summary: "摘要",
      firstKeptEntryId: kept.id,
      tokensBefore: 100,
    };
    const after = assistantEntry(compaction.id, [{ type: "text", text: "压缩后的答复" }]);
    const entries = [e1, e2, kept, compaction, after];
    const visible = visibleBranch(entries, after.id);
    expect(visible.map((e) => e.id)).toEqual([compaction.id, kept.id, after.id]);
  });

  test("compaction 条目成带来源标识的 note 行；branch_summary 仍是普通通知（issue_10）", () => {
    const compaction = {
      type: "compaction",
      id: entryId(),
      parentId: null,
      timestamp: "2026-11-27T00:00:03.000Z",
      summary: "压缩出的摘要",
      firstKeptEntryId: "e0",
      tokensBefore: 100,
    } as unknown as SessionEntry;
    const state = reduceEntry(emptyTranscript(), compaction);
    const note = state.entries[0] as NoteEntry;
    expect(note.kind).toBe("note");
    expect(note.id).toBe(compaction.id);
    expect(note.text).toBe("压缩出的摘要");
    expect(note.source).toBe("compaction");
    // 分支摘要不是压缩：普通通知，不带标识
    const branchSummary = { type: "branch_summary", id: entryId(), parentId: null, summary: "分支摘要" } as unknown as SessionEntry;
    const next = reduceEntry(state, branchSummary);
    expect((next.entries[1] as NoteEntry).text).toBe("分支摘要");
    expect((next.entries[1] as NoteEntry).source).toBeUndefined();
  });

  test("entry_appended 的 compaction 同标识；折叠不回归；实时与快照合并不丢标识（issue_10）", () => {
    const e1 = userEntry("旧消息", null);
    const e2 = assistantEntry(e1.id, [{ type: "text", text: "旧答复" }]);
    const kept = userEntry("保留的消息", e2.id);
    const compaction = {
      type: "compaction",
      id: entryId(),
      parentId: kept.id,
      timestamp: "2026-11-27T00:00:03.000Z",
      summary: "压缩出的摘要",
      firstKeptEntryId: kept.id,
      tokensBefore: 100,
    } as unknown as SessionEntry;
    const after = assistantEntry(compaction.id, [{ type: "text", text: "压缩后的答复" }]);
    const branch = visibleBranch([e1, e2, kept, compaction, after], after.id);
    // 实时路径（entry_appended）与快照路径（reduceEntry）同一条归约、同标识
    const live = reduceEvent(emptyTranscript(), { type: "entry_appended", entry: compaction } as JsonAgentSessionEvent);
    expect((live.entries[0] as NoteEntry).source).toBe("compaction");
    let replayed = emptyTranscript();
    for (const entry of branch) replayed = reduceEntry(replayed, entry);
    // 被摘要旧条目折叠不回归：行只剩摘要 note + 保留段 + 其后条目
    expect(replayed.entries.map((row) => row.kind)).toEqual(["note", "user", "assistant"]);
    expect((replayed.entries[0] as NoteEntry).source).toBe("compaction");
    expect((replayed.entries[1] as UserEntry).text).toBe("保留的消息");
    // 合并：实时摘要行与快照摘要行按行 id 幂等，标识不丢、不成双行
    const merged = mergeSnapshot(live, branch);
    const notes = merged.entries.filter((row) => row.kind === "note");
    expect(notes.length).toBe(1);
    expect((notes[0] as NoteEntry).source).toBe("compaction");
  });

  test("快照重放产出 user/assistant/tool 行", () => {
    const ask = userEntry("帮我读文件", null);
    const toolCallId = "toolu_1";
    const reply = assistantEntry(ask.id, [
      { type: "thinking", thinking: "想一下" },
      { type: "text", text: "好的" },
      { type: "toolCall", id: toolCallId, name: "read", arguments: { path: "/a" } },
    ]);
    const result = toolResultEntry(reply.id, toolCallId, "文件内容");
    let state = emptyTranscript();
    for (const row of visibleBranch([ask, reply, result], result.id)) state = reduceEntry(state, row);
    const rows = state.entries;
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant", "tool"]);
    const user = rows[0] as unknown as UserEntry;
    expect(user.text).toBe("帮我读文件");
    // 行 id 从消息推导（user:<timestamp>），条目 id 记在 pi.entryId
    expect(user.id).toBe(rowIdOf(messageOf(ask)));
    expect(user.pi?.entryId).toBe(ask.id);
    expect(user.pi?.settled).toBe(true);
    const assistant = rows[1] as unknown as { kind: "assistant"; text: string; thoughts?: string; pi?: { settled?: boolean; entryId?: string } };
    expect(assistant.text).toBe("好的");
    expect(assistant.thoughts).toBe("想一下");
    expect(assistant.pi?.settled).toBe(true);
    const tool = rows[2] as unknown as ToolEntry;
    expect(tool.toolCallId).toBe(toolCallId);
    expect(tool.output).toBe("文件内容");
    expect(tool.status).toBe("completed");
    expect(tool.name).toBe("read");
  });

  test("同一条目重放两次不重复成行", () => {
    const ask = userEntry("再来一次", null);
    const once = reduceEntry(emptyTranscript(), ask);
    const twice = reduceEntry(once, ask);
    expect(twice.entries.length).toBe(1);
  });

  test("custom_message 与 branch_summary 成 note 行，纯状态条目不成行（model_change 另见「模型切换分隔行」）", () => {
    const note: SessionEntry = {
      type: "custom_message",
      id: entryId(),
      parentId: null,
      timestamp: "2026-11-27T00:00:00.000Z",
      customType: "zu/notice",
      content: "记得喝水",
      display: true,
    } as unknown as SessionEntry;
    const summary: SessionEntry = {
      type: "branch_summary",
      id: entryId(),
      parentId: note.id,
      timestamp: "2026-11-27T00:00:01.000Z",
      fromId: note.id,
      summary: "之前聊过水",
    };
    const hidden: SessionEntry = {
      type: "custom_message",
      id: entryId(),
      parentId: summary.id,
      timestamp: "2026-11-27T00:00:02.000Z",
      customType: "zu/quiet",
      content: "不显示",
      display: false,
    } as unknown as SessionEntry;
    const modelChange: SessionEntry = {
      type: "model_change",
      id: entryId(),
      parentId: hidden.id,
      timestamp: "2026-11-27T00:00:03.000Z",
      provider: "anthropic",
      modelId: "claude-x",
    };
    let state = emptyTranscript();
    for (const row of visibleBranch([note, summary, hidden, modelChange], modelChange.id)) state = reduceEntry(state, row);
    expect(state.entries.map((row) => row.kind)).toEqual(["note", "note"]);
    expect((state.entries[0] as unknown as { kind: "note"; text: string }).text).toBe("记得喝水");
  });

  test("role custom 的 message_end：zu.subagent.completion 成 subagent 横幅行，其余 custom 仍成 note；display:false 与空文本不成行", () => {
    // 完成结果是扩展 sendMessage 的自定义消息：message_start/message_end 到达
    //（对照 agent-session.js 的 _appendCustomMessage），不经 entry_appended
    const message = {
      role: "custom",
      customType: "zu.subagent.completion",
      content: [{ type: "text", text: "Subagent results:\n\n## run-1 · scout · settled" }],
      display: true,
      details: { runs: ["run-1"] },
      timestamp: 1764200123456,
    };
    let state = reduceEvent(emptyTranscript(), { type: "message_end", message } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(1);
    const row = state.entries[0] as unknown as { kind: "subagent"; id: string; text: string; runs?: string[]; pi?: { at?: number; settled?: boolean } };
    expect(row.kind).toBe("subagent");
    expect(row.text).toContain("run-1 · scout · settled");
    expect(row.id).toBe("custom:zu.subagent.completion:1764200123456");
    // 来源运行 id 从 details.runs 搬运；消息 timestamp 进 pi.at
    expect(row.runs).toEqual(["run-1"]);
    expect(row.pi?.at).toBe(1764200123456);
    expect(row.pi?.settled).toBe(true);
    // 同一条消息重复到达（重放）：按 id 幂等
    state = reduceEvent(state, { type: "message_end", message } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(1);
    // 非 subagent 道的 custom 消息保持通知泳道（issue_7 边界）
    const notice = reduceEvent(emptyTranscript(), {
      type: "message_end",
      message: { ...message, customType: "zu/notice", content: [{ type: "text", text: "记得喝水" }] },
    } as JsonAgentSessionEvent);
    expect(notice.entries.length).toBe(1);
    expect(notice.entries[0]?.kind).toBe("note");
    // display:false 与空文本不渲染（快照条目路径同款约定）
    const quiet = reduceEvent(emptyTranscript(), {
      type: "message_end",
      message: { ...message, display: false },
    } as JsonAgentSessionEvent);
    expect(quiet.entries.length).toBe(0);
    const empty = reduceEvent(emptyTranscript(), {
      type: "message_end",
      message: { ...message, content: [] },
    } as JsonAgentSessionEvent);
    expect(empty.entries.length).toBe(0);
  });

  test("无 timestamp 的 custom 消息：兜底 id 推进 seq，两条先后到达都落账、id 不重复", () => {
    // 形状不合规（缺 timestamp）的 custom 消息是另一条防线里的输入：兜底 id 取自
    // seq。只读不写回的话两条会铸出同一个 id，第二条被幂等去重吞掉
    const notice = (text: string) =>
      ({ type: "message_end", message: { role: "custom", customType: "zu/notice", content: [{ type: "text", text }], display: true } }) as unknown as JsonAgentSessionEvent;
    let state = reduceEvent(emptyTranscript(), notice("第一条"));
    state = reduceEvent(state, notice("第二条"));
    const notes = state.entries.filter((row) => row.kind === "note");
    expect(notes.map((row) => (row as unknown as { text: string }).text)).toEqual(["第一条", "第二条"]);
    const ids = notes.map((row) => row.id);
    expect(new Set(ids).size).toBe(2);
    expect(state.seq).toBe(2);
    // 交付横幅泳道同款：两条无 timestamp 的交付各成一行
    const completion = (run: string) =>
      ({
        type: "message_end",
        message: { role: "custom", customType: "zu.subagent.completion", content: [{ type: "text", text: `done ${run}` }], display: true, details: { runs: [run] } },
      }) as unknown as JsonAgentSessionEvent;
    let banners = reduceEvent(emptyTranscript(), completion("run-1"));
    banners = reduceEvent(banners, completion("run-2"));
    expect(banners.entries.filter((row) => row.kind === "subagent").map((row) => row.id)).toEqual([
      "custom:zu.subagent.completion:1",
      "custom:zu.subagent.completion:2",
    ]);
  });

  test("快照 custom_message：zu.subagent.completion 成 subagent 横幅行（带 entryId 与 runs），其余 custom 仍成 note", () => {
    const completion: SessionEntry = {
      type: "custom_message",
      id: entryId(),
      parentId: null,
      timestamp: "2026-11-27T00:00:00.000Z",
      customType: "zu.subagent.completion",
      content: [{ type: "text", text: "Subagent results:\n\n## run-2 · worker · settled\nOutput:\ndone" }],
      display: true,
      details: { runs: ["run-2"] },
    } as unknown as SessionEntry;
    const notice: SessionEntry = {
      type: "custom_message",
      id: entryId(),
      parentId: completion.id,
      timestamp: "2026-11-27T00:00:01.000Z",
      customType: "zu/notice",
      content: "记得喝水",
      display: true,
    } as unknown as SessionEntry;
    const hidden: SessionEntry = {
      type: "custom_message",
      id: entryId(),
      parentId: notice.id,
      timestamp: "2026-11-27T00:00:02.000Z",
      customType: "zu.subagent.completion",
      content: "不显示",
      display: false,
    } as unknown as SessionEntry;
    let state = emptyTranscript();
    for (const row of visibleBranch([completion, notice, hidden], hidden.id)) state = reduceEntry(state, row);
    expect(state.entries.map((row) => row.kind)).toEqual(["subagent", "note"]);
    const banner = state.entries[0] as unknown as { id: string; runs?: string[]; pi?: { entryId?: string } };
    expect(banner.id).toBe(completion.id);
    expect(banner.runs).toEqual(["run-2"]);
    expect(banner.pi?.entryId).toBe(completion.id);
    // 旧消息没有 details.runs：来源签降级为仅来源词，行照成
    const legacy: SessionEntry = {
      type: "custom_message",
      id: entryId(),
      parentId: null,
      timestamp: "2026-11-27T00:00:03.000Z",
      customType: "zu.subagent.completion",
      content: "Subagent results:\n\n## run-3 · scout · settled",
      display: true,
    } as unknown as SessionEntry;
    const legacyState = reduceEntry(emptyTranscript(), legacy);
    expect(legacyState.entries[0]?.kind).toBe("subagent");
    expect((legacyState.entries[0] as unknown as { runs?: string[] }).runs).toBeUndefined();
  });

  test("重载合并：重放过的 subagent 交付与快照的 custom_message 条目同文不翻倍，绿缘横幅仍在", () => {
    // 在途一轮重放的 message_end（role custom）→ 实时 subagent 行（本地 id）；
    // 快照的 custom_message 条目（entry id）→ 同一事实的另一行。两条路没有
    // 共同的身份键（条目不带消息的数值 timestamp），合并按同文去重
    const completionText = "Subagent results:\n\n## run-1 · scout · settled";
    let live = emptyTranscript();
    live = reduceEvent(live, {
      type: "message_end",
      message: { role: "custom", customType: "zu.subagent.completion", content: [{ type: "text", text: completionText }], display: true, details: { runs: ["run-1"] }, timestamp: 1764200123456 },
    } as JsonAgentSessionEvent);
    const entry: SessionEntry = {
      type: "custom_message",
      id: entryId(),
      parentId: null,
      timestamp: "2026-11-27T00:00:00.000Z",
      customType: "zu.subagent.completion",
      content: [{ type: "text", text: completionText }],
      display: true,
      details: { runs: ["run-1"] },
    } as unknown as SessionEntry;
    const merged = mergeSnapshot(live, visibleBranch([entry], entry.id));
    const banners = merged.entries.filter((row) => row.kind === "subagent");
    expect(banners.length).toBe(1);
    expect((banners[0] as unknown as { runs?: string[] }).runs).toEqual(["run-1"]);
    expect(merged.entries.some((row) => row.kind === "note")).toBe(false);
  });

  test("重载合并：非 subagent 道的 custom 通知同文去重现状不变", () => {
    let live = emptyTranscript();
    live = reduceEvent(live, {
      type: "message_end",
      message: { role: "custom", customType: "zu/notice", content: [{ type: "text", text: "记得喝水" }], display: true, timestamp: 1764200123456 },
    } as JsonAgentSessionEvent);
    const entry: SessionEntry = {
      type: "custom_message",
      id: entryId(),
      parentId: null,
      timestamp: "2026-11-27T00:00:00.000Z",
      customType: "zu/notice",
      content: "记得喝水",
      display: true,
    } as unknown as SessionEntry;
    const merged = mergeSnapshot(live, visibleBranch([entry], entry.id));
    const notes = merged.entries.filter((row) => row.kind === "note");
    expect(notes.length).toBe(1);
  });
});

// --- 事件流 ------------------------------------------------------------------

describe("流式增量", () => {
  test("文本与思考增量按次累积进草稿，message_end 用完整消息定稿", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, { type: "message_start", message: assistantMessage([]) } as JsonAgentSessionEvent);
    state = reduceEvent(state, thought("思考一"));
    state = reduceEvent(state, thought("思考二"));
    state = reduceEvent(state, text("你好"));
    state = reduceEvent(state, text("，世界"));
    const rows = rowsOf(state);
    expect(rows.length).toBe(1);
    const draft = rows[0] as unknown as { kind: "assistant"; text: string; thoughts?: string; id: string };
    expect(draft.text).toBe("你好，世界");
    expect(draft.thoughts).toBe("思考一思考二");
    expect(isPendingId(draft.id)).toBe(false);
    expect(draft.id).toMatch(/^live:/);

    state = reduceEvent(state, { type: "message_end", message: assistantMessage([{ type: "text", text: "你好，世界！" }]) } as JsonAgentSessionEvent);
    const settled = rowsOf(state);
    expect(state.draft).toBeNull();
    // 定稿行：规范 id assistant:<timestamp>，settled 即真；pi.entryId 留给快照补
    expect((settled[0] as unknown as { kind: "assistant"; id: string }).id).toBe("assistant:1");
    expect((settled[0] as unknown as { text: string }).text).toBe("你好，世界！");
    expect((settled[0] as unknown as { pi?: { settled?: boolean; entryId?: string } }).pi?.settled).toBe(true);
    expect((settled[0] as unknown as { pi?: { entryId?: string } }).pi?.entryId).toBeUndefined();
  });

  test("message_start 丢失时增量自己开草稿；toolcall 增量不开草稿", () => {
    let state = reduceEvent(emptyTranscript(), text("直接"));
    expect((rowsOf(state)[0] as unknown as { kind: "assistant"; text: string }).text).toBe("直接");
    const before = state;
    state = reduceEvent(state, {
      type: "message_update",
      usage: USAGE,
      assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: '{"a"' },
    } as JsonAgentSessionEvent);
    expect(state).toBe(before);
  });

  test("toolcall_start/toolcall_delta 不动行，卡片等执行事件", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, { type: "message_start", message: assistantMessage([]) } as JsonAgentSessionEvent);
    state = reduceEvent(state, {
      type: "message_update",
      usage: USAGE,
      assistantMessageEvent: { type: "toolcall_start", contentIndex: 1 },
    } as unknown as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(0);
  });
});

// --- 行定稿与认领（message_end 即定稿；对照 Pi 1.5.0：常规消息落盘不发
// entry_appended，agent-session.js 的 _handleAgentEvent 先 _emit 再落盘）--------

describe("行定稿与认领", () => {
  test("首条消息全程（无任何 entry_appended）：乐观行被认领，行序 [user, assistant]", () => {
    let state = emptyTranscript();
    // send() 落的乐观行（空闲时发出，不标 queued）
    state = { ...state, entries: [{ kind: "user", id: "pending:1", text: "就在这一刻，你已加载了哪些 skills？" }] };
    state = reduceEvent(state, { type: "agent_start" } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "turn_start" } as JsonAgentSessionEvent);
    // 用户消息：message_start + message_end（同一消息对象，带文本与 timestamp）
    const userMessage = { role: "user", content: "就在这一刻，你已加载了哪些 skills？", timestamp: 1000 };
    state = reduceEvent(state, { type: "message_start", message: userMessage } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "message_end", message: userMessage } as JsonAgentSessionEvent);
    // 认领：重键为规范 id，settled 即真；entryId 此刻未知
    let rows = state.entries;
    expect(rows.length).toBe(1);
    const claimed = rows[0] as unknown as UserEntry;
    expect(isPendingId(claimed.id)).toBe(false);
    expect(claimed.id).toBe("user:1000");
    expect(claimed.pi).toEqual({ at: 1000, settled: true });
    // 助手消息：message_start → 若干 update → message_end
    state = reduceEvent(state, { type: "message_start", message: assistantMessage([]) } as JsonAgentSessionEvent);
    state = reduceEvent(state, text("已加载"));
    state = reduceEvent(state, text(" 5 个 skills"));
    state = reduceEvent(state, {
      type: "message_end",
      message: assistantMessage([{ type: "text", text: "已加载 5 个 skills" }], { timestamp: 2000 }),
    } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "turn_end", message: assistantMessage([]), toolResults: [] } as unknown as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "agent_end", messages: [], willRetry: false } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "agent_settled", aborted: false } as JsonAgentSessionEvent);

    rows = state.entries;
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant"]);
    expect((rows[0] as unknown as UserEntry).id).toBe("user:1000");
    const assistant = rows[1] as unknown as { id: string; text: string; pi?: { settled?: boolean; stopReason?: string } };
    expect(assistant.id).toBe("assistant:2000");
    expect(assistant.text).toBe("已加载 5 个 skills");
    expect(assistant.pi?.settled).toBe(true);
    expect(assistant.pi?.stopReason).toBe("stop");
    expect(state.draft).toBeNull();
  });

  test("流式中排队（follow_up）：草稿排在排队乐观行之前，排队行被原地认领", () => {
    let state = emptyTranscript();
    state = { ...state, entries: [{ kind: "user", id: "pending:1", text: "第一问" }] };
    const user1 = { role: "user", content: "第一问", timestamp: 1000 };
    state = reduceEvent(state, { type: "message_end", message: user1 } as JsonAgentSessionEvent);
    // 第一轮助手还在流式（草稿开着）
    state = reduceEvent(state, { type: "message_start", message: assistantMessage([]) } as JsonAgentSessionEvent);
    state = reduceEvent(state, text("第一答开头"));
    // 流式中 followUp：排队乐观行（queued: true）挂在尾部
    state = { ...state, entries: [...state.entries, { kind: "user", id: "pending:2", text: "第二问", queued: true }] };
    // 草稿渲染在排队行之前（本轮产出插在它前面）
    let rows = rowsOf(state);
    expect(rows.map((row) => (row as { id?: string }).id)).toEqual(["user:1000", "live:1", "pending:2"]);
    // 第一轮助手定稿：落在排队行之前
    state = reduceEvent(state, {
      type: "message_end",
      message: assistantMessage([{ type: "text", text: "第一答" }], { timestamp: 2000 }),
    } as JsonAgentSessionEvent);
    rows = state.entries;
    expect(rows.map((row) => (row as { id?: string }).id)).toEqual(["user:1000", "assistant:2000", "pending:2"]);
    // 下一轮用户消息事件到达：排队行原地认领（不挪位）
    const user2 = { role: "user", content: "第二问", timestamp: 3000 };
    state = reduceEvent(state, { type: "message_end", message: user2 } as JsonAgentSessionEvent);
    // 这轮助手定稿：排在已认领的用户行之后
    state = reduceEvent(state, {
      type: "message_end",
      message: assistantMessage([{ type: "text", text: "第二答" }], { timestamp: 4000 }),
    } as JsonAgentSessionEvent);
    rows = state.entries;
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(rows.map((row) => (row as { id: string }).id)).toEqual(["user:1000", "assistant:2000", "user:3000", "assistant:4000"]);
    expect((rows[2] as unknown as UserEntry).text).toBe("第二问");
    expect((rows[2] as unknown as UserEntry).pi?.settled).toBe(true);
    expect((rows[2] as unknown as { queued?: boolean }).queued).toBeUndefined();
  });

  test("中止：部分文本照常定稿，stopReason aborted", () => {
    let state = emptyTranscript();
    state = { ...state, entries: [{ kind: "user", id: "pending:1", text: "跑着" }] };
    const userMessage = { role: "user", content: "跑着", timestamp: 1000 };
    state = reduceEvent(state, { type: "message_end", message: userMessage } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "message_start", message: assistantMessage([]) } as JsonAgentSessionEvent);
    state = reduceEvent(state, text("写一半"));
    const aborted = assistantMessage([{ type: "text", text: "写一半" }], {
      stopReason: "aborted",
      errorMessage: "已中止",
      timestamp: 2000,
    });
    state = reduceEvent(state, { type: "message_end", message: aborted } as JsonAgentSessionEvent);
    const rows = state.entries;
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant"]);
    const assistant = rows[1] as unknown as { id: string; text: string; pi?: { stopReason?: string; error?: string; settled?: boolean } };
    expect(assistant.id).toBe("assistant:2000");
    expect(assistant.text).toBe("写一半");
    expect(assistant.pi?.stopReason).toBe("aborted");
    expect(assistant.pi?.error).toBe("已中止");
    expect(assistant.pi?.settled).toBe(true);
    expect(state.draft).toBeNull();
  });

  test("同一消息重复到达（重放）：同 id 原位替换，不重复成行", () => {
    let state = emptyTranscript();
    const first = assistantMessage([{ type: "text", text: "第一版" }], { timestamp: 2000 });
    state = reduceEvent(state, { type: "message_end", message: first } as JsonAgentSessionEvent);
    const replayed = assistantMessage([{ type: "text", text: "第一版（重放）" }], { timestamp: 2000 });
    state = reduceEvent(state, { type: "message_end", message: replayed } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(1);
    expect((state.entries[0] as unknown as { id: string; text: string }).id).toBe("assistant:2000");
    expect((state.entries[0] as unknown as { text: string }).text).toBe("第一版（重放）");
  });

  test("乐观用户行被认领：同样的话按文本对上", () => {
    let state = emptyTranscript();
    state = { ...state, entries: [{ kind: "user", id: "pending:7", text: "排队的话" }] };
    const userMessage = { role: "user", content: "排队的话", timestamp: 1000 };
    state = reduceEvent(state, { type: "message_end", message: userMessage } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(1);
    const row = state.entries[0] as unknown as UserEntry;
    expect(row.id).toBe("user:1000");
    expect(row.pi).toEqual({ at: 1000, settled: true });
  });

  test("乐观用户行在文本不同时（pi 展开斜杠输入）收养最老的、以消息文本为准", () => {
    let state = emptyTranscript();
    state = { ...state, entries: [{ kind: "user", id: "pending:2", text: "/compact" }] };
    const userMessage = { role: "user", content: "展开后的压缩指令", timestamp: 1000 };
    state = reduceEvent(state, { type: "message_end", message: userMessage } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(1);
    const row = state.entries[0] as unknown as UserEntry;
    expect(row.id).toBe("user:1000");
    expect(row.text).toBe("展开后的压缩指令");
  });

  test("空闲首条消息的乐观行不标 queued：助手行不会越过它", () => {
    // 乐观行不带 queued（空闲时发出）：appendAt 不让过它，助手行只能排在它后面
    let state = emptyTranscript();
    state = { ...state, entries: [{ kind: "user", id: "pending:1", text: "问题" }] };
    state = reduceEvent(state, {
      type: "message_end",
      message: assistantMessage([{ type: "text", text: "回答" }], { timestamp: 2000 }),
    } as JsonAgentSessionEvent);
    expect(state.entries.map((row) => row.kind)).toEqual(["user", "assistant"]);
    expect((state.entries[1] as unknown as { id: string }).id).toBe("assistant:2000");
  });
});

// --- 重载合并（mergeSnapshot 按身份键） ---------------------------------------
//
// 重载时序（宿主现状）：宿主先重放在途一轮的事件行（页面据此建实时行），之后
// get_entries 应答才到（含已落盘的、刚才重放过的那些消息）。落盘条目里的
// message 就是事件里那个对象，timestamp 一致——这是对齐的钥匙。

describe("重载合并（mergeSnapshot 按身份键）", () => {
  test("实时行与快照合并：id 沿用实时行、entryId 补上、草稿与执行中的卡带回来", () => {
    // 实时层：open 重放的在途一轮（无任何条目）
    let live = emptyTranscript();
    const userMessage = { role: "user", content: "跑着", timestamp: 1000 };
    live = reduceEvent(live, { type: "message_end", message: userMessage } as JsonAgentSessionEvent);
    const replyMessage = assistantMessage(
      [
        { type: "text", text: "回复" },
        { type: "toolCall", id: "toolu_r", name: "write", arguments: { path: "/x" } },
      ],
      { timestamp: 2000 },
    );
    live = reduceEvent(live, { type: "message_end", message: replyMessage } as JsonAgentSessionEvent);
    live = reduceEvent(live, { type: "tool_execution_start", toolCallId: "toolu_r", toolName: "write", args: { path: "/x" } } as JsonAgentSessionEvent);
    // 在途草稿
    live = reduceEvent(live, { type: "message_start", message: assistantMessage([]) } as JsonAgentSessionEvent);
    live = reduceEvent(live, text("写一半"));
    // 快照应答：同一批消息（timestamp 相同）+ 一条只在快照里的历史
    const earlier = userEntry("早前的问题", null);
    const ask = userEntry("跑着", earlier.id, { timestamp: 1000 });
    const reply = assistantEntry(ask.id, [
      { type: "text", text: "回复" },
      { type: "toolCall", id: "toolu_r", name: "write", arguments: { path: "/x" } },
    ], { timestamp: 2000 });
    const merged = mergeSnapshot(live, visibleBranch([earlier, ask, reply], reply.id));

    const rows = merged.entries;
    expect(rows.map((row) => row.kind)).toEqual(["user", "user", "assistant", "tool"]);
    // 每条消息一行：历史行按条目成行，重放过的沿用实时行 id
    expect((rows[0] as unknown as { id: string }).id).toBe(rowIdOf(messageOf(earlier)));
    expect((rows[1] as unknown as { id: string }).id).toBe("user:1000");
    expect((rows[2] as unknown as { id: string }).id).toBe("assistant:2000");
    // entryId 补上（实时层原本没有）
    expect((rows[1] as unknown as UserEntry).pi?.entryId).toBe(ask.id);
    expect((rows[2] as unknown as { pi?: { entryId?: string; settled?: boolean } }).pi?.entryId).toBe(reply.id);
    expect((rows[2] as unknown as { pi?: { settled?: boolean } }).pi?.settled).toBe(true);
    // 执行中的卡保留实时状态
    const card = rows[3] as unknown as ToolEntry;
    expect(card.status).toBe("in_progress");
    expect(card.rawInput).toEqual({ path: "/x" });
    // 草稿带回来
    expect(merged.draft?.text).toBe("写一半");
    // 同一快照再来一次：不翻倍
    const again = mergeSnapshot(merged, visibleBranch([earlier, ask, reply], reply.id));
    expect(again.entries.length).toBe(rows.length);
  });

  test("快照里有实时没有的历史消息：按分支顺序包含，实时行带回来", () => {
    let live = emptyTranscript();
    const liveMessage = { role: "user", content: "新消息", timestamp: 999000 };
    live = reduceEvent(live, { type: "message_end", message: liveMessage } as JsonAgentSessionEvent);
    const h1 = userEntry("历史一", null);
    const h2 = assistantEntry(h1.id, [{ type: "text", text: "历史答复" }]);
    const merged = mergeSnapshot(live, visibleBranch([h1, h2], h2.id));
    const rows = merged.entries;
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant", "user"]);
    expect((rows[0] as unknown as { text: string }).text).toBe("历史一");
    expect((rows[1] as unknown as { text: string }).text).toBe("历史答复");
    expect((rows[2] as unknown as { id: string }).id).toBe("user:999000");
  });

  test("首次加载（实时为空）：快照重建即全部行", () => {
    const h1 = userEntry("历史一", null);
    const h2 = assistantEntry(h1.id, [{ type: "text", text: "历史答复" }]);
    const merged = mergeSnapshot(emptyTranscript(), visibleBranch([h1, h2], h2.id));
    expect(merged.entries.map((row) => row.kind)).toEqual(["user", "assistant"]);
    expect(merged.draft).toBeNull();
  });
});

// --- entry_appended 的幂等确认 -------------------------------------------------
//
// Pi 1.5.0 对 type:"message" 的条目不发 entry_appended；未来 SDK 或脚本化夹具
// 若发了，按（role, timestamp）找到对应行就只补 pi.entryId——绝不产生重复行。

describe("entry_appended 的幂等确认", () => {
  test("条目在 message_end 之后到达：补 entryId，不重复成行", () => {
    let state = emptyTranscript();
    const userMessage = { role: "user", content: "问", timestamp: 1000 };
    state = reduceEvent(state, { type: "message_end", message: userMessage } as JsonAgentSessionEvent);
    state = reduceEvent(state, {
      type: "message_end",
      message: assistantMessage([{ type: "text", text: "答" }], { timestamp: 2000 }),
    } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(2);

    const ask: SessionEntry = {
      type: "message",
      id: "e_u1",
      parentId: null,
      timestamp: "2026-11-27T00:00:00.000Z",
      message: userMessage,
    } as unknown as SessionEntry;
    const reply: SessionEntry = {
      type: "message",
      id: "e_a1",
      parentId: "e_u1",
      timestamp: "2026-11-27T00:00:01.000Z",
      message: assistantMessage([{ type: "text", text: "答" }], { timestamp: 2000 }),
    } as unknown as SessionEntry;
    state = reduceEvent(state, { type: "entry_appended", entry: ask } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "entry_appended", entry: reply } as JsonAgentSessionEvent);
    // 行数不变、id 不变，entryId 补上
    expect(state.entries.length).toBe(2);
    expect((state.entries[0] as unknown as UserEntry).id).toBe("user:1000");
    expect((state.entries[0] as unknown as UserEntry).pi?.entryId).toBe("e_u1");
    expect((state.entries[1] as unknown as { id: string }).id).toBe("assistant:2000");
    expect((state.entries[1] as unknown as { pi?: { entryId?: string } }).pi?.entryId).toBe("e_a1");
    // 同一条目再到达一次：仍然不重复
    state = reduceEvent(state, { type: "entry_appended", entry: ask } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(2);
  });

  test("条目先于 message_end 到达（旧时序夹具）：条目自己成行，message_end 不重复", () => {
    let state = emptyTranscript();
    const ask: SessionEntry = {
      type: "message",
      id: "e_u2",
      parentId: null,
      timestamp: "2026-11-27T00:00:00.000Z",
      message: { role: "user", content: "问", timestamp: 1000 },
    } as unknown as SessionEntry;
    state = reduceEvent(state, { type: "entry_appended", entry: ask } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(1);
    expect((state.entries[0] as unknown as { id: string }).id).toBe("user:1000");
    // 同一条消息的 message_end 再到：同身份行已存在，不重复
    state = reduceEvent(state, { type: "message_end", message: messageOf(ask) } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(1);
    expect((state.entries[0] as unknown as UserEntry).pi?.entryId).toBe("e_u2");
  });
});

// --- 工具调用 ------------------------------------------------------------------

describe("工具调用", () => {
  function executionStart(toolCallId: string, args: unknown = { path: "/a" }): JsonAgentSessionEvent {
    return { type: "tool_execution_start", toolCallId, toolName: "read", args } as JsonAgentSessionEvent;
  }

  test("执行 start/update/end 对到同一张卡", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, executionStart("toolu_9"));
    expect(state.entries.length).toBe(1);
    let card = state.entries[0] as unknown as ToolEntry;
    expect(card.status).toBe("in_progress");
    expect(card.rawInput).toEqual({ path: "/a" });

    state = reduceEvent(state, {
      type: "tool_execution_update",
      toolCallId: "toolu_9",
      toolName: "read",
      args: {},
      partialResult: { content: [{ type: "text", text: "部分输出" }] },
    } as JsonAgentSessionEvent);
    card = state.entries[0] as unknown as ToolEntry;
    expect(card.output).toBe("部分输出");

    // 中间结果是累计快照：替换，不追加
    state = reduceEvent(state, {
      type: "tool_execution_update",
      toolCallId: "toolu_9",
      toolName: "read",
      args: {},
      partialResult: { content: [{ type: "text", text: "部分输出全部" }] },
    } as JsonAgentSessionEvent);
    card = state.entries[0] as unknown as ToolEntry;
    expect(card.output).toBe("部分输出全部");

    state = reduceEvent(state, {
      type: "tool_execution_end",
      toolCallId: "toolu_9",
      toolName: "read",
      result: { content: [{ type: "text", text: "完整输出" }] },
      isError: false,
      durationMs: 12,
    } as JsonAgentSessionEvent);
    card = state.entries[0] as unknown as ToolEntry;
    expect(card.status).toBe("completed");
    expect(card.output).toBe("完整输出");
    expect(card.meta?.durationMs).toBe(12);
  });

  test("错误结果与 toolResult 消息都标 failed；结果消息定稿已有的卡", () => {
    const ask = userEntry("读坏文件", null);
    const reply = assistantEntry(ask.id, [{ type: "toolCall", id: "toolu_e", name: "read", arguments: {} }]);
    let state = emptyTranscript();
    for (const row of [ask, reply]) state = reduceEntry(state, row);
    state = reduceEvent(state, {
      type: "tool_execution_end",
      toolCallId: "toolu_e",
      toolName: "read",
      result: {},
      isError: true,
    } as JsonAgentSessionEvent);
    // 权威的结果消息随后到达：以它的 isError 为准
    state = reduceEvent(state, { type: "message_end", message: (toolResultEntry(reply.id, "toolu_e", "不行", true) as { message: unknown }).message } as JsonAgentSessionEvent);
    const card = state.entries.find((row) => row.kind === "tool") as unknown as ToolEntry;
    expect(card.status).toBe("failed");
    expect(state.entries.length).toBe(3);
  });
});

// --- 工具卡事实（从 Pi 原生数据派生） ------------------------------------------
//
// 夹具对照 Pi SDK 1.5.0 源码逐字段造（dist/core/tools/{bash,read,edit,write}.js 与
// agent-loop.js），不是凭印象：
//   - bash 的 formatOutput 在截断时给 details = { truncation, fullOutputPath }；
//     非零退出时 appendStatus 在正文末尾追加「Command exited with code N」且
//     isError: true；中止/超时追加「Command aborted」/「Command timed out after
//     N seconds」（也是 isError，状态行是错误信息）。
//   - read 截断时 details = { truncation }（没有完整输出路径）。
//   - edit 成功时 details = { diff（带行号的展示串）, patch（unified）, firstChangedLine }。
//   - write 恒 details: undefined。toolResult 消息整条落盘，所以快照里 details 也在。

function execStart(toolCallId: string, toolName: string, args: unknown): JsonAgentSessionEvent {
  return { type: "tool_execution_start", toolCallId, toolName, args } as JsonAgentSessionEvent;
}

function execUpdate(toolCallId: string, toolName: string, partialResult: unknown): JsonAgentSessionEvent {
  return { type: "tool_execution_update", toolCallId, toolName, args: {}, partialResult } as JsonAgentSessionEvent;
}

function execEnd(
  toolCallId: string,
  toolName: string,
  result: unknown,
  isError: boolean,
  durationMs?: number,
): JsonAgentSessionEvent {
  return {
    type: "tool_execution_end",
    toolCallId,
    toolName,
    result,
    isError,
    ...(durationMs !== undefined ? { durationMs } : {}),
  } as JsonAgentSessionEvent;
}

function toolResultEntryWith(parentId: string | null, message: Record<string, unknown>): SessionEntry {
  return {
    type: "message",
    id: entryId(),
    parentId,
    timestamp: "2026-11-27T00:00:02.000Z",
    message: { role: "toolResult", isError: false, timestamp: nextTs(), ...message },
  } as unknown as SessionEntry;
}

function toolRow(state: TranscriptState): ToolEntry {
  const cards = state.entries.filter((row) => row.kind === "tool");
  expect(cards.length).toBe(1);
  return cards[0] as unknown as ToolEntry;
}

/** TruncationResult（truncate.d.ts）逐字段；bash 尾截断留后 2000 行 */
const BASH_TRUNCATION = {
  content: "…tail of the output…",
  truncated: true,
  truncatedBy: "lines",
  totalLines: 2345,
  totalBytes: 90000,
  outputLines: 2000,
  outputBytes: 48000,
  lastLinePartial: false,
  firstLineExceedsLimit: false,
  maxLines: 2000,
  maxBytes: 51200,
};

const READ_TRUNCATION = { ...BASH_TRUNCATION, content: "…head of the file…", totalLines: 3121, totalBytes: 120000 };

// edit.js 用 jsdiff createTwoFilesPatch 造的 unified patch 与 generateDiffString 的
// 展示串（真实产物原样抄录：两处修改相距超过 context 行，patch 出两个 hunk）
const EDIT_PATCH =
  "--- src/store/settings.ts\n+++ src/store/settings.ts\n@@ -1,7 +1,7 @@\n line 1\n line 2\n-line 3\n+LINE 3 CHANGED\n line 4\n line 5\n line 6\n line 7\n@@ -22,9 +22,9 @@\n line 22\n line 23\n line 24\n line 25\n-line 26\n+line 26 changed\n line 27\n line 28\n line 29\n line 30\n";
const EDIT_DIFF_STRING =
  "  1 line 1\n  2 line 2\n- 3 line 3\n+ 3 LINE 3 CHANGED\n  4 line 4\n  5 line 5\n  6 line 6\n  7 line 7\n    ...\n 22 line 22\n 23 line 23\n 24 line 24\n 25 line 25\n-26 line 26\n+26 line 26 changed\n 27 line 27\n 28 line 28\n 29 line 29\n 30 line 30";
const EDIT_DETAILS = { diff: EDIT_DIFF_STRING, patch: EDIT_PATCH, firstChangedLine: 3 };

describe("工具卡事实（从 Pi 原生数据派生）", () => {
  test("bash 成功：exitCode 0、无状态行；流式 details 到结束被权威结果重建", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, execStart("toolu_b1", "bash", { command: "ls" }));
    state = reduceEvent(state, execUpdate("toolu_b1", "bash", { content: [{ type: "text", text: "a.ts" }], details: {} }));
    let card = toolRow(state);
    expect(card.toolKind).toBe("execute");
    // 流式的 details 原样先带上（线上 JSON 传输，undefined 字段已丢成空对象）
    expect(card.meta).toEqual({ details: {} });
    state = reduceEvent(state, execEnd("toolu_b1", "bash", { content: [{ type: "text", text: "a.ts\nb.ts" }] }, false, 120));
    card = toolRow(state);
    expect(card.status).toBe("completed");
    expect(card.output).toBe("a.ts\nb.ts");
    expect(card.meta).toEqual({ exitCode: 0, durationMs: 120 });
  });

  test("bash 非零退出：状态行移出 output、exitCode 为 N、status failed", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, execStart("toolu_b2", "bash", { command: "make" }));
    state = reduceEvent(
      state,
      execEnd("toolu_b2", "bash", { content: [{ type: "text", text: "error: no target\n\nCommand exited with code 2" }] }, true, 500),
    );
    const card = toolRow(state);
    expect(card.status).toBe("failed");
    expect(card.output).toBe("error: no target");
    expect(card.meta).toEqual({ exitCode: 2, durationMs: 500 });

    // 命令无输出且非零退出（appendStatus 对空正文不补空行）：剥完正文为空串
    state = reduceEvent(state, execStart("toolu_b3", "bash", { command: "false" }));
    state = reduceEvent(state, execEnd("toolu_b3", "bash", { content: [{ type: "text", text: "Command exited with code 1" }] }, true, 5));
    const cards = state.entries.filter((row) => row.kind === "tool") as unknown as ToolEntry[];
    expect((cards[1] as ToolEntry).output).toBe("");
    expect((cards[1] as ToolEntry).meta).toEqual({ exitCode: 1, durationMs: 5 });
  });

  test("bash 中止：Command aborted 是错误信息，保留在 output、退出码缺省", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, execStart("toolu_b4", "bash", { command: "sleep 100" }));
    // agent-loop 的 createErrorToolResult：抛错的消息进正文，details 是空对象
    state = reduceEvent(
      state,
      execEnd("toolu_b4", "bash", { content: [{ type: "text", text: "half output\n\nCommand aborted" }], details: {} }, true, 40),
    );
    const card = toolRow(state);
    expect(card.status).toBe("failed");
    expect(card.output).toBe("half output\n\nCommand aborted");
    expect(card.meta).toEqual({ details: {}, durationMs: 40 });
  });

  test("bash 截断：truncated/totalLines/fullOutputPath 进 meta，details 原样", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, execStart("toolu_b5", "bash", { command: "seq 1 2345" }));
    const details = { truncation: BASH_TRUNCATION, fullOutputPath: "/tmp/pi-bash-x.output" };
    state = reduceEvent(
      state,
      execEnd(
        "toolu_b5",
        "bash",
        { content: [{ type: "text", text: "…\n\n[Showing lines 346-2345 of 2345. Full output: /tmp/pi-bash-x.output]" }], details },
        false,
        900,
      ),
    );
    const card = toolRow(state);
    expect(card.meta).toEqual({
      exitCode: 0,
      truncated: true,
      totalLines: 2345,
      fullOutputPath: "/tmp/pi-bash-x.output",
      details,
      durationMs: 900,
    });
  });

  test("bash 流式 update：部分输出的 details 带截断事实", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, execStart("toolu_b6", "bash", { command: "seq 1 2345" }));
    const details = { truncation: BASH_TRUNCATION, fullOutputPath: "/tmp/pi-bash-y.output" };
    state = reduceEvent(state, execUpdate("toolu_b6", "bash", { content: [{ type: "text", text: "…" }], details }));
    const card = toolRow(state);
    expect(card.output).toBe("…");
    expect(card.meta).toEqual({ truncated: true, totalLines: 2345, fullOutputPath: "/tmp/pi-bash-y.output", details });
  });

  test("read 截断：toolKind、位置与截断事实（read 没有完整输出路径）", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, execStart("toolu_r1", "read", { path: "docs/big.md", offset: 1 }));
    const details = { truncation: READ_TRUNCATION };
    state = reduceEvent(
      state,
      execEnd(
        "toolu_r1",
        "read",
        { content: [{ type: "text", text: "…\n\n[Showing lines 1-2000 of 3121. Use offset=2001 to continue.]" }], details },
        false,
        15,
      ),
    );
    const card = toolRow(state);
    expect(card.toolKind).toBe("read");
    expect(card.locations).toEqual([{ path: "docs/big.md" }]);
    expect(card.meta).toEqual({ truncated: true, totalLines: 3121, details, durationMs: 15 });
  });

  test("grep 截断：search 类工具同样映射截断事实，不猜位置", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, execStart("toolu_g1", "grep", { pattern: "TODO", path: "src" }));
    const details = { truncation: READ_TRUNCATION, matchLimitReached: true };
    state = reduceEvent(
      state,
      execEnd("toolu_g1", "grep", { content: [{ type: "text", text: "Found 50 matches\n…" }], details }, false, 9),
    );
    const card = toolRow(state);
    expect(card.toolKind).toBe("search");
    expect(card.locations).toBeUndefined();
    expect(card.meta).toEqual({ truncated: true, totalLines: 3121, details, durationMs: 9 });
  });

  test("edit 多 hunk：patch 每个 hunk 一块红绿、path 取参数、展示 diff 不进视图模型", () => {
    let state = emptyTranscript();
    const args = {
      path: "src/store/settings.ts",
      edits: [
        { oldText: "line 3", newText: "LINE 3 CHANGED" },
        { oldText: "line 26", newText: "line 26 changed" },
      ],
    };
    state = reduceEvent(state, execStart("toolu_e1", "edit", args));
    state = reduceEvent(
      state,
      execEnd("toolu_e1", "edit", { content: [{ type: "text", text: "Successfully replaced 2 block(s) in src/store/settings.ts." }], details: EDIT_DETAILS }, false, 25),
    );
    const card = toolRow(state);
    expect(card.toolKind).toBe("edit");
    expect(card.locations).toEqual([{ path: "src/store/settings.ts" }]);
    expect(card.diffs).toEqual([
      { path: "src/store/settings.ts", oldText: "line 3", newText: "LINE 3 CHANGED" },
      { path: "src/store/settings.ts", oldText: "line 26", newText: "line 26 changed" },
    ]);
    // details 原样进 meta（带行号的展示串也在，界面不用它自己画）
    expect(card.meta?.details).toEqual(EDIT_DETAILS);
    expect(card.output).toBe("Successfully replaced 2 block(s) in src/store/settings.ts.");
    expect(card.meta?.exitCode).toBeUndefined();
  });

  test("write：toolKind 与位置；没有 details 就没有截断事实", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, execStart("toolu_w1", "write", { path: "/a/new.ts", content: "hi" }));
    state = reduceEvent(state, execEnd("toolu_w1", "write", { content: [{ type: "text", text: "Successfully wrote to /a/new.ts." }] }, false, 8));
    const card = toolRow(state);
    expect(card.toolKind).toBe("write");
    expect(card.locations).toEqual([{ path: "/a/new.ts" }]);
    expect(card.meta).toEqual({ durationMs: 8 });
  });

  test("未知工具：无 toolKind、details 原样保留、不猜位置", () => {
    let state = emptyTranscript();
    const details = { custom: "fact", nested: { a: 1 } };
    state = reduceEvent(state, execStart("toolu_m1", "mcp__repo__search", { path: "/x", query: "foo" }));
    state = reduceEvent(state, execEnd("toolu_m1", "mcp__repo__search", { content: [{ type: "text", text: "hits" }], details }, false, 33));
    const card = toolRow(state);
    expect(card.toolKind).toBeUndefined();
    // 参数里有 path 也不猜位置：位置只给 read/edit/write
    expect(card.locations).toBeUndefined();
    expect(card.diffs).toEqual([]);
    expect(card.output).toBe("hits");
    expect(card.meta).toEqual({ details, durationMs: 33 });
  });

  test("快照路径与实时路径逐字段相等（entryId 除外：实时层没有条目）", () => {
    const args = { command: "seq 1 2345" };
    const details = { truncation: BASH_TRUNCATION, fullOutputPath: "/tmp/pi-bash-z.output" };
    const content = [{ type: "text", text: "…\n\n[Showing lines 346-2345 of 2345. Full output: /tmp/pi-bash-z.output]" }];
    const ask = userEntry("跑一下", null);
    const replyContent = [
      { type: "text", text: "好的" },
      { type: "toolCall", id: "toolu_c1", name: "bash", arguments: args },
    ];
    const reply = assistantEntry(ask.id, replyContent);
    const result = toolResultEntryWith(reply.id, { toolCallId: "toolu_c1", toolName: "bash", content, details, durationMs: 900 });

    // 实时：消息 end 定稿（无任何条目）→ start/update/end → 结果消息 end
    let live = emptyTranscript();
    live = reduceEvent(live, { type: "message_end", message: (ask as { message: unknown }).message } as JsonAgentSessionEvent);
    live = reduceEvent(live, {
      type: "message_end",
      message: assistantMessage(replyContent, { timestamp: (reply as { message: { timestamp: number } }).message.timestamp }),
    } as JsonAgentSessionEvent);
    live = reduceEvent(live, execStart("toolu_c1", "bash", args));
    live = reduceEvent(live, execUpdate("toolu_c1", "bash", { content: [{ type: "text", text: "…" }], details }));
    live = reduceEvent(live, execEnd("toolu_c1", "bash", { content, details }, false, 900));
    live = reduceEvent(live, { type: "message_end", message: (result as { message: unknown }).message } as JsonAgentSessionEvent);

    // 快照：同一组条目按分支重放
    let snap = emptyTranscript();
    for (const row of [ask, reply, result]) snap = reduceEntry(snap, row);

    // 整个转录逐字段相等——只有 pi.entryId 是快照侧独有的
    const strip = (rows: Entry[]): Entry[] =>
      rows.map((row) =>
        row.kind === "user" || row.kind === "assistant"
          ? { ...row, pi: row.pi ? { ...row.pi, entryId: undefined } : row.pi }
          : row,
      );
    expect(strip(live.entries)).toEqual(strip(snap.entries));
    const liveCard = live.entries.find((row) => row.kind === "tool") as unknown as ToolEntry;
    expect(liveCard.meta).toEqual({
      exitCode: 0,
      truncated: true,
      totalLines: 2345,
      fullOutputPath: "/tmp/pi-bash-z.output",
      details,
      durationMs: 900,
    });
    expect(liveCard.toolKind).toBe("execute");
    expect(liveCard.rawInput).toEqual(args);
    // 行 id 一致：两条路径都从消息推导
    expect((live.entries[0] as { id: string }).id).toBe((snap.entries[0] as { id: string }).id);
    expect((live.entries[1] as { id: string }).id).toBe((snap.entries[1] as { id: string }).id);
  });

  test("同一 hunk 里多段 -/+：上下文行处分块，块内行对齐", () => {
    const patch = ["--- a.ts", "+++ a.ts", "@@ -1,5 +1,5 @@", " ctx", "-old1", "+new1", " ctx", "-old2", "+new2", " ctx"].join("\n");
    let state = emptyTranscript();
    state = reduceEvent(state, execStart("toolu_ms", "edit", { path: "a.ts" }));
    state = reduceEvent(state, execEnd("toolu_ms", "edit", { content: [{ type: "text", text: "ok" }], details: { patch } }, false, 5));
    const card = toolRow(state);
    expect(card.diffs).toEqual([
      { path: "a.ts", oldText: "old1", newText: "new1" },
      { path: "a.ts", oldText: "old2", newText: "new2" },
    ]);
  });

  test("孤儿结束卡的 title 用 toolName（与 toolResult 消息出口同名）", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, execEnd("toolu_orphan", "read", { content: [{ type: "text", text: "file body" }] }, false, 5));
    const card = toolRow(state);
    expect(card.title).toBe("read");
    expect(card.name).toBe("read");
  });

  test("重放里结果到了而卡不在：自成一卡也带上 toolKind、diffs（path 取补丁头）、meta", () => {
    // 调用块的条目被压缩摘要掉了，只剩 toolResult 消息条目：没有 rawInput
    const result = toolResultEntryWith(null, {
      toolCallId: "toolu_lost",
      toolName: "edit",
      content: [{ type: "text", text: "Successfully replaced 1 block(s) in src/store/settings.ts." }],
      details: EDIT_DETAILS,
      durationMs: 30,
    });
    const state = reduceEntry(emptyTranscript(), result);
    const card = toolRow(state);
    expect(card.name).toBe("edit");
    expect(card.toolKind).toBe("edit");
    expect(card.diffs).toEqual([
      { path: "src/store/settings.ts", oldText: "line 3", newText: "LINE 3 CHANGED" },
      { path: "src/store/settings.ts", oldText: "line 26", newText: "line 26 changed" },
    ]);
    expect(card.locations).toBeUndefined();
    expect(card.meta).toEqual({ details: EDIT_DETAILS, durationMs: 30 });
  });
});

// --- 线上时序（对照 Pi SDK 1.5.0 源码核实，不是文档转述） ---------------------
//
// agent-loop.js 的 runAgentLoop/runLoop：agent_start → turn_start →
// initialMessages / 排队消息逐条 message_start/message_end（同一消息对象）→
// 助手消息 message_start（pending）→ 若干 message_update → message_end（完整
// 消息）→ tool_execution_* → toolResult 消息的 message_start/message_end →
// turn_end → 下一轮或 agent_end。agent-session.js 的 _handleAgentEvent 在
// message_end 里先 _emit 再 appendMessage 落盘——之后**没有** entry_appended
// （它只在缓存预热的 usage、虚拟模型状态、压缩边界、上下文编辑、扩展自定义
// 条目这五类条目上发出）。落盘条目里的 message 就是事件里那个对象，
// message.timestamp 在实时事件与快照条目之间一致。

describe("线上时序（实测 Pi SDK 1.5.0）", () => {
  test("用户与工具结果消息也有 message_start/end：start 不动行，end 即定稿", () => {
    let state = emptyTranscript();
    const userMessage = { role: "user", content: "你好", timestamp: 1000 };
    state = reduceEvent(state, { type: "message_start", message: userMessage } as JsonAgentSessionEvent);
    // start 不开草稿、不产生行（只有 assistant 角色开草稿）
    expect(state.entries.length).toBe(0);
    expect(state.draft).toBeNull();
    state = reduceEvent(state, { type: "message_end", message: userMessage } as JsonAgentSessionEvent);
    // 用户消息 end 定稿成行（认领乐观行或直接成行）
    expect(state.entries.map((row) => row.kind)).toEqual(["user"]);
    expect((state.entries[0] as unknown as { id: string }).id).toBe("user:1000");
    const toolResultMessage = {
      role: "toolResult",
      toolCallId: "toolu_x",
      toolName: "read",
      content: [{ type: "text", text: "输出" }],
      isError: false,
      timestamp: 2000,
    };
    state = reduceEvent(state, { type: "message_start", message: toolResultMessage } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "message_end", message: toolResultMessage } as JsonAgentSessionEvent);
    // 结果到了而卡不在（被拦/被摘要）：结果自成一卡，事实照派
    expect(state.entries.map((row) => row.kind)).toEqual(["user", "tool"]);
    expect((state.entries[1] as unknown as ToolEntry).toolCallId).toBe("toolu_x");
  });

  test("一轮带工具调用的 prompt 全程（无任何 entry_appended）：行序 user → assistant → tool → assistant", () => {
    let state = emptyTranscript();
    // send 落乐观行
    state = { ...state, entries: [{ kind: "user", id: "pending:1", text: "问题" }] };
    // agent_start → turn_start
    state = reduceEvent(state, { type: "agent_start" } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "turn_start" } as JsonAgentSessionEvent);
    // 用户消息：message_start → message_end（认领乐观行）
    const userMessage = { role: "user", content: "问题", timestamp: 1000 };
    state = reduceEvent(state, { type: "message_start", message: userMessage } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "message_end", message: userMessage } as JsonAgentSessionEvent);
    // 助手消息第一轮：带工具调用块——message_end 定稿行并补待定卡
    const replyAContent = [
      { type: "text", text: "第一轮，我读一下" },
      { type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "/a" } },
    ];
    state = reduceEvent(state, { type: "message_start", message: assistantMessage([]) } as JsonAgentSessionEvent);
    state = reduceEvent(state, text("第一轮，"));
    state = reduceEvent(state, text("我读一下"));
    state = reduceEvent(state, {
      type: "message_end",
      message: assistantMessage(replyAContent, { timestamp: 2000 }),
    } as JsonAgentSessionEvent);
    // 工具执行（卡已在 message_end 时补出，执行事件原地推进）
    state = reduceEvent(state, { type: "tool_execution_start", toolCallId: "toolu_1", toolName: "read", args: { path: "/a" } } as JsonAgentSessionEvent);
    state = reduceEvent(state, execUpdate("toolu_1", "read", { content: [{ type: "text", text: "文件内容" }] }));
    state = reduceEvent(state, execEnd("toolu_1", "read", { content: [{ type: "text", text: "文件内容" }] }, false, 20));
    // 工具结果消息：message_start → message_end（幂等确认同一张卡）
    const toolResultMessage = {
      role: "toolResult",
      toolCallId: "toolu_1",
      toolName: "read",
      content: [{ type: "text", text: "文件内容" }],
      isError: false,
      timestamp: 3000,
    };
    state = reduceEvent(state, { type: "message_start", message: toolResultMessage } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "message_end", message: toolResultMessage } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "turn_end", message: assistantMessage([]), toolResults: [toolResultMessage] } as unknown as JsonAgentSessionEvent);
    // 第二轮助手消息
    state = reduceEvent(state, { type: "turn_start" } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "message_start", message: assistantMessage([]) } as JsonAgentSessionEvent);
    state = reduceEvent(state, text("第二轮"));
    state = reduceEvent(state, {
      type: "message_end",
      message: assistantMessage([{ type: "text", text: "第二轮" }], { timestamp: 4000 }),
    } as JsonAgentSessionEvent);
    state = reduceEvent(state, { type: "agent_settled", aborted: false } as JsonAgentSessionEvent);

    const rows = state.entries;
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect((rows[0] as unknown as UserEntry).id).toBe("user:1000");
    expect((rows[0] as unknown as UserEntry).pi?.settled).toBe(true);
    const first = rows[1] as unknown as { id: string; text: string; pi?: { settled?: boolean; entryId?: string } };
    expect(first.id).toBe("assistant:2000");
    expect(first.text).toBe("第一轮，我读一下");
    expect(first.pi?.settled).toBe(true);
    expect(first.pi?.entryId).toBeUndefined();
    const card = rows[2] as unknown as ToolEntry;
    expect(card.id).toBe("toolu_1");
    expect(card.status).toBe("completed");
    expect(card.output).toBe("文件内容");
    const second = rows[3] as unknown as { id: string; text: string };
    expect(second.id).toBe("assistant:4000");
    expect(second.text).toBe("第二轮");
    // 没有遗留的草稿
    expect(state.draft).toBeNull();
  });
});

describe("未知事件", () => {
  test("未知的事件类型与 bash_execution_update 不动行也不报错", () => {
    const state = emptyTranscript();
    expect(reduceEvent(state, { type: "from_the_future" } as unknown as JsonAgentSessionEvent)).toBe(state);
    expect(
      reduceEvent(state, { type: "bash_execution_update", delta: "ls" } as JsonAgentSessionEvent),
    ).toBe(state);
    expect(reduceEvent(state, { type: "queue_update", steering: [], followUp: [] } as unknown as JsonAgentSessionEvent)).toBe(state);
  });
});

// --- 未来的行种类 -------------------------------------------------------------

// EntryKinds 的缝（A2UI 预留）：像这样 declare module 并入新行，四种内建行不动。
// 这里同时演示并验证：Entry 随之接受 surface 行，通用逻辑保底不报错。
declare module "./transcript" {
  interface EntryKinds {
    surface: { kind: "surface"; id: string; text?: string; markup: unknown };
  }
}

describe("未来的行种类", () => {
  test("并入 EntryKinds 的新行走通用逻辑，展示文本有保底", () => {
    const uiRow: Entry = { kind: "surface", id: "u1", markup: { component: "panel" } };
    const state: TranscriptState = { ...emptyTranscript(), entries: [uiRow] };
    // 摆放与渲染保底：原样出来，展示文本取不到就是空串
    const rows = transcriptRows(state);
    expect(rows).toEqual([uiRow]);
    expect(entryText(rows[0]!)).toBe("");
    // 自带 text 的行种类，展示文本原样可读
    const rich: Entry = { kind: "surface", id: "u2", text: "面板", markup: {} };
    expect(entryText(rich)).toBe("面板");
    // 与工具卡混合时，既有收窄照常工作
    const card: Entry = { kind: "tool", id: "t1", toolCallId: "t1", title: "read", status: "completed", output: "", diffs: [] };
    const mixed: TranscriptState = { ...emptyTranscript(), entries: [uiRow, card] };
    const tools = mixed.entries.filter((row) => row.kind === "tool");
    expect(tools).toHaveLength(1);
    expect((tools[0] as ToolEntry).toolCallId).toBe("t1");
  });
});

// --- 行缓存 -------------------------------------------------------------------

describe("transcriptRows 的身份缓存", () => {
  test("同一状态多次取行是同一数组（一次渲染多处读不做重复全量 map）", () => {
    const root = userEntry("第一条", null);
    const state = mergeSnapshot(emptyTranscript(), visibleBranch([root], root.id));
    const first = transcriptRows(state);
    const second = transcriptRows(state);
    expect(second).toBe(first);
    // 行内容不变
    expect(first).toHaveLength(1);
    expect(entryText(first[0]!)).toBe("第一条");
  });

  test("带草稿的状态同样按身份缓存；状态换新对象即重算", () => {
    const root = userEntry("问", null);
    const base = mergeSnapshot(emptyTranscript(), visibleBranch([root], root.id));
    const drafting = reduceEvent(base, { type: "message_start", message: assistantMessage([]) } as JsonAgentSessionEvent);
    const withDelta = reduceEvent(drafting, text("写一半"));
    expect(withDelta).not.toBe(drafting);
    const rows1 = transcriptRows(withDelta);
    const rows2 = transcriptRows(withDelta);
    expect(rows2).toBe(rows1);
    expect(rows1.some((row) => row.kind === "assistant" && row.text === "写一半")).toBe(true);
    // 新状态对象 → 新数组（内容跟随新状态）
    const afterMore = reduceEvent(withDelta, text("又一句"));
    const rows3 = transcriptRows(afterMore);
    expect(rows3).not.toBe(rows1);
    expect(rows3.some((row) => row.kind === "assistant" && row.text === "写一半又一句")).toBe(true);
  });

  test("无状态返回稳定的空数组", () => {
    expect(transcriptRows(undefined)).toBe(transcriptRows(undefined));
    expect(transcriptRows(undefined)).toEqual([]);
  });
});

// --- 模型切换分隔行（issues-1209 #3） -------------------------------------------
//
// 事实面（对照 Pi SDK 1.5.0 与 pi-harness 的 runtime-model-switch 回归）：
// - setModel 在切换当刻就落 model_change 条目（带当时的 timestamp），不做同值
//   判断；正在流式的那条回复要到 message_end 才落消息条目——所以落盘顺序是
//   「切换在前、在途消息在后」。
// - 助手消息的 timestamp 是它开始的时刻（请求发出时写入，之后不改）。
// 于是「在途」= 开始时刻早于切换时刻；分隔行只落在切换之后才开始的第一条
// 助手行上方。

function modelChangeEntry(parentId: string | null, modelId: string, at?: number, provider = "anthropic"): SessionEntry {
  return {
    type: "model_change",
    id: entryId(),
    parentId,
    timestamp: new Date(at ?? nextTs()).toISOString(),
    provider,
    modelId,
  } as unknown as SessionEntry;
}

/** 行序列速记：assistant:<model>（草稿加注）、model:<provider>/<id>、其余给 kind */
function outline(state: TranscriptState): string[] {
  return rowsOf(state).map((row) => {
    if (row.kind === "model") return `model:${row.provider}/${row.modelId}`;
    if (row.kind === "assistant") return `assistant:${row.pi?.model?.id ?? "?"}${row.pi?.settled ? "" : "(draft)"}`;
    return row.kind;
  });
}

function replay(entries: SessionEntry[]): TranscriptState {
  return visibleBranch(entries, entries[entries.length - 1]!.id).reduce((state, entry) => reduceEntry(state, entry), emptyTranscript());
}

/** 助手消息的线上事件；message_start 与随后的 message_end 带同一个消息对象 */
function assistantEvent(type: "message_start" | "message_end", message: Record<string, unknown>): JsonAgentSessionEvent {
  return { type, message } as JsonAgentSessionEvent;
}

describe("模型切换分隔行（issues-1209 #3）", () => {
  test("切换后新模型的首条回复上方出分隔行：行 id 取条目 id，没有可搜的文本，重放不重复", () => {
    const ask = userEntry("问", null);
    const first = assistantEntry(ask.id, [{ type: "text", text: "旧模型的答复" }]);
    const change = modelChangeEntry(first.id, "claude-y");
    const again = userEntry("再问", change.id);
    const second = assistantEntry(again.id, [{ type: "text", text: "新模型的答复" }], { model: "claude-y" });
    const state = replay([ask, first, change, again, second]);
    // 切换之后用户又发了一条：消息留在分隔行上方，分隔行紧贴新模型的回复
    expect(outline(state)).toEqual(["user", "assistant:claude-x", "user", "model:anthropic/claude-y", "assistant:claude-y"]);
    const row = state.entries[3] as ModelChangeEntry;
    expect(row.id).toBe(change.id);
    expect(row.pi?.entryId).toBe(change.id);
    expect(entryText(row)).toBe("");
    expect(state.pendingModel).toBeUndefined();
    // 同一条目再到达一次（entry_appended 跟在快照之后）：不重复
    expect(reduceEntry(state, change)).toBe(state);
  });

  test("运行中切换：切换当刻在流式的那条回复与它的工具卡留在分隔行上方", () => {
    const ask = userEntry("跑一下", null);
    const change = modelChangeEntry(ask.id, "claude-y");
    const inflight = assistantEntry(change.id, [
      { type: "text", text: "先看一眼" },
      { type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "/a" } },
    ]);
    // 切换发生在它流式期间：开始时刻在前，切换时刻在后
    change.timestamp = new Date(messageOf(inflight).timestamp! + 500).toISOString();
    const result = toolResultEntry(inflight.id, "toolu_1", "内容");
    const next = assistantEntry(result.id, [{ type: "text", text: "换模型后的结论" }], { model: "claude-y" });
    const state = replay([ask, change, inflight, result, next]);
    expect(outline(state)).toEqual(["user", "assistant:claude-x", "tool", "model:anthropic/claude-y", "assistant:claude-y"]);
  });

  test("切换后还没有新模型的回复：分隔行排在转录末尾，先不占 entries", () => {
    const ask = userEntry("问", null);
    const first = assistantEntry(ask.id, [{ type: "text", text: "答复" }]);
    const change = modelChangeEntry(first.id, "claude-y");
    const waiting = replay([ask, first, change]);
    expect(outline(waiting)).toEqual(["user", "assistant:claude-x", "model:anthropic/claude-y"]);
    expect(waiting.entries.map((row) => row.kind)).toEqual(["user", "assistant"]);
    expect(waiting.pendingModel?.row.id).toBe(change.id);
    expect(waiting.pendingModel?.at).toBe(Date.parse(change.timestamp));
    expect(waiting.pendingModel?.confirmed).toBe(true);
  });

  test("不是见条目就画：会话开头的初始选择、重选当前模型、选了又切回都不成行", () => {
    // 新建会话时恢复上次的选型：会话开头就是一条 model_change，之前没有任何产出
    const initial = modelChangeEntry(null, "claude-x");
    const ask = userEntry("问", initial.id);
    const first = assistantEntry(ask.id, [{ type: "text", text: "答复" }]);
    const reselect = modelChangeEntry(first.id, "claude-x");
    const away = modelChangeEntry(reselect.id, "claude-y");
    const back = modelChangeEntry(away.id, "claude-x");
    const state = replay([initial, ask, first, reselect, away, back]);
    expect(outline(state)).toEqual(["user", "assistant:claude-x"]);
    expect(state.pendingModel).toBeUndefined();
    // 会话开头：条目到了、首条回复还没来——它是不是初始选择要等那条回复来定，
    // 定下来之前不画
    const beforeFirst = replay([initial, ask]);
    expect(outline(beforeFirst)).toEqual(["user"]);
    expect(beforeFirst.pendingModel?.confirmed).toBe(false);
  });

  test("选择没变就不重画：分隔行之后重选同一个不成行（路由模型的回复记的是物理模型，按时间也认）", () => {
    const ask = userEntry("问", null);
    const first = assistantEntry(ask.id, [{ type: "text", text: "答复" }]);
    const change = modelChangeEntry(first.id, "auto");
    const again = userEntry("再问", change.id);
    // auto 是路由型选择：回复的 provider/model 是路由到的物理模型 claude-x
    const routed = assistantEntry(again.id, [{ type: "text", text: "路由后的答复" }]);
    const reselect = modelChangeEntry(routed.id, "auto");
    const state = replay([ask, first, change, again, routed, reselect]);
    expect(outline(state)).toEqual(["user", "assistant:claude-x", "user", "model:anthropic/auto", "assistant:claude-x"]);
    expect(state.pendingModel).toBeUndefined();
  });

  test("流式中：切换之后开始的草稿画在分隔行下方，切换当刻在流式的旧草稿画在上方；定稿即落成行", () => {
    const ask = userEntry("问", null);
    const base = replay([ask]);
    const inflightStart = nextTs();
    const switchAt = inflightStart + 500;
    const streaming = reduceEvent(base, assistantEvent("message_start", assistantMessage([], { timestamp: inflightStart })));
    const switched = reduceEvent(
      streaming,
      { type: "entry_appended", entry: modelChangeEntry(ask.id, "claude-y", switchAt) } as JsonAgentSessionEvent,
    );
    // 旧模型的在途草稿在分隔行上方，分隔行排在末尾
    expect(outline(switched)).toEqual(["user", "assistant:claude-x(draft)", "model:anthropic/claude-y"]);
    const inflightDone = reduceEvent(
      switched,
      assistantEvent("message_end", assistantMessage([{ type: "text", text: "在途的那条收口" }], { timestamp: inflightStart })),
    );
    expect(outline(inflightDone)).toEqual(["user", "assistant:claude-x", "model:anthropic/claude-y"]);
    // 新模型开始回复：分隔行紧贴它的草稿上方
    const nextStart = nextTs();
    const drafting = reduceEvent(
      inflightDone,
      assistantEvent("message_start", assistantMessage([], { model: "claude-y", timestamp: nextStart })),
    );
    expect(outline(drafting)).toEqual(["user", "assistant:claude-x", "model:anthropic/claude-y", "assistant:claude-y(draft)"]);
    const done = reduceEvent(
      drafting,
      assistantEvent("message_end", assistantMessage([{ type: "text", text: "新模型的答复" }], { model: "claude-y", timestamp: nextStart })),
    );
    expect(outline(done)).toEqual(["user", "assistant:claude-x", "model:anthropic/claude-y", "assistant:claude-y"]);
    expect(done.entries.map((row) => row.kind)).toEqual(["user", "assistant", "model", "assistant"]);
    expect(done.pendingModel).toBeUndefined();
  });

  test("两条路同归：同一串事实经事件流与经条目重放得到同一行序；重载合并不重复", () => {
    const ask = userEntry("跑一下", null);
    const change = modelChangeEntry(ask.id, "claude-y");
    const inflight = assistantEntry(change.id, [
      { type: "text", text: "先看一眼" },
      { type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "/a" } },
    ]);
    const inflightStart = messageOf(inflight).timestamp!;
    change.timestamp = new Date(inflightStart + 500).toISOString();
    const result = toolResultEntry(inflight.id, "toolu_1", "内容");
    const next = assistantEntry(result.id, [{ type: "text", text: "换模型后的结论" }], { model: "claude-y" });
    const branch = [ask, change, inflight, result, next];

    // 实时：在途消息先开始流式，切换条目经 entry_appended 到达（SDK 若把它送上事件线）
    let live = replay([ask]);
    const feed = (event: JsonAgentSessionEvent) => {
      live = reduceEvent(live, event);
    };
    const inflightContent = messageOf(inflight).content as Array<Record<string, unknown>>;
    const nextContent = messageOf(next).content as Array<Record<string, unknown>>;
    const nextStart = messageOf(next).timestamp!;
    feed(assistantEvent("message_start", assistantMessage([], { timestamp: inflightStart })));
    feed({ type: "entry_appended", entry: change });
    feed(assistantEvent("message_end", assistantMessage(inflightContent, { timestamp: inflightStart })));
    feed({
      type: "message_end",
      message: { role: "toolResult", toolCallId: "toolu_1", toolName: "read", content: [{ type: "text", text: "内容" }], isError: false, timestamp: nextTs() },
    });
    feed(assistantEvent("message_start", assistantMessage([], { model: "claude-y", timestamp: nextStart })));
    feed(assistantEvent("message_end", assistantMessage(nextContent, { model: "claude-y", timestamp: nextStart })));

    const snapshot = replay(branch);
    const expected = ["user", "assistant:claude-x", "tool", "model:anthropic/claude-y", "assistant:claude-y"];
    expect(outline(snapshot)).toEqual(expected);
    expect(outline(live)).toEqual(expected);
    // 重载合并：实时层已落的分隔行与快照重建的同一条按行 id 对上，不重复
    const merged = mergeSnapshot(live, visibleBranch(branch, next.id));
    expect(outline(merged)).toEqual(expected);
    expect(merged.entries.filter((row) => row.kind === "model")).toHaveLength(1);
  });

  test("重载合并：快照还没含这次切换时保留实时的待落点；已含则以快照为准，只画一条", () => {
    const ask = userEntry("问", null);
    const first = assistantEntry(ask.id, [{ type: "text", text: "答复" }]);
    const change = modelChangeEntry(first.id, "claude-y");
    const live = reduceEvent(replay([ask, first]), { type: "entry_appended", entry: change });
    expect(live.pendingModel?.row.id).toBe(change.id);
    // 滞后的快照（切换之前拍的）里没有这条条目：实时的待落点保留
    const stale = mergeSnapshot(live, visibleBranch([ask, first], first.id));
    expect(outline(stale)).toEqual(["user", "assistant:claude-x", "model:anthropic/claude-y"]);
    expect(stale.pendingModel?.row.id).toBe(change.id);
    // 快照已含且新模型已回复：以重建为准，实时的待落点不再多画一条
    const again = userEntry("再问", change.id);
    const second = assistantEntry(again.id, [{ type: "text", text: "新模型的答复" }], { model: "claude-y" });
    const fresh = mergeSnapshot(live, visibleBranch([ask, first, change, again, second], second.id));
    expect(outline(fresh)).toEqual(["user", "assistant:claude-x", "user", "model:anthropic/claude-y", "assistant:claude-y"]);
    expect(fresh.pendingModel).toBeUndefined();
    expect(fresh.entries.filter((row) => row.kind === "model")).toHaveLength(1);
  });
});

// --- skill 调用还原（§6：转录里只显示命令与参数） ------------------------------
//
// Pi SDK 把 /skill:<name> <args> 在 prompt() 里原地展开（_expandSkillCommand），
// 落盘与回放的用户消息都是展开全文。归约在剥批注尾块的同一出口反解：text 只留
// 参数，name/body/location 落 invocation。实时 message_end 与快照条目走同一条
// settleUserRow，两路同形是构造保证。

/** 照 SDK 的 _expandSkillCommand 原样拼一份展开文本（形状即契约） */
function expandLikeSdk(name: string, location: string, baseDir: string, body: string, args: string): string {
  const block = `<skill name="${name}" location="${location}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`;
  return args ? `${block}\n\n${args}` : block;
}

describe("skill 调用还原（§6）", () => {
  const EXPANDED = expandLikeSdk(
    "review",
    "/home/x/.pi/skills/review/SKILL.md",
    "/home/x/.pi/skills/review",
    "先读 src/，再按步骤检查。\n1. 看清单\n2. 出报告",
    "修复登录页",
  );
  const INVOCATION = {
    name: "review",
    args: "修复登录页",
    body: "先读 src/，再按步骤检查。\n1. 看清单\n2. 出报告",
    location: "/home/x/.pi/skills/review/SKILL.md",
  };

  test("message_end 带展开文本：行 text 是参数，invocation 全量（name/body/location）", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, { type: "message_end", message: { role: "user", content: EXPANDED, timestamp: 1000 } } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(1);
    const row = state.entries[0] as unknown as UserEntry;
    expect(row.id).toBe("user:1000");
    expect(row.text).toBe("修复登录页");
    expect(row.invocation).toEqual(INVOCATION);
  });

  test("快照条目路径还原出同一行：两路逐字段相同", () => {
    const entry = userEntry(EXPANDED, null);
    const state = reduceEntry(emptyTranscript(), entry);
    const fromSnapshot = state.entries[0] as unknown as UserEntry;
    expect(fromSnapshot.text).toBe("修复登录页");
    expect(fromSnapshot.invocation).toEqual(INVOCATION);
    // 实时路（message_end）与快照路（reduceEntry）对同一文本产出同一行内容
    const live = reduceEvent(
      emptyTranscript(),
      { type: "message_end", message: { role: "user", content: EXPANDED, timestamp: messageOf(entry).timestamp } } as JsonAgentSessionEvent,
    );
    expect(fromSnapshot).toEqual({ ...(live.entries[0] as unknown as UserEntry), pi: fromSnapshot.pi });
  });

  test("裸命令（无参数）：text 空串但行仍在，invocation.args 也是空串", () => {
    const wire = expandLikeSdk("review", "/l/SKILL.md", "/l", "正文", "");
    const state = reduceEvent(
      emptyTranscript(),
      { type: "message_end", message: { role: "user", content: wire, timestamp: 1000 } } as JsonAgentSessionEvent,
    );
    expect(state.entries.length).toBe(1);
    const row = state.entries[0] as unknown as UserEntry;
    expect(row.text).toBe("");
    expect(row.invocation).toEqual({ name: "review", args: "", body: "正文", location: "/l/SKILL.md" });
  });

  test("普通文本与未知技能的透传原样成行，不带 invocation", () => {
    for (const content of ["普通消息", "/skill:nope 参数", "/skill:nope"]) {
      const state = reduceEvent(
        emptyTranscript(),
        { type: "message_end", message: { role: "user", content, timestamp: 1000 } } as JsonAgentSessionEvent,
      );
      const row = state.entries[0] as unknown as UserEntry;
      expect(row.text).toBe(content);
      expect(row.invocation).toBeUndefined();
    }
  });

  test("照样子写的文本（形状某处不像）不误认：整段按普通消息显示", () => {
    // 模型仿写的 <skill> 块：说明行缺句点，端到端对不上就不吃正文
    const lookalike = '<skill name="review" location="/l">\nReferences are relative to /l\n\n正文\n</skill>\n\n参数';
    const state = reduceEvent(
      emptyTranscript(),
      { type: "message_end", message: { role: "user", content: lookalike, timestamp: 1000 } } as JsonAgentSessionEvent,
    );
    expect((state.entries[0] as unknown as UserEntry).text).toBe(lookalike);
    expect((state.entries[0] as unknown as UserEntry).invocation).toBeUndefined();
  });

  test("展开文本带批注尾块：先剥尾块再还原调用——quotes 在、text 是参数", () => {
    const wire = `${EXPANDED}\n\n# userselect:\n\`\`\`userselect\n[{"text":"出报告"}]\n\`\`\``;
    const state = reduceEvent(
      emptyTranscript(),
      { type: "message_end", message: { role: "user", content: wire, timestamp: 1000 } } as JsonAgentSessionEvent,
    );
    expect(state.entries.length).toBe(1);
    const row = state.entries[0] as unknown as UserEntry;
    expect(row.text).toBe("修复登录页");
    expect(row.quotes).toEqual([{ text: "出报告" }]);
    expect(row.invocation).toEqual(INVOCATION);
  });

  test("乐观行（name/args 的猜测）被认领：整行按落盘文本重建，invocation 补齐 body/location", () => {
    let state = emptyTranscript();
    state = {
      ...state,
      entries: [{ kind: "user", id: "pending:1", text: "修复登录页", invocation: { name: "review", args: "修复登录页" } }],
    };
    state = reduceEvent(state, { type: "message_end", message: { role: "user", content: EXPANDED, timestamp: 1000 } } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(1);
    const row = state.entries[0] as unknown as UserEntry;
    expect(row.id).toBe("user:1000");
    expect(row.text).toBe("修复登录页");
    expect(row.invocation).toEqual(INVOCATION);
    expect(row.pi).toEqual({ at: 1000, settled: true });
  });

  test("乐观行猜错了（SDK 透传未知技能）：认领时以落盘文本为准，猜测的 invocation 撤掉", () => {
    let state = emptyTranscript();
    state = {
      ...state,
      entries: [{ kind: "user", id: "pending:1", text: "参数", invocation: { name: "nope", args: "参数" } }],
    };
    state = reduceEvent(state, { type: "message_end", message: { role: "user", content: "/skill:nope 参数", timestamp: 1000 } } as JsonAgentSessionEvent);
    expect(state.entries.length).toBe(1);
    const row = state.entries[0] as unknown as UserEntry;
    expect(row.id).toBe("user:1000");
    expect(row.text).toBe("/skill:nope 参数");
    expect(row.invocation).toBeUndefined();
  });
});

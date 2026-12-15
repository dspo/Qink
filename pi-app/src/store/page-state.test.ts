/**
 * 页面状态（store/page-state.ts）：页面被卸载（隐藏即卸载）或重载后还要接着用的
 * 东西，经宿主 SheetBridge.pageState（假桥的同名字段）读写。
 *
 * 锁住四件事：
 * - composer 未完成的输入（草稿 / 批注 / 就绪附件 / 节草稿 / 派发草稿）落进桥的
 *   pageState；换一座桥（新页面）带着这份文本回来 → 还原；
 * - 失败的消息行（pending: 乐观行）与错误文案落进 pageState，重载并等快照落定
 *   后仍在转录里、错误与「中断」态还在；retrySession 重发它们（文本 + 图片 +
 *   批注尾块），失败行被新的乐观行取代；
 * - 空快照写空串（清掉的草稿重载后不复活）、什么也没变不重复写；
 * - 坏文档 / 版本不对整份忽略，不抛。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { FakeSessionBridge } from "../bridge/fake";
import { bindBridge, interruptMessage, resetStore, retrySession, send, viewFor } from "./sessions";
import {
  appendSelectionComment,
  resetSelectionComments,
  selectionCommentsFor,
} from "./selection-comments";
import { composerFor, setComposerDraft } from "./composer";
import { transcriptRows } from "./transcript";

const SESSION = "11111111-2222-3333-4444-555555555555";

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 视图侧（失败行/错误）的落盘走去抖 200ms：等它落定 */
function settlePersist(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 260));
}

const STATE_DATA = {
  model: null,
  thinkingLevel: "off",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "all",
  followUpMode: "all",
  sessionId: SESSION,
  sessionName: "测试会话",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};

/** 回注一条成功应答给 bridge 上最后发出的指定命令 */
function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

async function loadSnapshot(bridge: FakeSessionBridge): Promise<void> {
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
}

/** 一条 prompt 失败：回 success:false，store 落「中断 + 错误文案」，乐观行留着 */
async function failPrompt(bridge: FakeSessionBridge, error = "没有凭据"): Promise<void> {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "prompt")!;
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: "prompt", success: false, error }));
  await tick();
}

/** 模拟页面重载：模块 store 从零开始（resetStore 是测试缝），桥换成新的一座、
 * 带着宿主槽里那份 pageState 回来 */
function reloadBridge(carried: string): FakeSessionBridge {
  resetStore();
  const bridge = new FakeSessionBridge(SESSION);
  bridge.pageState = carried;
  bindBridge(bridge);
  return bridge;
}

beforeEach(() => {
  resetStore();
  resetSelectionComments();
});

describe("页面状态：composer 未完成的输入跨重载", () => {
  test("草稿与批注立即落进桥的 pageState；换桥重载后草稿、批注原样回来", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge);
    // 什么也没改：不写（stay 空串）
    expect(bridge.pageState).toBe("");
    expect(bridge.pageStateWrites).toBe(0);

    setComposerDraft(SESSION, "写到一半的草稿");
    // 草稿写入即落（不设去抖窗口：页面随时可能被卸载）
    expect(bridge.pageState).toContain('"draft":"写到一半的草稿"');
    expect(bridge.pageStateWrites).toBe(1);
    // 同值重写不重复发（effect 里比对快照文本）
    setComposerDraft(SESSION, "写到一半的草稿");
    expect(bridge.pageStateWrites).toBe(1);

    appendSelectionComment(SESSION, { messageId: "row-1", text: "被选的原文", comment: "这句要改" });
    expect(bridge.pageState).toContain("被选的原文");
    expect(bridge.pageState).toContain("这句要改");

    const carried = bridge.pageState;
    const fresh = reloadBridge(carried);
    // 草稿与批注作用域回来了（新页面起手就能接着发）
    expect(composerFor(SESSION).draft).toBe("写到一半的草稿");
    const quotes = selectionCommentsFor(SESSION);
    expect(quotes).toHaveLength(1);
    expect(quotes[0]).toMatchObject({ text: "被选的原文", comment: "这句要改", messageId: "row-1" });
    // 还原之后新追加的批注不撞号
    const appended = appendSelectionComment(SESSION, { messageId: "row-2", text: "另一段", comment: "再改" });
    expect(appended.ok).toBe(true);
    if (appended.ok) {
      const ids = selectionCommentsFor(SESSION).map((item) => item.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
    expect(fresh.pageState).not.toBe("");
  });

  test("清掉草稿后写空串：重载不会把已经清掉的草稿演回来", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge);
    setComposerDraft(SESSION, "临时");
    expect(bridge.pageState).not.toBe("");
    setComposerDraft(SESSION, "");
    expect(bridge.pageState).toBe("");
  });

  test("坏文档 / 版本不对：整份忽略不抛，正常起话", async () => {
    const bridge = reloadBridge("{不是 JSON");
    await loadSnapshot(bridge);
    expect(viewFor(SESSION)!.loaded).toBe(true);
    expect(composerFor(SESSION).draft).toBe("");
    const old = reloadBridge(JSON.stringify({ v: 99, composer: { draft: "旧版" } }));
    await loadSnapshot(old);
    expect(composerFor(SESSION).draft).toBe("");
  });

  test("就绪附件 / 节草稿 / 派发草稿也能跨重载（纯 UI 态不存）", async () => {
    const doc = {
      v: 1,
      composer: {
        draft: "带图",
        attachments: [{ id: "image:7", image: { type: "image", mimeType: "image/png", data: "AAAA" } }],
        planAddDrafts: { main: "追加一条" },
        dispatch: { agent: "explorer", task: "查一下", model: "acme/one", thinking: "high" },
      },
      quotes: [],
    };
    const bridge = reloadBridge(JSON.stringify(doc));
    await loadSnapshot(bridge);
    const composer = composerFor(SESSION);
    expect(composer.draft).toBe("带图");
    expect(composer.attachments).toHaveLength(1);
    expect(composer.attachments[0]).toMatchObject({ id: "image:7", status: "ready" });
    if (composer.attachments[0].status === "ready") {
      expect(composer.attachments[0].image).toMatchObject({ mimeType: "image/png", data: "AAAA" });
    }
    expect(composer.planAddDrafts).toEqual({ main: "追加一条" });
    expect(composer.dispatchAgent).toBe("explorer");
    expect(composer.dispatchTask).toBe("查一下");
    expect(composer.dispatchModel).toBe("acme/one");
    expect(composer.dispatchThinking).toBe("high");
    // 纯 UI 态不跨重载
    expect(composer.openSection).toBeNull();
    expect(composer.planInline).toBeNull();
  });
});

/** 快照里的一条用户消息条目（同文；用于「后端其实已受理」的场景） */
function userEntry(id: string, text: string): Record<string, unknown> {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-15T00:00:00.000Z",
    message: { role: "user", content: text, timestamp: 1764200000000 },
  };
}

describe("页面状态：失败的消息行跨重载并可重试", () => {
  test("失败行与错误文案落进 pageState；重载 + 快照后行仍在转录、错误与中断态回挂", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge);
    appendSelectionComment(SESSION, { messageId: "r1", text: "这段原文", comment: "批注" });
    send("带批注的消息", [], selectionCommentsFor(SESSION));
    await failPrompt(bridge, "session not opened");
    const view = viewFor(SESSION)!;
    expect(view.error).toBe("session not opened");
    expect(view.interrupted).toBe(true);
    await settlePersist();
    expect(bridge.pageState).toContain("带批注的消息");
    expect(bridge.pageState).toContain("session not opened");

    // 页面重载：新页面、同一份 pageState；快照是空的（那条消息从未被后端受理）
    const fresh = reloadBridge(bridge.pageState);
    await loadSnapshot(fresh);
    const restored = viewFor(SESSION)!;
    expect(restored.loaded).toBe(true);
    const rows = transcriptRows(restored.transcript);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "user", text: "带批注的消息" });
    expect((rows[0] as { quotes?: Array<{ text: string; comment?: string }> }).quotes).toEqual([
      { text: "这段原文", comment: "批注" },
    ]);
    // 失败态同形回挂：错误行 + 重试（会话态 interrupted）
    expect(restored.error).toBe("session not opened");
    expect(restored.interrupted).toBe(true);
    expect(restored.sessionState).toBe("interrupted");
  });

  test("retrySession 重发失败行：撤下失败行与错误，按原文重发（批注拼尾块），重新落乐观行", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge);
    appendSelectionComment(SESSION, { messageId: "r1", text: "这段原文", comment: "批注" });
    send("带批注的消息", [], selectionCommentsFor(SESSION));
    await failPrompt(bridge, "session not opened");
    await settlePersist();

    const fresh = reloadBridge(bridge.pageState);
    await loadSnapshot(fresh);
    expect(viewFor(SESSION)!.error).toBe("session not opened");
    const sentBefore = fresh.sent.length;
    await retrySession(SESSION);
    const resent = fresh.sent.slice(sentBefore).map((line) => JSON.parse(line));
    const prompts = resent.filter((command) => command.type === "prompt");
    expect(prompts).toHaveLength(1);
    // 正文 + userselect 尾块（批注随消息带回去）
    expect(prompts[0].message).toContain("带批注的消息");
    expect(prompts[0].message).toContain("# userselect:");
    expect(prompts[0].message).toContain("这段原文");
    expect(prompts[0].message).toContain("批注");
    // 错误与中断位清掉，新的乐观行落回转录
    const view = viewFor(SESSION)!;
    expect(view.error).toBeUndefined();
    expect(view.interrupted).toBe(false);
    const rows = transcriptRows(view.transcript);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "user", text: "带批注的消息" });
  });

  test("流式中的乐观行不算失败行：不落进 pageState（免得重载后与已受理的消息两行并存）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge);
    send("正在流式中的消息");
    expect(viewFor(SESSION)!.streaming).toBe(true);
    await settlePersist();
    expect(bridge.pageState).toBe("");
  });

  test("重载后后端其实已受理（快照里有同文用户行）：恢复的行被对掉，不重复也不挂旧错", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge);
    send("同一条消息");
    await failPrompt(bridge, "session not opened");
    await settlePersist();
    expect(bridge.pageState).toContain("同一条消息");

    const fresh = reloadBridge(bridge.pageState);
    respond(fresh, "get_state", STATE_DATA);
    respond(fresh, "get_entries", { entries: [userEntry("e1", "同一条消息")], leafId: "e1" });
    await tick();
    const view = viewFor(SESSION)!;
    expect(view.loaded).toBe(true);
    const rows = transcriptRows(view.transcript);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "user", text: "同一条消息" });
    expect(rows[0]!.id.startsWith("pending:")).toBe(false);
    // 全部已受理 → 不算失败态：不挂错误、不中断
    expect(view.error).toBeUndefined();
    expect(view.interrupted).toBe(false);
  });

  test("快照没落定（快照失败）时 retrySession 走重取快照而不是重发失败行；快照落定后失败态才挂回", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge);
    send("带批注的消息");
    await failPrompt(bridge, "session not opened");
    await settlePersist();

    const fresh = reloadBridge(bridge.pageState);
    // 快照两条都失败（未 loaded）：错误面是快照错误，失败行还只躺在转录里
    for (const type of ["get_state", "get_entries"]) {
      const line = fresh.sent.findLast((candidate) => JSON.parse(candidate).type === type)!;
      fresh.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: type, success: false, error: "快照超时" }));
    }
    await tick();
    expect(viewFor(SESSION)!.loaded).toBe(false);
    expect(viewFor(SESSION)!.error).toBe("快照超时");

    // 重试：不重发 prompt，重取快照
    const before = fresh.sent.length;
    const retrying = retrySession(SESSION);
    await tick();
    const types = fresh.sent.slice(before).map((line) => JSON.parse(line).type);
    expect(types).not.toContain("prompt");
    expect(types).toContain("get_state");
    expect(types).toContain("get_entries");
    respond(fresh, "get_state", STATE_DATA);
    respond(fresh, "get_entries", { entries: [], leafId: null });
    await retrying;
    const view = viewFor(SESSION)!;
    expect(view.loaded).toBe(true);
    // 快照落定后恢复的失败态才挂回（未被快照失败提前消耗）
    expect(view.error).toBe("session not opened");
    expect(view.interrupted).toBe(true);
    expect(transcriptRows(view.transcript)).toHaveLength(1);
  });

  test("坏文档的字段级容错：quotes / failed.rows 形状不对的项丢掉，不抛", async () => {
    const doc = {
      v: 1,
      quotes: "not-an-array",
      failed: { rows: [null, 42, { text: 7 }, { text: "好的一条" }] },
    };
    const bridge = reloadBridge(JSON.stringify(doc));
    await loadSnapshot(bridge);
    const view = viewFor(SESSION)!;
    expect(view.loaded).toBe(true);
    const rows = transcriptRows(view.transcript);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "user", text: "好的一条" });
  });

  test("失败态里的 queued 行（打断失败留下）同样落盘、重载后可重试", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge);
    // 让视图进流式（agent_start），打断道由此走 interruptBusy（乐观行标 queued）
    bridge.pushLine(JSON.stringify({ type: "agent_start" }));
    await tick();
    expect(viewFor(SESSION)!.streaming).toBe(true);
    interruptMessage("打断发的消息");
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/interrupt")!;
    bridge.pushLine(
      JSON.stringify({ id: JSON.parse(line).id, type: "response", command: "_zu/interrupt", success: false, error: "打断失败" }),
    );
    await tick();
    const view = viewFor(SESSION)!;
    expect(view.interrupted).toBe(true);
    expect(view.error).toBe("打断失败");
    await settlePersist();
    expect(bridge.pageState).toContain("打断发的消息");
    expect(bridge.pageState).toContain('"queued":true');

    const fresh = reloadBridge(bridge.pageState);
    await loadSnapshot(fresh);
    expect(viewFor(SESSION)!.error).toBe("打断失败");
    const before = fresh.sent.length;
    await retrySession(SESSION);
    const prompts = fresh.sent
      .slice(before)
      .map((candidate) => JSON.parse(candidate))
      .filter((command) => command.type === "prompt");
    expect(prompts.map((command) => command.message)).toEqual(["打断发的消息"]);
  });

  test("没有失败行时 retrySession 仍是「重取快照」的既有语义（不重发）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    await loadSnapshot(bridge);
    const before = bridge.sent.length;
    const retrying = retrySession(SESSION);
    await tick();
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await retrying;
    const types = bridge.sent.slice(before).map((line) => JSON.parse(line).type);
    expect(types).toContain("get_state");
    expect(types).toContain("get_entries");
    expect(types).not.toContain("prompt");
    expect(viewFor(SESSION)!.loaded).toBe(true);
  });
});
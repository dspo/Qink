/**
 * 运行中发送三态的客户端暂存状态机单测：排队自动投递、手动停止暂停/恢复、
 * 引导注入道对账、转换/删除/编辑/立即发送/fast-track，经假桥走完整链路。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { FakeSessionBridge } from "../bridge/fake";
import { resetSelectionComments, sentSelectionCommentsFor, type SelectionCommentItem } from "./selection-comments";
import {
  bindBridge,
  clearStaging,
  fastTrackFirst,
  interruptMessage,
  queueMessage,
  removeEntry,
  resetStore,
  send,
  sendEntryNow,
  stagingFor,
  steerMessage,
  stop,
  takeEntryForEdit,
  toggleEntrySteer,
  unbind,
  viewFor,
} from "./sessions";

const SESSION = "staging-session";

const STATE_DATA = {
  model: { id: "claude-x", name: "Claude X", api: "anthropic-messages", provider: "anthropic", baseUrl: "https://example.invalid", input: ["text"], cost: {}, contextWindow: 200000, maxTokens: 8192, reasoning: true },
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

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function sentTypes(bridge: FakeSessionBridge): string[] {
  return bridge.sent.map((line) => (JSON.parse(line) as { type: string }).type);
}

function sentOf(bridge: FakeSessionBridge, type: string): Array<Record<string, unknown>> {
  return bridge.sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((m) => m.type === type);
}

/** 对最近一条某类命令回应答（success 可置 false 模拟失败） */
function respond(bridge: FakeSessionBridge, type: string, data: unknown, success = true): void {
  const line = bridge.sent.findLast((candidate) => (JSON.parse(candidate) as { type: string }).type === type);
  if (!line) throw new Error(`桥上没有发出过 ${type}`);
  const command = JSON.parse(line) as { id?: string };
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: type, success, ...(success ? { data } : { error: "failed" }) }));
}

async function mountSnapshot(): Promise<FakeSessionBridge> {
  const bridge = new FakeSessionBridge(SESSION);
  bindBridge(bridge);
  bridge.pushLine(JSON.stringify({ id: "s", type: "response", command: "get_state", success: true, data: STATE_DATA }));
  bridge.pushLine(JSON.stringify({ id: "e", type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } }));
  await tick();
  return bridge;
}

async function mountStreaming(): Promise<FakeSessionBridge> {
  const bridge = await mountSnapshot();
  bridge.pushLine(JSON.stringify({ type: "agent_start" }));
  return bridge;
}

beforeEach(() => resetStore());

describe("排队道：客户端暂存与自动投递", () => {
  test("运行中排队纯暂存（不发 RPC）；turn 正常落定整批发出（issue_8）", async () => {
    const bridge = await mountStreaming();
    queueMessage("第一句");
    queueMessage("第二句");
    queueMessage("第三句");
    expect(sentOf(bridge, "prompt")).toHaveLength(0);
    expect(sentOf(bridge, "follow_up")).toHaveLength(0);
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["第一句", "第二句", "第三句"]);
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    // 整批：队首 prompt 带跑，其余 follow_up；不合并文本、不逐条滴灌
    const prompts = sentOf(bridge, "prompt");
    expect(prompts).toHaveLength(1);
    expect(prompts[0].message).toBe("第一句");
    expect(sentOf(bridge, "follow_up").map((m) => m.message)).toEqual(["第二句", "第三句"]);
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    // wire 序：follow_up 先入队，prompt 最后带跑（纯 followUp 不起 run）
    const types = sentTypes(bridge).filter((t) => t === "prompt" || t === "follow_up");
    expect(types).toEqual(["follow_up", "follow_up", "prompt"]);
    // 多条乐观行粒度保留，按暂存序；都不标 queued（它们是新一轮的输入）
    const rows = viewFor(SESSION)!.transcript.entries.filter((row) => row.kind === "user");
    expect(rows.map((row) => (row as { text: string }).text)).toEqual(["第一句", "第二句", "第三句"]);
    expect(rows.every((row) => !(row as { queued?: boolean }).queued)).toBe(true);
  });

  test("空闲时排队降级为普通发送", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    bridge.pushLine(JSON.stringify({ id: "s", type: "response", command: "get_state", success: true, data: STATE_DATA }));
    bridge.pushLine(JSON.stringify({ id: "e", type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } }));
    await tick();
    queueMessage("直接发");
    expect(sentOf(bridge, "prompt")[0].message).toBe("直接发");
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("被中止的落定不自动投递", async () => {
    const bridge = await mountStreaming();
    queueMessage("留着");
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: true }));
    await tick();
    expect(sentOf(bridge, "prompt")).toHaveLength(0);
    expect(stagingFor(SESSION).entries).toHaveLength(1);
  });
});

describe("手动停止：暂停与恢复", () => {
  test("停止暂停队列（条目保留）；落定不投递；再入队恢复并投递", async () => {
    const bridge = await mountStreaming();
    queueMessage("暂停后保留");
    void stop(); // 暂停旗标同步置位；abort 应答由假桥缺省挂起，不 await
    await tick();
    expect(stagingFor(SESSION).paused).toBe(true);
    expect(sentOf(bridge, "abort")).toHaveLength(1);
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: true }));
    await tick();
    expect(sentOf(bridge, "prompt")).toHaveLength(0);
    expect(stagingFor(SESSION).entries).toHaveLength(1);
    // 再入队＝重新参与：解除暂停
    bridge.pushLine(JSON.stringify({ type: "agent_start" }));
    queueMessage("新的一句");
    expect(stagingFor(SESSION).paused).toBe(false);
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    expect(sentOf(bridge, "prompt")[0].message).toBe("暂停后保留");
  });
});

describe("引导道：steer RPC 与 queue_update 对账", () => {
  test("引导入队即发 steer；queue_update 先确认收录、注入后退休", async () => {
    const bridge = await mountStreaming();
    steerMessage("引导一句");
    expect(sentOf(bridge, "steer")[0].message).toBe("引导一句");
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "引导一句", steer: true, steerAck: false });
    // 后端确认收录
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["引导一句"], followUp: [] }));
    expect(stagingFor(SESSION).entries[0].steerAck).toBe(true);
    // 注入落地：后端队列空了 → 退休
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("刚发 steer 还没收录时不被误判已投递", async () => {
    const bridge = await mountStreaming();
    steerMessage("尚未收录");
    // 一条不含该文本的 queue_update（别的原因触发）：未确认的条目不动
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(1);
    expect(stagingFor(SESSION).entries[0].steerAck).toBe(false);
  });

  test("非打断态：message_start 不另行退休同文多条（退休归 queue_update 一处对账）", async () => {
    const bridge = await mountStreaming();
    steerMessage("同一段话");
    steerMessage("同一段话");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["同一段话", "同一段话"], followUp: [] }));
    // 注入一条：queue_update 对账退休一条（留下另一条）
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["同一段话"], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(1);
    // 同一注入的 message_start 不能把仍在队列里的那条也退休掉
    bridge.pushLine(
      JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "同一段话" }], timestamp: 1 } }),
    );
    expect(stagingFor(SESSION).entries).toHaveLength(1);
  });

  test("steer RPC 的 queued 应答即确认收录：确认 queue_update 丢失也能注入退休", async () => {
    const bridge = await mountStreaming();
    steerMessage("引导一句");
    expect(stagingFor(SESSION).entries[0].steerAck).toBe(false);
    respond(bridge, "steer", { disposition: "queued" });
    await tick();
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ steer: true, steerAck: true });
    // 注入落地：退休（不依赖此前是否收到 confirmation queue_update）
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });
});

describe("停靠区动作：转换/删除/编辑/立即发送/fast-track", () => {
  test("排队→引导发 steer；引导→排队经 _zu/queue/rebuild 摘走", async () => {
    const bridge = await mountStreaming();
    queueMessage("可转换");
    const id = stagingFor(SESSION).entries[0].id;
    toggleEntrySteer(id);
    expect(sentOf(bridge, "steer")[0].message).toBe("可转换");
    expect(stagingFor(SESSION).entries[0].steer).toBe(true);
    // 确认收录后切回排队 → rebuild
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["可转换"], followUp: [] }));
    toggleEntrySteer(id);
    expect(stagingFor(SESSION).entries[0].steer).toBe(false);
    expect(sentOf(bridge, "_zu/queue/rebuild")).toHaveLength(1);
    expect(sentOf(bridge, "_zu/queue/rebuild")[0].entries).toEqual([]);
  });

  test("删除已收录的引导条目经 rebuild 摘走", async () => {
    const bridge = await mountStreaming();
    steerMessage("要删的");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["要删的"], followUp: [] }));
    const id = stagingFor(SESSION).entries[0].id;
    removeEntry(id);
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    expect(sentOf(bridge, "_zu/queue/rebuild")[0].entries).toEqual([]);
  });

  test("编辑取走文本与图片并移除条目", async () => {
    const bridge = await mountStreaming();
    queueMessage("要编辑的", [{ type: "image", data: "QUJD", mimeType: "image/png" }]);
    const id = stagingFor(SESSION).entries[0].id;
    const taken = takeEntryForEdit(id);
    expect(taken).toEqual({ text: "要编辑的", images: [{ type: "image", data: "QUJD", mimeType: "image/png" }] });
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("运行中立即发送＝打断（_zu/interrupt）", async () => {
    const bridge = await mountStreaming();
    queueMessage("立即发");
    const id = stagingFor(SESSION).entries[0].id;
    sendEntryNow(id);
    expect(sentOf(bridge, "_zu/interrupt")[0].message).toBe("立即发");
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("立即发送空闲岔：裸 prompt（不带排队行为）；忙拒升级 _zu/interrupt（review P2-2）", async () => {
    const bridge = await mountStreaming();
    queueMessage("立即发");
    // 陈旧窗口布景：手动停止暂停暂存 → settle 回闲（条目保留、不自动投递），
    // 用户此时点「立即发送」，而引擎本就在跑
    void stop();
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: true }));
    sendEntryNow(stagingFor(SESSION).entries[0].id);
    const prompt = sentOf(bridge, "prompt")[0];
    expect(prompt.message).toBe("立即发");
    expect(prompt.streamingBehavior).toBeUndefined();
    // 忙拒（引擎本就在跑）→ 升级原子接管，不打折成排队；不落错误横幅
    bridge.pushLine(
      JSON.stringify({
        id: prompt.id,
        type: "response",
        command: "prompt",
        success: false,
        error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
      }),
    );
    await tick();
    expect(sentOf(bridge, "_zu/interrupt")[0].message).toBe("立即发");
    expect(viewFor(SESSION)!.error).toBeUndefined();
  });

  test("fast-track 立即发队首", async () => {
    const bridge = await mountStreaming();
    queueMessage("队首");
    queueMessage("队尾");
    fastTrackFirst();
    expect(sentOf(bridge, "_zu/interrupt")[0].message).toBe("队首");
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["队尾"]);
  });

  test("清空暂存：已收录引导经 rebuild 清空", async () => {
    const bridge = await mountStreaming();
    steerMessage("引导");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["引导"], followUp: [] }));
    queueMessage("排队");
    clearStaging();
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    expect(sentOf(bridge, "_zu/queue/rebuild")[0].entries).toEqual([]);
  });
});

describe("打断与解绑", () => {
  test("打断保留队列并恢复暂停", async () => {
    const bridge = await mountStreaming();
    queueMessage("打断后还要发");
    void stop();
    await tick();
    expect(stagingFor(SESSION).paused).toBe(true);
    bridge.pushLine(JSON.stringify({ type: "agent_start" }));
    interruptMessage("打断一句");
    expect(stagingFor(SESSION).paused).toBe(false);
    expect(stagingFor(SESSION).entries).toHaveLength(1);
    expect(sentOf(bridge, "_zu/interrupt")[0].message).toBe("打断一句");
  });

  test("解绑撤下暂存", async () => {
    const bridge = await mountStreaming();
    queueMessage("解绑即清");
    expect(stagingFor(SESSION).entries).toHaveLength(1);
    unbind();
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });
});

describe("评审回归", () => {
  test("①rebuild 在途的中间 queue_update 不误判已确认引导退休；应答后对齐", async () => {
    const bridge = await mountStreaming();
    steerMessage("甲");
    steerMessage("乙");
    steerMessage("丙");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["甲", "乙", "丙"], followUp: [] }));
    expect(stagingFor(SESSION).entries.every((e) => e.steerAck)).toBe(true);
    // 删甲 → rebuild 重放 [乙,丙]，在途标记置位
    const id甲 = stagingFor(SESSION).entries[0]!.id;
    removeEntry(id甲);
    expect(sentOf(bridge, "_zu/queue/rebuild")).toHaveLength(1);
    // 重放中间表 [乙]：丙暂不在表里，但在途期间不得判退休
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["乙"], followUp: [] }));
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["乙", "丙"]);
    // 应答带最终队列 [乙,丙]：对齐后两条都在，标记清除
    respond(bridge, "_zu/queue/rebuild", { steering: ["乙", "丙"] });
    await tick();
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["乙", "丙"]);
    // 标记已清：此后的 queue_update 照常对账（丙注入退休）
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["乙"], followUp: [] }));
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["乙"]);
  });

  test("②引导 RPC 失败标回排队，可经排队道投递，不堵住后续排队", async () => {
    const bridge = await mountStreaming();
    steerMessage("失败的引导");
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ steer: true, steerAck: false });
    // steer 命令失败 → 条目标回排队
    respond(bridge, "steer", undefined, false);
    await tick();
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "失败的引导", steer: false, steerAck: false });
    queueMessage("排队在后");
    // 落定：整批发出（issue_8）——队首（已标回排队）prompt，其余 follow_up
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    expect(sentOf(bridge, "prompt")[0].message).toBe("失败的引导");
    expect(sentOf(bridge, "follow_up").map((m) => m.message)).toEqual(["排队在后"]);
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("①连续删除叠发 rebuild：任一在途都守住对账，末次应答才对齐", async () => {
    const bridge = await mountStreaming();
    steerMessage("甲");
    steerMessage("乙");
    steerMessage("丙");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["甲", "乙", "丙"], followUp: [] }));
    const id甲 = stagingFor(SESSION).entries[0]!.id;
    const id乙 = stagingFor(SESSION).entries[1]!.id;
    removeEntry(id甲); // rebuild1（重放 [乙,丙]）
    removeEntry(id乙); // rebuild2（重放 [丙]），计数 2
    const rebuilds = sentOf(bridge, "_zu/queue/rebuild");
    expect(rebuilds).toHaveLength(2);
    // 两次重放的中间表（含空表）都不得退休丙
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["丙"], followUp: [] }));
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["丙"]);
    // 按 id 依次应答：rebuild1 结算计数 1（不对齐），rebuild2 结算计数 0 对齐 [丙]
    const reply = (id: unknown, steering: string[]) =>
      bridge.pushLine(JSON.stringify({ id, type: "response", command: "_zu/queue/rebuild", success: true, data: { steering } }));
    reply(rebuilds[0].id, ["乙", "丙"]);
    await tick();
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["丙"]);
    reply(rebuilds[1].id, ["丙"]);
    await tick();
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["丙"]);
    // 计数归零后对账恢复：丙注入退休
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("②已确认的引导队首不堵批量（issue_8）：过滤后其余整批发出，引导留给后端", async () => {
    const bridge = await mountStreaming();
    steerMessage("已确认引导");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["已确认引导"], followUp: [] }));
    queueMessage("排队在后");
    queueMessage("排队再后");
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    // 已确认引导过滤掉（后端注入道负责，不重复发）；其余两条整批
    expect(sentOf(bridge, "prompt").map((m) => m.message)).toEqual(["排队在后"]);
    expect(sentOf(bridge, "follow_up").map((m) => m.message)).toEqual(["排队再后"]);
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["已确认引导"]);
  });
});

describe("第二轮评审回归", () => {
  test("N1 打断乐观行标 queued：旧回复的流式行插在它前面，不劈开旧回复", async () => {
    const bridge = await mountStreaming();
    interruptMessage("打断一句");
    const rows = viewFor(SESSION)!.transcript.entries;
    const interruptRow = rows.find((row) => row.kind === "user" && row.text === "打断一句");
    expect(interruptRow).toMatchObject({ kind: "user", queued: true });
  });

  test("N2 纯图片引导（空文本）落排队道，不发 steer、不成幽灵条目", async () => {
    const bridge = await mountStreaming();
    steerMessage("", [{ type: "image", data: "QUJD", mimeType: "image/png" }]);
    expect(sentOf(bridge, "steer")).toHaveLength(0);
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "", steer: false });
    // 落定后经排队道投递（prompt 支持纯图片）
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    expect(sentOf(bridge, "prompt")).toHaveLength(1);
  });

  test("N2 纯图片条目不可转引导（toggle 守卫）", async () => {
    const bridge = await mountStreaming();
    queueMessage("", [{ type: "image", data: "QUJD", mimeType: "image/png" }]);
    const id = stagingFor(SESSION).entries[0]!.id;
    toggleEntrySteer(id);
    expect(stagingFor(SESSION).entries[0].steer).toBe(false);
    expect(sentOf(bridge, "steer")).toHaveLength(0);
  });

  test("N3 rebuild 失败：转回排队的条目回滚 steer+steerAck 并挂错误", async () => {
    const bridge = await mountStreaming();
    steerMessage("甲");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["甲"], followUp: [] }));
    const id = stagingFor(SESSION).entries[0]!.id;
    toggleEntrySteer(id); // 转回排队 → rebuild
    expect(stagingFor(SESSION).entries[0].steer).toBe(false);
    respond(bridge, "_zu/queue/rebuild", undefined, false); // 扩展被关/后端死
    await tick();
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "甲", steer: true, steerAck: true });
    expect(viewFor(SESSION)!.error).toBeTruthy();
  });

  test("N3 rebuild 失败：删除的条目补回（后端仍持有，不静默双送）", async () => {
    const bridge = await mountStreaming();
    steerMessage("要删的");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["要删的"], followUp: [] }));
    const id = stagingFor(SESSION).entries[0]!.id;
    removeEntry(id);
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    respond(bridge, "_zu/queue/rebuild", undefined, false);
    await tick();
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "要删的", steer: true, steerAck: true });
  });

  test("M3 叠发 rebuild 全失败：rollback 并集统一回滚，两条都补回", async () => {
    const bridge = await mountStreaming();
    steerMessage("甲");
    steerMessage("乙");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["甲", "乙"], followUp: [] }));
    const id甲 = stagingFor(SESSION).entries[0]!.id;
    const id乙 = stagingFor(SESSION).entries[1]!.id;
    removeEntry(id甲); // rebuild1
    removeEntry(id乙); // rebuild2
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    const rebuilds = sentOf(bridge, "_zu/queue/rebuild");
    expect(rebuilds).toHaveLength(2);
    const reply = (id: unknown) =>
      bridge.pushLine(JSON.stringify({ id, type: "response", command: "_zu/queue/rebuild", success: false, error: "queue extension unavailable" }));
    reply(rebuilds[0].id);
    await tick();
    // 第一次失败但链未归零：先不回滚（等末次）
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    reply(rebuilds[1].id);
    await tick();
    // 归零且全失败：并集回滚，甲乙都补回 steer+steerAck
    expect(stagingFor(SESSION).entries.map((e) => e.text).sort()).toEqual(["甲", "乙"].sort());
    expect(stagingFor(SESSION).entries.every((e) => e.steer && e.steerAck)).toBe(true);
  });

  test("M3 前败后成：末次成功走 align，不回滚（成功 rebuild 是权威全量）", async () => {
    const bridge = await mountStreaming();
    steerMessage("甲");
    steerMessage("乙");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["甲", "乙"], followUp: [] }));
    const id甲 = stagingFor(SESSION).entries[0]!.id;
    const id乙 = stagingFor(SESSION).entries[1]!.id;
    removeEntry(id甲); // rebuild1（失败）
    removeEntry(id乙); // rebuild2（成功，重放 []）
    const rebuilds = sentOf(bridge, "_zu/queue/rebuild");
    bridge.pushLine(JSON.stringify({ id: rebuilds[0].id, type: "response", command: "_zu/queue/rebuild", success: false, error: "x" }));
    await tick();
    bridge.pushLine(JSON.stringify({ id: rebuilds[1].id, type: "response", command: "_zu/queue/rebuild", success: true, data: { steering: [] } }));
    await tick();
    // 末次成功 align 到 []：甲乙都已摘走，不回滚补回
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });
});

describe("quotes 引导对账（issue_15）", () => {
  beforeEach(() => resetSelectionComments());

  /** 带锚点的批注夹具（recordSent 只收带锚点的，照 selection-comments.test 的口径） */
  function quote(text: string, comment?: string): SelectionCommentItem {
    return {
      id: `sel:${text}`,
      messageId: "assistant:1",
      text,
      anchor: { start: 0, end: text.length, text },
      ...(comment ? { comment } : {}),
    };
  }

  test("quotes-only 引导入队：按 wire 对账补确认→退休，批注记入 sent", async () => {
    const bridge = await mountStreaming();
    const quotes = [quote("被选原文", "点评")];
    steerMessage("", [], quotes);
    const entry = stagingFor(SESSION).entries[0]!;
    expect(entry).toMatchObject({ text: "", steer: true, steerAck: false });
    // wire = 尾块（可见正文为空）：steer RPC 发的是全文，不是空串
    expect(entry.wire).toContain("被选原文");
    expect(entry.wire).toContain("点评");
    expect(sentOf(bridge, "steer")[0].message).toBe(entry.wire);
    // 按可见正文（空串）对不上：不确认——对账口径必须在 wire 上
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [""], followUp: [] }));
    expect(stagingFor(SESSION).entries[0].steerAck).toBe(false);
    // 后端确认收录（按 wire 全文）
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [entry.wire], followUp: [] }));
    expect(stagingFor(SESSION).entries[0].steerAck).toBe(true);
    // 注入落地：退休，冻结的批注转正文灰色标记（sent 投影）
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    const sent = sentSelectionCommentsFor(SESSION);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ id: quotes[0]!.id, messageId: "assistant:1", text: "被选原文", comment: "点评" });
    expect(sent[0]!.anchor).toEqual(quotes[0]!.anchor);
  });

  test("quotes-only 排队条目转引导（toggle 经 wire）：同一对账链补确认→退休", async () => {
    const bridge = await mountStreaming();
    const quotes = [quote("排队批注")];
    queueMessage("", [], quotes);
    const id = stagingFor(SESSION).entries[0]!.id;
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "", steer: false });
    toggleEntrySteer(id);
    const entry = stagingFor(SESSION).entries[0]!;
    expect(entry).toMatchObject({ text: "", steer: true, steerAck: false });
    // 转引导补出 wire（cbd2d0c 修复点）：RPC 带批注尾块，批注不在转换中丢失
    expect(entry.wire).toContain("排队批注");
    expect(sentOf(bridge, "steer")[0].message).toBe(entry.wire);
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [entry.wire], followUp: [] }));
    expect(stagingFor(SESSION).entries[0].steerAck).toBe(true);
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    expect(sentSelectionCommentsFor(SESSION).map((item) => item.id)).toEqual([quotes[0]!.id]);
  });

  test("quotes 引导转回排队 rebuild 失败：回滚 steer+steerAck 且 wire/quotes 不丢，此后可正常退休", async () => {
    const bridge = await mountStreaming();
    const quotes = [quote("回滚批注", "保住")];
    steerMessage("", [], quotes);
    const wire = stagingFor(SESSION).entries[0]!.wire!;
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [wire], followUp: [] }));
    const id = stagingFor(SESSION).entries[0]!.id;
    toggleEntrySteer(id); // 转回排队 → rebuild（重放 []）
    expect(stagingFor(SESSION).entries[0].steer).toBe(false);
    expect(sentOf(bridge, "_zu/queue/rebuild")[0].entries).toEqual([]);
    respond(bridge, "_zu/queue/rebuild", undefined, false);
    await tick();
    // 回滚：后端仍持有，恢复 steer+steerAck；wire 与冻结批注原样保留
    const restored = stagingFor(SESSION).entries[0]!;
    expect(restored).toMatchObject({ text: "", steer: true, steerAck: true, wire });
    expect(restored.quotes).toEqual(quotes);
    expect(viewFor(SESSION)!.error).toBeTruthy();
    // 回滚后对账闭环照常：注入退休 + sent 记录
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    expect(sentSelectionCommentsFor(SESSION).map((item) => item.id)).toEqual([quotes[0]!.id]);
  });
});

describe("打断语义（issue_8）", () => {
  beforeEach(() => resetSelectionComments());

  function quote(text: string, comment?: string): SelectionCommentItem {
    return {
      id: `sel:${text}`,
      messageId: "assistant:1",
      text,
      anchor: { start: 0, end: text.length, text },
      ...(comment ? { comment } : {}),
    };
  }

  test("interrupting 期间 queue_update{[],[]} 不退休 steerAck 条目、quotes 不误记已发送", async () => {
    const bridge = await mountStreaming();
    const quotes = [quote("被选原文", "点评")];
    steerMessage("引导甲", [], quotes);
    const wire = stagingFor(SESSION).entries[0]!.wire!;
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [wire], followUp: [] }));
    expect(stagingFor(SESSION).entries[0].steerAck).toBe(true);
    interruptMessage("停下听我的");
    // park 的 clearQueue 空表：不是注入信号，条目原样保留
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["引导甲"]);
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ steer: true, steerAck: true });
    expect(sentSelectionCommentsFor(SESSION)).toHaveLength(0);
    // restore 的中间表（条目仍在后端）：幂等，不重复不丢
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [wire], followUp: [] }));
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["引导甲"]);
  });

  test("打断轮正常 settle 不立即投递；应答（restore 完成）后对账并整批补投递", async () => {
    const bridge = await mountStreaming();
    steerMessage("引导甲");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["引导甲"], followUp: [] }));
    queueMessage("排队乙");
    queueMessage("排队丙");
    interruptMessage("停下听我的");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    // 打断轮自己的 settle：投递延后到应答（restore 先于应答，防 follow_up 被清）
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    expect(sentOf(bridge, "prompt")).toHaveLength(0);
    expect(sentOf(bridge, "follow_up")).toHaveLength(0);
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["引导甲", "排队乙", "排队丙"]);
    // 应答带 restore 后的引导终表：对账（甲保留）+ 整批补投递（乙 prompt + 丙 follow_up）
    respond(bridge, "_zu/interrupt", { disposition: "started", steering: ["引导甲"] });
    await tick();
    expect(sentOf(bridge, "prompt").map((m) => m.message)).toEqual(["排队乙"]);
    expect(sentOf(bridge, "follow_up").map((m) => m.message)).toEqual(["排队丙"]);
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["引导甲"]);
  });

  test("打断期间新引导被注入：在途不退休，应答终表一次性退休", async () => {
    const bridge = await mountStreaming();
    steerMessage("引导甲");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["引导甲"], followUp: [] }));
    interruptMessage("停下听我的");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    // 打断期间新引导入队：确认收录照常（只补确认、不退休）
    steerMessage("引导乙");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["引导乙"], followUp: [] }));
    expect(stagingFor(SESSION).entries.map((e) => e.steerAck)).toEqual([true, true]);
    // 乙被中断轮注入（空表）：在途期间 queue_update 不退休
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["引导甲", "引导乙"]);
    // 应答终表只有甲（restore 放回）：乙据此退休，甲保留
    respond(bridge, "_zu/interrupt", { disposition: "started", steering: ["引导甲"] });
    await tick();
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["引导甲"]);
  });

  test("打断在途：打断轮内新引导上屏（message_start）即退休，不再滞留到打断应答", async () => {
    const bridge = await mountStreaming();
    const quotes = [quote("被选原文", "点评")];
    interruptMessage("停下听我的");
    steerMessage("打断轮里的引导", [], quotes);
    const entry = stagingFor(SESSION).entries[0]!;
    const wire = entry.wire!;
    // 后端确认收录（打断期间照常补确认）
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [wire], followUp: [] }));
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ steer: true, steerAck: true });
    // 注入：queue_update 空表被 interrupting 压住（既有纪律）
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(1);
    // 上屏（user message_start）＝注入落地：退休，冻结批注记已发送
    bridge.pushLine(
      JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text: wire }], timestamp: 1 } }),
    );
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    expect(sentSelectionCommentsFor(SESSION).map((item) => item.id)).toEqual([quotes[0]!.id]);
    // 迟到的打断应答（终表空）：不重复、无副作用
    respond(bridge, "_zu/interrupt", { disposition: "started", steering: [] });
    await tick();
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("打断消息自身的 message_start 不顶替同文停靠引导：认领跳过，不误退休", async () => {
    const bridge = await mountStreaming();
    steerMessage("同一句");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["同一句"], followUp: [] }));
    interruptMessage("同一句");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    // 打断消息上屏：同文也不退休停靠的那条
    bridge.pushLine(
      JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "同一句" }], timestamp: 1 } }),
    );
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["同一句"]);
    // 应答终表把停靠条目放回：保留
    respond(bridge, "_zu/interrupt", { disposition: "started", steering: ["同一句"] });
    await tick();
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["同一句"]);
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ steer: true, steerAck: true });
  });

  test("打断消息的认领是一次性的：同文后续 message_start（真正注入）照常退休引导", async () => {
    const bridge = await mountStreaming();
    steerMessage("同一句");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["同一句"], followUp: [] }));
    interruptMessage("同一句");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    const userStart = JSON.stringify({
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "同一句" }], timestamp: 1 },
    });
    // 第一条是打断消息自身：认领消耗，不退休停靠条目
    bridge.pushLine(userStart);
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["同一句"]);
    // 第二条是同文引导真正注入上屏：claim 已消耗，这次退休一条
    bridge.pushLine(userStart);
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("嵌套打断：两条打断消息各自认领自己的一条 message_start，之后注入照常退休", async () => {
    const bridge = await mountStreaming();
    steerMessage("引导一句");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["引导一句"], followUp: [] }));
    interruptMessage("打断甲");
    interruptMessage("打断乙");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    const userStart = (text: string) =>
      JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } });
    // 两条打断消息上屏（顺序可换）：都认领跳过，没有误退休
    bridge.pushLine(userStart("打断乙"));
    bridge.pushLine(userStart("打断甲"));
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["引导一句"]);
    // 同文引导随后注入上屏：退休
    bridge.pushLine(userStart("引导一句"));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("打断应答失败：计数归零、条目保留、错误挂视图；此后对账恢复", async () => {
    const bridge = await mountStreaming();
    steerMessage("引导甲");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["引导甲"], followUp: [] }));
    interruptMessage("停下听我的");
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    respond(bridge, "_zu/interrupt", undefined, false);
    await tick();
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["引导甲"]);
    expect(viewFor(SESSION)!.error).toBeTruthy();
    // 计数已归零：此后的 queue_update 照常对账（甲注入退休）
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
  });

  test("打断轮被中止的 settle 不记投递意向：应答后也不投递（暂停保留）", async () => {
    const bridge = await mountStreaming();
    queueMessage("留着");
    interruptMessage("停下听我的");
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: true }));
    await tick();
    respond(bridge, "_zu/interrupt", { disposition: "started", steering: [] });
    await tick();
    expect(sentOf(bridge, "prompt")).toHaveLength(0);
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["留着"]);
  });

  test("批量投递的 quotes：每条独立 wire（尾块各自组装），乐观行带各自批注", async () => {
    const bridge = await mountStreaming();
    const quotesA = [quote("甲原文", "甲点评")];
    const quotesB = [quote("乙原文")];
    queueMessage("第一句", [], quotesA);
    queueMessage("第二句", [], quotesB);
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    const prompt = sentOf(bridge, "prompt")[0].message as string;
    const followUp = sentOf(bridge, "follow_up")[0].message as string;
    expect(prompt).toContain("第一句");
    expect(prompt).toContain("甲原文");
    expect(prompt).not.toContain("乙原文");
    expect(followUp).toContain("第二句");
    expect(followUp).toContain("乙原文");
    expect(followUp).not.toContain("甲原文");
    const rows = viewFor(SESSION)!.transcript.entries.filter((row) => row.kind === "user");
    expect(rows).toHaveLength(2);
    expect((rows[0] as { quotes?: unknown[] }).quotes).toHaveLength(1);
    expect((rows[1] as { quotes?: unknown[] }).quotes).toHaveLength(1);
  });
});

describe("评审收口（issue_8 review）", () => {
  test("意见3：在途未确认引导不入批（防双送），留在暂存等对账结算", async () => {
    const bridge = await mountStreaming();
    steerMessage("在途引导"); // steer RPC 已发出，尚未收到 queue_update 确认
    queueMessage("排队一");
    queueMessage("排队二");
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    // 批量只发排队道：队首 prompt + 其余 follow_up；在途引导不混入
    expect(sentOf(bridge, "prompt").map((m) => m.message)).toEqual(["排队一"]);
    expect(sentOf(bridge, "follow_up").map((m) => m.message)).toEqual(["排队二"]);
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["在途引导"]);
    // steer 信在旧轮 settle 之后才被后端处理（空闲入队）：确认收录
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: ["在途引导"], followUp: [] }));
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ steer: true, steerAck: true });
    // 批量队首起的 run 启动 poll 注入它：退休，且没有第二次发送
    bridge.pushLine(JSON.stringify({ type: "queue_update", steering: [], followUp: [] }));
    expect(stagingFor(SESSION).entries).toHaveLength(0);
    expect(sentOf(bridge, "prompt")).toHaveLength(1);
    expect(sentOf(bridge, "follow_up")).toHaveLength(1);
    expect(sentOf(bridge, "steer")).toHaveLength(1);
  });

  test("意见3：全部条目都是在途引导时不发批（等对账），不产生空 prompt", async () => {
    const bridge = await mountStreaming();
    steerMessage("独苗引导");
    bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false }));
    await tick();
    expect(sentOf(bridge, "prompt")).toHaveLength(0);
    expect(sentOf(bridge, "follow_up")).toHaveLength(0);
    expect(stagingFor(SESSION).entries.map((e) => e.text)).toEqual(["独苗引导"]);
  });

  test("意见6：嵌套打断第一条失败——另一条仍在途，视图不打成 interrupted", async () => {
    const bridge = await mountStreaming();
    interruptMessage("第一条");
    interruptMessage("第二条");
    const interrupts = sentOf(bridge, "_zu/interrupt");
    expect(interrupts).toHaveLength(2);
    expect(viewFor(SESSION)!.streaming).toBe(true);
    // 第一条失败（受理前抛错）：count 减到 1，另一条仍在途
    bridge.pushLine(
      JSON.stringify({ id: interrupts[0].id, type: "response", command: "_zu/interrupt", success: false, error: "boom" }),
    );
    await tick();
    expect(viewFor(SESSION)!.streaming).toBe(true);
    expect(viewFor(SESSION)!.interrupted).toBe(false);
    expect(viewFor(SESSION)!.sessionState).toBe("streaming");
    // 第二条成功：正常结算，视图仍不被打成 interrupted
    bridge.pushLine(
      JSON.stringify({
        id: interrupts[1].id,
        type: "response",
        command: "_zu/interrupt",
        success: true,
        data: { disposition: "started", steering: [] },
      }),
    );
    await tick();
    expect(viewFor(SESSION)!.interrupted).toBe(false);
  });

  test("意见6：单条打断失败仍照常打回 interrupted（无在途时不豁免）", async () => {
    const bridge = await mountStreaming();
    interruptMessage("独一条");
    respond(bridge, "_zu/interrupt", undefined, false);
    await tick();
    expect(viewFor(SESSION)!.streaming).toBe(false);
    expect(viewFor(SESSION)!.interrupted).toBe(true);
    expect(viewFor(SESSION)!.error).toBeTruthy();
  });
});

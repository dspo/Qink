/**
 * 转录行分派的组件测试（v1 的 session.test.tsx「转录行」用例移植）：按 kind
 * 分派到各行组件、testID 对照；装配面经最小 harness（@/ui/list + EntryRow，
 * session-page 的同款接线）跑 store 夹具（FakeSessionBridge + bindBridge）：
 * 行序、流式草稿的行内光标、skill 调用经快照归约的呈现、复制钮的轮末口径
 * （turnFinalReplyIds 的纯函数边界与装配面两处都证）。页脚「等待出词」
 * 的光标归 session-page；这里只证 Caret 的导出面与行内用法。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { FakeSessionBridge } from "@/bridge/fake";
import { bindBridge, resetStore, viewFor } from "@/store/sessions";
import { transcriptRows, type Entry } from "@/store/transcript";
import { setLocale } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { List } from "@/ui/list";
import { EntryRow, Caret, turnFinalReplyIds } from "./entry-row";

const SESSION = "transcript-session";

/** 最小装配：虚拟化 List（session-page 同款 props）逐行渲染 EntryRow。
 * happy-dom 无布局：视口未知时 List 全渲染 */
function TranscriptHarness(props: { sessionId: string }) {
  useReactive();
  const view = () => viewFor(props.sessionId);
  const entries = () => transcriptRows(view()?.transcript);
  const streaming = () => view()?.streaming ?? false;
  return (
    <List testID="session-transcript" each={entries()} keyExtractor={(entry: Entry) => entry.id} estimatedItemSize={72} contentStyle={{ gap: 12 }}>
      {(entry, index) => (
        <EntryRow
          entry={entry}
          streaming={() => streaming() && index() === entries().length - 1 && entry().kind === "assistant"}
          isLast={() => index() === entries().length - 1}
          copyable={() => turnFinalReplyIds(entries(), streaming()).has(entry().id)}
        />
      )}
    </List>
  );
}

/** 此刻带复制钮的助手正文（按文本列出）——装配面的复制钮口径都从这里读 */
function copiedTexts(page: ReturnType<typeof render>): Array<string | null> {
  return page
    .getAllByTestId("assistant-markdown")
    .filter((body) => body.querySelector('[data-testid="entry-copy"]'))
    .map((body) => body.textContent);
}

/** 所有助手正文的文本（有没有复制钮另行判定） */
function assistantTexts(page: ReturnType<typeof render>): Array<string | null> {
  return page.getAllByTestId("assistant-markdown").map((body) => body.textContent);
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

function event(bridge: FakeSessionBridge, payload: Record<string, unknown>): void {
  bridge.pushLine(JSON.stringify(payload));
}

/** 会话文件里的一条消息条目（快照夹具用） */
function messageEntry(
  role: "user" | "assistant" | "toolResult",
  content: unknown,
  parentId: string | null,
  timestamp: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "message",
    id: `t_${timestamp}`,
    parentId,
    timestamp: "2026-11-27T00:00:00.000Z",
    message: { role, content, timestamp, ...extra },
  };
}

/** 一条助手消息从开草稿到落定（message_end）；带 call 时消息里附一个工具调用块
 * （stopReason toolUse），工具卡随之出现 */
function assistantMessage(bridge: FakeSessionBridge, facts: { text: string; timestamp: number; call?: { id: string; name: string } }): void {
  event(bridge, { type: "message_start", message: { role: "assistant", content: [], timestamp: facts.timestamp } });
  event(bridge, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: facts.text } });
  event(bridge, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: facts.text },
        ...(facts.call ? [{ type: "toolCall", id: facts.call.id, name: facts.call.name, arguments: {} }] : []),
      ],
      provider: "anthropic",
      model: "claude-x",
      stopReason: facts.call ? "toolUse" : "stop",
      timestamp: facts.timestamp,
    },
  });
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
  messageCount: 0,
  pendingMessageCount: 0,
};

/** 绑定并灌一份快照（get_state + get_entries），再挂上 harness */
async function mountSnapshot(entries: unknown[], leafId: string) {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries, leafId });
  await tick();
  const page = render(<TranscriptHarness sessionId={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

/** 灌一份 user → assistant → note 的快照（note 用 branch_summary：
 * compaction 会按 Pi 语义吞掉前面的行） */
function mountLoaded(userText = "问题", assistantText = "答复", withNote = true) {
  const user = messageEntry("user", userText, null, 1);
  const assistant = messageEntry(
    "assistant",
    [{ type: "text", text: assistantText }],
    "t_1",
    2,
    { provider: "anthropic", model: "claude-x", stopReason: "stop" },
  );
  const note = { type: "branch_summary", id: "t_n1", parentId: "t_2", summary: "早先的摘要" };
  const entries = withNote ? [user, assistant, note] : [user, assistant];
  return mountSnapshot(entries, withNote ? note.id : "t_2");
}

beforeEach(() => {
  setLocale("zh-CN");
  resetStore();
});
afterEach(() => cleanup());

describe("按 kind 分派（直接渲染，条目手工构造）", () => {
  test("user/subagent → 横幅，assistant → 回复，note → 安静话，model → 分隔行，tool → 工具卡", () => {
    const entries: Entry[] = [
      { kind: "user", id: "u1", text: "问" },
      { kind: "subagent", id: "s1", text: "交付", runs: ["run-1"] },
      { kind: "assistant", id: "a1", text: "答" },
      { kind: "tool", id: "tool1", toolCallId: "tool1", title: "read", status: "completed", output: "", diffs: [] },
      { kind: "note", id: "n1", text: "一条通知" },
      { kind: "model", id: "m1", provider: "anthropic", modelId: "claude-x" },
    ];
    const page = render(
      <>
        {entries.map((entry) => (
          <EntryRow key={entry.id} entry={() => entry} streaming={() => false} isLast={() => false} />
        ))}
      </>,
    );
    expect(page.getByTestId("user-message").textContent).toContain("问");
    expect(page.getByTestId("subagent-message").textContent).toContain("交付");
    expect(page.getByTestId("assistant-markdown").textContent).toContain("答");
    // 没有注册卡的结果走通用紧凑行（trace 任务的表面，testID 照 v1 名）；
    // 注册卡（visualize / ask 结果）只对带 details 的结果出现
    expect(page.getByTestId("tool-call").textContent).toContain("read");
    expect(page.queryByTestId("tool-card")).toBeNull();
    expect(page.getByTestId("session-note").textContent).toContain("一条通知");
    expect(page.getByTestId("model-separator").textContent).toContain("anthropic/claude-x");
  });

  test("Caret 导出面：行内与页脚共用同一个光标组件", () => {
    const page = render(
      <div className="flex h-[22px] items-center">
        <Caret />
      </div>,
    );
    const caret = page.getByTestId("streaming-caret");
    expect(caret.tagName).toBe("SPAN");
    // reduce-motion 退位：动画类带 motion-reduce
    expect(caret.className).toContain("animate-pulse");
    expect(caret.className).toContain("motion-reduce:animate-none");
  });
});

describe("装配面（store 夹具 + List harness）", () => {
  test("按顺序渲染 user/assistant/note，testID 与行组件一致；复制控件就位", async () => {
    const { page } = await mountLoaded();
    expect(page.queryByTestId("user-message")?.textContent).toContain("问题");
    expect(page.queryByTestId("assistant-markdown")?.textContent).toContain("答复");
    expect(page.queryByTestId("session-note")?.textContent).toContain("早先的摘要");
    // 顺序：列表行自上而下 user → assistant → note
    const rows = page.container.querySelectorAll("[data-testid=user-message],[data-testid=assistant-markdown],[data-testid=session-note]");
    expect(Array.from(rows).map((row) => row.getAttribute("data-testid"))).toEqual([
      "user-message",
      "assistant-markdown",
      "session-note",
    ]);
    // 复制控件就位（user 行常显；唯一的 assistant 回复就是这一轮的轮末回复，
    // 后面的 note 不打断这一轮）
    expect(page.queryByTestId("user-copy")).not.toBeNull();
    expect(page.queryByTestId("entry-copy")).not.toBeNull();
  });

  test("复制钮只给每轮的轮末回复：文字 → 工具 → 文字，只有最后那条文字有", async () => {
    const { bridge, page } = await mountLoaded("问题", "答复", false);
    // 第一轮已结束：它的轮末回复有复制钮
    expect(copiedTexts(page)).toEqual(["答复"]);
    act(() => {
      event(bridge, { type: "message_end", message: { role: "user", content: "再问一次", timestamp: 3 } });
      event(bridge, { type: "agent_start" });
      // 第二轮：一条带工具调用的文字（先看一眼），卡随之出现
      assistantMessage(bridge, { text: "先看一眼", timestamp: 4, call: { id: "call_1", name: "read" } });
    });
    expect(assistantTexts(page)).toEqual(["答复", "先看一眼"]);
    expect(page.getByTestId("tool-call")).not.toBeNull();
    act(() => {
      event(bridge, { type: "tool_execution_start", toolCallId: "call_1", toolName: "read", args: { path: "/a" } });
      event(bridge, { type: "tool_execution_end", toolCallId: "call_1", toolName: "read", isError: false, result: { content: "文件内容" } });
      // 工具之后又是一条文字（结论）
      assistantMessage(bridge, { text: "结论", timestamp: 5 });
    });
    expect(assistantTexts(page)).toEqual(["答复", "先看一眼", "结论"]);
    // 第二轮进行中：两条新文字都没有复制钮——「先看一眼」后面跟着工具调用，
    // 是中间消息；「结论」后面暂时没有工具调用，但这一轮还没结束
    expect(copiedTexts(page)).toEqual(["答复"]);
    act(() => {
      event(bridge, { type: "agent_settled", aborted: false });
    });
    // 第二轮结束：复制钮落在轮末回复「结论」上；中间消息「先看一眼」没有
    expect(copiedTexts(page)).toEqual(["答复", "结论"]);
  });

  test("一轮进行中：最后一条已落定的文字没有复制钮，这一轮结束后才出现", async () => {
    const { bridge, page } = await mountLoaded("问题", "答复", false);
    act(() => {
      event(bridge, { type: "message_end", message: { role: "user", content: "再问一次", timestamp: 3 } });
      event(bridge, { type: "agent_start" });
      assistantMessage(bridge, { text: "先看一眼", timestamp: 4 });
    });
    // 「先看一眼」已经落定（settle），后面也还没有工具调用；但这一轮还在跑，
    // 它后面可能跟上工具调用而变成中间消息——不给复制钮，免得先出现再消失
    expect(assistantTexts(page)).toEqual(["答复", "先看一眼"]);
    expect(copiedTexts(page)).toEqual(["答复"]);
    act(() => {
      event(bridge, { type: "agent_settled", aborted: false });
    });
    // 这一轮结束：它就是轮末回复，复制钮出现
    expect(copiedTexts(page)).toEqual(["答复", "先看一眼"]);
  });

  test("前一轮的轮末回复在新一轮开始后仍有复制钮（新一轮进行中也一样）", async () => {
    const { bridge, page } = await mountLoaded("问题", "答复", false);
    act(() => {
      event(bridge, { type: "message_end", message: { role: "user", content: "再问一次", timestamp: 3 } });
      event(bridge, { type: "agent_start" });
      event(bridge, { type: "message_start", message: { role: "assistant", content: [], timestamp: 4 } });
      event(bridge, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "正在出词" } });
    });
    // 新一轮只有流式草稿：前一轮的复制钮原样保留，草稿没有
    expect(assistantTexts(page)).toEqual(["答复", "正在出词"]);
    expect(copiedTexts(page)).toEqual(["答复"]);
  });

  test("一轮以工具调用收尾：这一轮没有复制钮（快照重载路径）", async () => {
    const first = messageEntry(
      "assistant",
      [
        { type: "text", text: "先看一眼" },
        { type: "toolCall", id: "call_1", name: "read", arguments: { path: "/a" } },
      ],
      "t_1",
      2,
      { provider: "anthropic", model: "claude-x", stopReason: "toolUse" },
    );
    const result = messageEntry("toolResult", [{ type: "text", text: "文件内容" }], "t_2", 3, { toolCallId: "call_1", toolName: "read", isError: false });
    const second = messageEntry("assistant", [{ type: "text", text: "结论" }], "t_4", 5, { provider: "anthropic", model: "claude-x", stopReason: "stop" });
    // 第一轮：文字 → 工具调用收尾；第二轮：一条文字收尾
    const { page } = await mountSnapshot([messageEntry("user", "跑一下", null, 1), first, result, messageEntry("user", "再问一次", "t_2", 4), second], "t_5");
    expect(assistantTexts(page)).toEqual(["先看一眼", "结论"]);
    expect(page.getByTestId("tool-call")).not.toBeNull();
    // 第一轮以工具调用收尾：没有轮末回复，「先看一眼」是中间消息；只有第二轮的「结论」有
    expect(copiedTexts(page)).toEqual(["结论"]);
  });

  test("settle 过的转录没有光标；流式草稿有词：行内光标跟着最后一个块", async () => {
    const { bridge, page } = await mountLoaded("问题", "答复", false);
    // settle 的转录什么都不写
    expect(page.queryByTestId("streaming-caret")).toBeNull();
    // 草稿就是末行，有词 → 行内光标在 Markdown 尾块后（页脚光标归 session-page）
    act(() => {
      event(bridge, { type: "agent_start" });
      event(bridge, { type: "message_start", message: { role: "assistant", content: [] } });
      event(bridge, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "正在出词" } });
    });
    const carets = page.container.querySelectorAll('[data-testid="streaming-caret"]');
    expect(carets.length).toBe(1);
    expect(carets[0]!.closest(".md-caret-slot")).not.toBeNull();
    const bodies = page.queryAllByTestId("assistant-markdown");
    expect(bodies.some((body) => body.textContent?.includes("正在出词"))).toBe(true);
  });

  test("skill 调用经快照归约：行上只有标签与参数（§6 的端到端呈现）", async () => {
    const expanded =
      '<skill name="review" location="/tmp/skills/review/SKILL.md">\n' +
      "References are relative to /tmp/skills/review.\n\n" +
      "按仓库规范评审这份改动。\n" +
      "</skill>\n\n" +
      "列出风险点";
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const user = { type: "message", id: "t_skill", parentId: null, timestamp: "2026-11-27T00:00:00.000Z", message: { role: "user", content: expanded, timestamp: 3 } };
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [user], leafId: user.id });
    await tick();
    const page = render(<TranscriptHarness sessionId={SESSION} />);
    await act(async () => {
      await tick();
    });
    const row = page.getByTestId("user-message");
    expect(page.getByTestId("user-skill-tag").textContent).toContain("/skill:review");
    expect(row.textContent).toContain("列出风险点");
    // 全文不露出（还原事实经 invocation 落行，展开是交互态）
    expect(row.textContent).not.toContain("按仓库规范评审这份改动");
    expect(page.getByTestId("user-copy")).not.toBeNull();
  });
});

describe("turnFinalReplyIds（纯函数：按行数组判定）", () => {
  const user = (id: string): Entry => ({ kind: "user", id, text: "问" });
  const subagent = (id: string): Entry => ({ kind: "subagent", id, text: "交付", runs: ["run-1"] });
  const reply = (id: string, text = "答"): Entry => ({ kind: "assistant", id, text });
  const tool = (id: string): Entry => ({ kind: "tool", id, toolCallId: id, title: "read", status: "completed", output: "", diffs: [] });
  const note = (id: string): Entry => ({ kind: "note", id, text: "一条通知" });
  const model = (id: string): Entry => ({ kind: "model", id, provider: "anthropic", modelId: "claude-x" });

  test("文字 → 工具 → 文字：只有最后那条文字是轮末回复；末轮进行中连它也先不给", () => {
    const rows = [user("u1"), reply("a1", "先看一眼"), tool("t1"), reply("a2", "结论")];
    expect(turnFinalReplyIds(rows, false)).toEqual(new Set(["a2"]));
    expect(turnFinalReplyIds(rows, true).size).toBe(0);
  });

  test("一轮进行中不判末轮：streaming 为假才给；同一份行数组按 streaming 各记一份", () => {
    const rows = [user("u1"), reply("a1")];
    expect(turnFinalReplyIds(rows, true).size).toBe(0);
    expect(turnFinalReplyIds(rows, false)).toEqual(new Set(["a1"]));
    // 同一份行数组、同一个 streaming 值：返回同一个集合（命中缓存，不重扫）
    expect(turnFinalReplyIds(rows, false)).toBe(turnFinalReplyIds(rows, false));
    expect(turnFinalReplyIds(rows, true)).toBe(turnFinalReplyIds(rows, true));
    expect(turnFinalReplyIds(rows, true).size).toBe(0);
  });

  test("已经结束的轮：轮末回复一直有，不受后面一轮是否进行中影响", () => {
    const rows = [user("u1"), reply("a1"), user("u2"), reply("a2")];
    expect(turnFinalReplyIds(rows, true)).toEqual(new Set(["a1"]));
    expect(turnFinalReplyIds(rows, false)).toEqual(new Set(["a1", "a2"]));
  });

  test("一轮以工具调用收尾：这一轮没有轮末回复", () => {
    expect(turnFinalReplyIds([user("u1"), reply("a1"), tool("t1")], false).size).toBe(0);
    expect(turnFinalReplyIds([user("u1"), reply("a1"), tool("t1"), user("u2"), reply("a2")], false)).toEqual(new Set(["a2"]));
  });

  test("排队中的用户消息不算一轮的开始：本轮结束前不给复制钮，结束后照常给", () => {
    const queued = { ...user("u2"), queued: true };
    const rows = [user("u1"), reply("a1"), tool("t1"), reply("a2"), queued];
    // 本轮进行中：排队的消息不把这一轮切成已结束，a2 后面还可能跟上工具调用
    expect(turnFinalReplyIds(rows, true).size).toBe(0);
    // 本轮结束：a2 是轮末回复，哪怕排队的消息还没被认领
    expect(turnFinalReplyIds(rows, false)).toEqual(new Set(["a2"]));
    // 被认领后标记消失，成为正常的轮边界
    const claimed = [user("u1"), reply("a1"), tool("t1"), reply("a2"), user("u2")];
    expect(turnFinalReplyIds(claimed, true)).toEqual(new Set(["a2"]));
  });

  test("note / model 不打断一轮，也不算工具调用", () => {
    // 落在文字之后：不剥夺这一轮的轮末回复
    expect(turnFinalReplyIds([user("u1"), reply("a1"), note("n1"), model("m1")], false)).toEqual(new Set(["a1"]));
    // 夹在两条文字之间：不是轮的边界，前一条文字不是轮末回复
    expect(turnFinalReplyIds([user("u1"), reply("a1"), note("n1"), model("m1"), reply("a2")], false)).toEqual(new Set(["a2"]));
    // 夹在工具调用与文字之间：不掩盖前面的工具调用
    expect(turnFinalReplyIds([user("u1"), reply("a1"), tool("t1"), note("n1"), reply("a2")], false)).toEqual(new Set(["a2"]));
  });

  test("一轮从 user 或 subagent 条目开始；没有文字的助手行不算轮末回复", () => {
    // subagent 交付开的这一轮只有一条空文字：没有轮末回复；前一轮的照有
    const rows = [user("u1"), reply("a1"), subagent("s1"), reply("a2", "")];
    expect(turnFinalReplyIds(rows, false)).toEqual(new Set(["a1"]));
    // 转录开头（第一条 user 之前）的文字自成一轮
    expect(turnFinalReplyIds([reply("a0"), user("u1"), reply("a1")], false)).toEqual(new Set(["a0", "a1"]));
  });

  test("空转录、只有 user 的转录：没有轮末回复", () => {
    expect(turnFinalReplyIds([], false).size).toBe(0);
    expect(turnFinalReplyIds([user("u1")], false).size).toBe(0);
  });
});

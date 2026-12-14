/**
 * 转录行分派的组件测试（v1 的 session.test.tsx「转录行」用例移植）：按 kind
 * 分派到各行组件、testID 对照；装配面经最小 harness（@/ui/list + EntryRow，
 * session-page 的同款接线）跑 store 夹具（FakeSessionBridge + bindBridge）：
 * 行序、流式草稿的行内光标、skill 调用经快照归约的呈现。页脚「等待出词」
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
import { EntryRow, Caret, finalReplyId } from "./entry-row";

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
          copyable={() => entry().id === finalReplyId(entries())}
        />
      )}
    </List>
  );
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

/** 绑定并灌一份 user → assistant → note 的快照（note 用 branch_summary：
 * compaction 会按 Pi 语义吞掉前面的行） */
async function mountLoaded(userText = "问题", assistantText = "答复", withNote = true) {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  const user = { type: "message", id: "t_u1", parentId: null, timestamp: "2026-11-27T00:00:00.000Z", message: { role: "user", content: userText, timestamp: 1 } };
  const assistant = {
    type: "message",
    id: "t_a1",
    parentId: "t_u1",
    timestamp: "2026-11-27T00:00:00.000Z",
    message: { role: "assistant", content: [{ type: "text", text: assistantText }], provider: "anthropic", model: "claude-x", stopReason: "stop", timestamp: 2 },
  };
  const note = { type: "branch_summary", id: "t_n1", parentId: "t_a1", summary: "早先的摘要" };
  const entries = withNote ? [user, assistant, note] : [user, assistant];
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries, leafId: withNote ? note.id : assistant.id });
  await tick();
  const page = render(<TranscriptHarness sessionId={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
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
    // 复制控件就位（user 行常显；唯一的 assistant 回复就是最终回复）
    expect(page.queryByTestId("user-copy")).not.toBeNull();
    expect(page.queryByTestId("entry-copy")).not.toBeNull();
  });

  test("复制钮只给最终回复：中间文字 settle 后也不画，新一轮的回复接过去", async () => {
    const { bridge, page } = await mountLoaded("问题", "答复", false);
    // 第一轮的回复此刻是最终回复
    expect(page.container.querySelectorAll('[data-testid="entry-copy"]').length).toBe(1);
    act(() => {
      event(bridge, { type: "message_end", message: { role: "user", content: "再问一次", timestamp: 3 } });
      event(bridge, { type: "agent_start" });
      event(bridge, { type: "message_start", message: { role: "assistant", content: [] } });
      event(bridge, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "先看一眼" } });
      event(bridge, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "先看一眼" }], stopReason: "toolUse", timestamp: 4 } });
    });
    // 流式草稿不算：中间文字落定后不再是最终回复，复制钮先撤
    const bodies = page.getAllByTestId("assistant-markdown");
    expect(bodies.map((body) => body.textContent)).toEqual(["答复", "先看一眼"]);
    await act(async () => {
      await tick();
    });
    // 落定后的「先看一眼」是此刻最后一条有字的回复：钮在它身上，不在「答复」上
    const withCopy = page.getAllByTestId("assistant-markdown").filter((body) => body.querySelector('[data-testid="entry-copy"]'));
    expect(withCopy.map((body) => body.textContent)).toEqual(["先看一眼"]);
  });

  test("finalReplyId：取最后一条有字的助手行；没有就空；同一份行数组只算一次", () => {
    const rows: Entry[] = [
      { kind: "user", id: "u1", text: "问" },
      { kind: "assistant", id: "a1", text: "中间" },
      { kind: "tool", id: "t1", toolCallId: "t1", title: "read", status: "completed", output: "", diffs: [] },
      { kind: "assistant", id: "a2", text: "" },
    ];
    expect(finalReplyId(rows)).toBe("a1");
    expect(finalReplyId(rows.slice(0, 1))).toBeUndefined();
    expect(finalReplyId([])).toBeUndefined();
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

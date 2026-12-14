/**
 * 扩展界面请求卡（对话内应答）的组件测试：v1 composer.test.tsx「扩展对话框」
 * 三条（select / confirm / input）逐条移植，另补 editor 预填、确认卡的取消钮
 * DOM 首位、select 的键盘语法、input/editor 的提交键、换请求重置草稿。应答
 * 断言的是线上的 extension_ui_response payload。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../../bridge/fake";
import { ElicitationCard } from "./elicitation-card";
import { bindBridge, resetStore } from "../../store/sessions";
import { setLocale } from "../../ui/i18n";

const SESSION = "test-session";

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
  model: undefined,
  thinkingLevel: undefined,
  isStreaming: false,
  isCompacting: false,
  steeringMode: "all",
  followUpMode: "all",
  sessionFile: "/tmp/elicit.jsonl",
  sessionId: SESSION,
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};

async function mount() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  const page = render(<ElicitationCard sessionId={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

/** 推一条 extension_ui_request 上桥 */
async function push(bridge: FakeSessionBridge, payload: Record<string, unknown>): Promise<void> {
  act(() => event(bridge, { type: "extension_ui_request", ...payload }));
  await act(async () => {
    await tick();
  });
}

function responses(bridge: FakeSessionBridge): Array<Record<string, unknown>> {
  return bridge.sent
    .map((line) => JSON.parse(line))
    .filter((message) => message.type === "extension_ui_response");
}

/** 卡上按键（卡根接键道） */
function key(page: ReturnType<typeof render>, init: Record<string, unknown>): void {
  act(() => fireEvent.keyDown(page.getByTestId("session-elicitation"), init as never));
}

// 语言钉在 zh-CN（并行跑的别的文件可能临时切 en，见 ask-card.test 的说明）
beforeEach(() => {
  setLocale("zh-CN");
  resetStore();
});
afterEach(() => cleanup());

describe("扩展界面请求卡", () => {
  test("没有待答请求时不渲染；到来后挂出，应答即撤下", async () => {
    const { bridge, page } = await mount();
    expect(page.queryByTestId("session-elicitation")).toBeNull();
    await push(bridge, { id: "ui-0", method: "select", title: "选一个", options: ["甲", "乙"] });
    expect(page.queryByTestId("session-elicitation")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("elicit-option-乙")!));
    expect(page.queryByTestId("session-elicitation")).toBeNull();
  });

  test("select 卡：选项来自请求，单击即应答选中的字符串（与提问卡的单选同一个语法）", async () => {
    const { bridge, page } = await mount();
    await push(bridge, { id: "ui-0", method: "select", title: "选一个", options: ["甲", "乙"] });
    expect(page.getByText("选一个")).not.toBeNull();
    expect(page.getByTestId("elicit-kind").textContent).toBe("扩展请求选择");
    act(() => fireEvent.click(page.queryByTestId("elicit-option-乙")!));
    const sent = responses(bridge);
    expect(sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ id: "ui-0", value: "乙" });
  });

  test("select 卡键盘：↑↓/Tab 循环移高亮，Enter/Space 选高亮项；未导航时 Enter 不应答", async () => {
    const { bridge, page } = await mount();
    await push(bridge, { id: "ui-k", method: "select", title: "选一个", options: ["甲", "乙", "丙"] });
    key(page, { key: "Enter" });
    expect(responses(bridge).length).toBe(0);
    key(page, { key: "ArrowDown" });
    expect(page.getByTestId("elicit-option-甲").dataset.kbd).toBe("true");
    key(page, { key: "Tab" });
    expect(page.getByTestId("elicit-option-乙").dataset.kbd).toBe("true");
    key(page, { key: "ArrowUp" });
    key(page, { key: "ArrowUp" });
    // 从首项往上绕到尾项
    expect(page.getByTestId("elicit-option-丙").dataset.kbd).toBe("true");
    key(page, { key: " " });
    expect(responses(bridge)[0]).toMatchObject({ id: "ui-k", value: "丙" });
  });

  test("confirm 卡：题干是请求的 title、message 作说明；是/否各应答一次，取消钮在 DOM 首位", async () => {
    const { bridge, page } = await mount();
    await push(bridge, { id: "ui-5", method: "confirm", title: "删除这个文件？", message: "此操作不可撤销" });
    expect(page.getByTestId("elicit-kind").textContent).toBe("扩展请求确认");
    expect(page.getByText("删除这个文件？")).not.toBeNull();
    expect(page.getByText("此操作不可撤销")).not.toBeNull();
    const no = page.getByTestId("elicit-no");
    // 取消钮是底行 DOM 首个按钮
    const footer = no.closest("[data-slot=prompt-card-footer]") as HTMLElement;
    const buttons = Array.from(footer.querySelectorAll("button")) as HTMLElement[];
    expect(buttons[0]).toBe(no);
    // 卡不抢焦点：出现时不动当前的焦点
    expect(document.activeElement).not.toBe(page.getByTestId("session-elicitation"));

    act(() => fireEvent.click(no));
    expect(responses(bridge)[0]).toMatchObject({ id: "ui-5", confirmed: false });
    await push(bridge, { id: "ui-6", method: "confirm", title: "确认？", message: "再来一次" });
    // 上一张卡随应答卸载，「是」要重新取
    act(() => fireEvent.click(page.getByTestId("elicit-yes")));
    expect(responses(bridge)[1]).toMatchObject({ id: "ui-6", confirmed: true });
  });

  test("confirm 只有 message 时题干回落到 message（不画空的题干）", async () => {
    const { bridge, page } = await mount();
    await push(bridge, { id: "ui-m", method: "confirm", title: "", message: "只有一句说明" });
    expect(page.getByText("只有一句说明")).not.toBeNull();
    expect(page.getByTestId("session-elicitation")!.querySelectorAll("[data-slot=prompt-card-title]")).toHaveLength(1);
    expect(page.getByTestId("session-elicitation")!.querySelector("[data-slot=prompt-card-description]")).toBeNull();
    act(() => fireEvent.click(page.getByTestId("elicit-yes")));
    expect(responses(bridge)[0]).toMatchObject({ id: "ui-m", confirmed: true });
  });

  test("种类标签按请求方法（确认卡不写「请求输入」）；排版与对话正文同刻度", async () => {
    const { bridge, page } = await mount();
    const kind = () => page.getByTestId("elicit-kind").textContent;
    await push(bridge, { id: "ui-t1", method: "confirm", title: "确认？", message: "要继续吗" });
    expect(kind()).toBe("扩展请求确认");
    act(() => fireEvent.click(page.getByTestId("elicit-yes")));
    await push(bridge, { id: "ui-t2", method: "input", title: "请输入端口" });
    expect(kind()).toBe("扩展请求输入");
    act(() => fireEvent.click(page.getByTestId("elicit-accept")));
    await push(bridge, { id: "ui-t3", method: "editor", title: "改一段" });
    expect(kind()).toBe("扩展请求编辑");
    act(() => fireEvent.click(page.getByTestId("elicit-accept")));
    await push(bridge, { id: "ui-t4", method: "select", title: "选一个", options: ["甲"] });
    expect(kind()).toBe("扩展请求选择");

    // 题干是正文刻度 14/24 加一档字重，不走标题刻度；卡面沿用气泡的形
    const card = page.getByTestId("session-elicitation");
    expect(card.className).toContain("rounded-xs");
    expect(card.className).toContain("border-l-warning");
    expect(card.className).toContain("bg-muted");
    const title = card.querySelector("[data-slot=prompt-card-title]") as HTMLElement;
    expect(title.className).toContain("text-sm");
    expect(title.className).toContain("leading-[22px]");
    expect(title.className).toContain("font-medium");
    expect(title.className).not.toContain("text-heading");
  });

  test("confirm 卡的 Esc＝取消应答；卡随应答撤下", async () => {
    const { bridge, page } = await mount();
    await push(bridge, { id: "ui-3", method: "confirm", title: "确认？", message: "再来" });
    key(page, { key: "Escape" });
    await act(async () => {
      await tick();
    });
    expect(responses(bridge)[0]).toMatchObject({ id: "ui-3", cancelled: true });
    expect(page.queryByTestId("session-elicitation")).toBeNull();
  });

  test("input 卡：placeholder、输入随应答送回；Enter 提交；页脚取消＝cancelled", async () => {
    const { bridge, page } = await mount();
    await push(bridge, { id: "ui-4", method: "input", title: "请输入", placeholder: "在这里" });
    const input = page.getByTestId("elicit-input") as HTMLInputElement;
    expect(input.tagName).toBe("INPUT");
    expect(input.placeholder).toBe("在这里");
    // 只有空白时输入行的标记不亮；有字即选中态
    act(() => fireEvent.change(input, { target: { value: "  " } }));
    expect(page.getByTestId("elicit-input-row").dataset.checked).toBeUndefined();
    act(() => fireEvent.change(input, { target: { value: "答案" } }));
    expect(page.getByTestId("elicit-input-row").dataset.checked).toBe("true");
    key(page, { key: "Enter" });
    expect(responses(bridge)[0]).toMatchObject({ id: "ui-4", value: "答案" });

    await push(bridge, { id: "ui-7", method: "input", title: "再输入" });
    act(() => fireEvent.click(page.getByTestId("elicit-decline")));
    expect(responses(bridge)[1]).toMatchObject({ id: "ui-7", cancelled: true });
  });

  test("input 卡的 IME 组合期 Enter 不提交", async () => {
    const { bridge, page } = await mount();
    await push(bridge, { id: "ui-i", method: "input", title: "请输入" });
    act(() => fireEvent.change(page.getByTestId("elicit-input"), { target: { value: "中文" } }));
    act(() => fireEvent.keyDown(page.getByTestId("session-elicitation"), { key: "Enter", isComposing: true } as never));
    act(() => fireEvent.keyDown(page.getByTestId("session-elicitation"), { key: "Enter", keyCode: 229 } as never));
    expect(responses(bridge).length).toBe(0);
  });

  test("editor 卡：预填进输入框原样送回；Enter 换行不提交、⌘Enter 提交；换一条请求草稿重置", async () => {
    const { bridge, page } = await mount();
    await push(bridge, { id: "ui-8", method: "editor", title: "改一段", prefill: "已有的草稿" });
    const input = page.getByTestId("elicit-input") as HTMLTextAreaElement;
    expect(input.tagName).toBe("TEXTAREA");
    expect(input.value).toBe("已有的草稿");
    key(page, { key: "Enter" });
    expect(responses(bridge).length).toBe(0);
    // 追加一句送回：预填 + 用户的编辑都在
    act(() => fireEvent.change(input, { target: { value: "已有的草稿，\n再补一句" } }));
    key(page, { key: "Enter", metaKey: true });
    expect(responses(bridge)[0]).toMatchObject({ id: "ui-8", value: "已有的草稿，\n再补一句" });

    // 换成 input 请求：草稿是空的，不带上一条的编辑
    await push(bridge, { id: "ui-9", method: "input", title: "填个名字" });
    const single = page.getByTestId("elicit-input") as HTMLInputElement;
    expect(single.tagName).toBe("INPUT");
    expect(single.value).toBe("");
    act(() => fireEvent.click(page.getByTestId("elicit-accept")));
    expect(responses(bridge)[1]).toMatchObject({ id: "ui-9", value: "" });
  });

  test("select 的 Esc 与「忽略」都＝cancelled，不发 value", async () => {
    const { bridge, page } = await mount();
    await push(bridge, { id: "ui-a", method: "select", title: "选一个", options: ["甲", "乙"] });
    key(page, { key: "Escape" });
    await act(async () => {
      await tick();
    });
    expect(responses(bridge)[0]).toMatchObject({ id: "ui-a", cancelled: true });
    expect(page.queryByTestId("session-elicitation")).toBeNull();

    await push(bridge, { id: "ui-b", method: "select", title: "再选", options: ["丙"] });
    act(() => fireEvent.click(page.getByTestId("elicit-decline")));
    expect(responses(bridge)[1]).toMatchObject({ id: "ui-b", cancelled: true });
  });
});

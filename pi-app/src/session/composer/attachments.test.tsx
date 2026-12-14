/**
 * ChatComposer 的图片链路（Q40）：粘贴捕获（含剪贴板多表示仲裁）→ 附件条目
 * （占位→就绪/失败→重试或移除）→ 发送随行 → 清空；模型 input 不含 image 时不
 * 挂附件、给一条安静提示；张数上限 8（失败不占名额）；运行中走排队也带附件。
 * 图片归一化用假实现（真 canvas 路径在浏览器夹具/真引擎验）。
 *
 * v1 的 session/image-composer.test.tsx 是用例的出处；渲染对象换成 v2 的
 * ChatComposer，断言意图逐一照旧。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { EditorView } from "@steer/editor/view";
import { FakeSessionBridge } from "../../bridge/fake";
import { ChatComposer } from "./composer";
import { bindBridge, resetStore, stagingFor } from "@/store/sessions";
import { setLocale } from "@/ui/i18n";
import type { PreparedResult } from "@/session/attachments";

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

function stateData(input: string[]) {
  return {
    model: {
      id: "claude-x",
      name: "Claude X",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://example.invalid",
      input,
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
}

/** 假归一化：文件名里带数字的给不同 data，其余固定 */
function fakePrepare(file: Blob): Promise<PreparedResult> {
  const name = file instanceof File ? file.name : "";
  const seed = name.replace(/[^\d]/g, "") || "1";
  return Promise.resolve({
    ok: true,
    image: { mimeType: "image/png", data: `QUJD${seed}`, byteLength: 3, width: 10, height: 10 },
  });
}

/** 在输入框上派发一次粘贴（原生 listener 读 clipboardData.items 与文本表示） */
function paste(input: HTMLElement, files: File[], text: { plain?: string; html?: string } = {}): Event {
  const data = {
    items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
    files,
    getData: (type: string) => (type === "text/plain" ? text.plain ?? "" : type === "text/html" ? text.html ?? "" : ""),
  } as unknown as DataTransfer;
  const clipboard = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(clipboard, "clipboardData", { value: data });
  act(() => {
    input.dispatchEvent(clipboard);
  });
  return clipboard;
}

function imageFile(index: number): File {
  return new File([new Uint8Array([index])], `shot${index}.png`, { type: "image/png" });
}

async function mount(input: string[] = ["text", "image"], prepare: (file: Blob) => Promise<PreparedResult> = fakePrepare) {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", stateData(input));
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  const page = render(<ChatComposer sessionId={SESSION} prepareImage={prepare} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page, input: page.queryByTestId("session-input")! };
}

/** 模拟打字（CM6 doc 为草稿真源；userEvent 对齐真实输入归类） */
function type(page: ReturnType<typeof render>, text: string): void {
  const host = page.queryByTestId("session-editor-host")!;
  const view = EditorView.findFromDOM(host.firstElementChild as HTMLElement)!;
  act(() => view.dispatch({ ...view.state.replaceSelection(text), userEvent: "input.type", scrollIntoView: true }));
}

/** 草稿现值（doc 全文；逐 .cm-line 行拼接还原换行，剔除 placeholder 装饰） */
function draftOf(page: ReturnType<typeof render>): string {
  const content = page.queryByTestId("session-input")!.cloneNode(true) as HTMLElement;
  content.querySelectorAll(".cm-placeholder").forEach((node) => node.remove());
  const lines = content.querySelectorAll(".cm-line");
  return Array.from(lines, (line) => line.textContent ?? "").join("\n");
}

beforeEach(() => {
  setLocale("zh-CN");
  resetStore();
});
afterEach(() => cleanup());

describe("composer 图片粘贴", () => {
  test("粘贴出附件缩略图；无文字也能发送；prompt 带 images；发送后清空", async () => {
    const { bridge, page, input } = await mount();
    paste(input, [imageFile(1)]);
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("session-attachments")).not.toBeNull();
    const thumb = page.queryByTestId("session-attachment-image:1");
    expect(thumb).not.toBeNull();
    expect(thumb!.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,QUJD1");
    // 只有图片，发送位可用
    expect((page.queryByTestId("session-send") as HTMLButtonElement).disabled).toBe(false);
    act(() => fireEvent.click(page.queryByTestId("session-send")!));
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((message) => message.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toBe("");
    expect(prompts[0].images).toEqual([{ type: "image", data: "QUJD1", mimeType: "image/png" }]);
    // 附件条清空
    expect(page.queryByTestId("session-attachments")).toBeNull();
  });

  test("多张并列；单张移除只影响那一张", async () => {
    const { page, input } = await mount();
    paste(input, [imageFile(1), imageFile(2)]);
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("session-attachment-image:1")).not.toBeNull();
    expect(page.queryByTestId("session-attachment-image:2")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("session-attachment-remove-image:1")!));
    expect(page.queryByTestId("session-attachment-image:1")).toBeNull();
    expect(page.queryByTestId("session-attachment-image:2")).not.toBeNull();
  });

  test("文本粘贴不拦默认：没有图片项时什么都不发生", async () => {
    const { page, input } = await mount();
    const data = {
      items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
      files: [],
    } as unknown as DataTransfer;
    const clipboard = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(clipboard, "clipboardData", { value: data });
    let prevented = false;
    act(() => {
      input.dispatchEvent(clipboard);
      prevented = clipboard.defaultPrevented;
    });
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("session-attachments")).toBeNull();
    expect(prevented).toBe(false);
  });

  test("模型 input 不含 image：不挂附件，只留一条安静提示", async () => {
    const { page, input } = await mount(["text"]);
    paste(input, [imageFile(1)]);
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("session-attachments")).toBeNull();
    expect(page.queryByTestId("session-image-notice")!.textContent).toContain("当前模型不接受图片");
  });

  test("张数上限 8：第 9 张被拒并提示，占位与就绪都占名额；移除一张后腾出名额", async () => {
    const chip = (page: ReturnType<typeof render>) =>
      page.queryAllByTestId((id) => id.startsWith("session-attachment-image:"));
    const { page, input } = await mount();
    paste(input, Array.from({ length: 9 }, (_, i) => imageFile(i + 1)));
    await act(async () => {
      await tick();
      await tick();
    });
    expect(chip(page)).toHaveLength(8);
    expect(page.queryByTestId("session-attachment-image:9")).toBeNull();
    expect(page.queryByTestId("session-image-notice")!.textContent).toContain("最多附 8 张");
    // 移除一张（7 张在条上）：名额腾出，再粘贴一张进得去、凑回 8
    act(() => fireEvent.click(page.queryByTestId("session-attachment-remove-image:1")!));
    paste(input, [imageFile(9)]);
    await act(async () => {
      await tick();
      await tick();
    });
    expect(chip(page)).toHaveLength(8);
  });

  test("读不出来的图留在条上可重试/移除，不影响同批的其他图", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", stateData(["text", "image"]));
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const prepare = async (file: Blob): Promise<PreparedResult> =>
      file instanceof File && file.name.includes("bad")
        ? { ok: false, reason: "unreadable" }
        : fakePrepare(file);
    const page = render(<ChatComposer sessionId={SESSION} prepareImage={prepare} />);
    await act(async () => {
      await tick();
    });
    const input = page.queryByTestId("session-input")!;
    paste(input, [new File([new Uint8Array([0])], "bad.png", { type: "image/png" }), imageFile(2)]);
    await act(async () => {
      await tick();
      await tick();
    });
    const failed = page.queryByTestId("session-attachment-image:1")!;
    expect(failed.querySelector("[role=alert]")!.getAttribute("aria-label")).toBe("图片读取失败");
    expect(page.queryByTestId("session-attachment-retry-image:1")).not.toBeNull();
    expect(page.queryByTestId("session-attachment-image:2")!.querySelector("img")).not.toBeNull();
  });

  test("表格三表示同时在（制表符文本 + 表格 HTML + PNG）：不进附件管线，表格文本落编辑器", async () => {
    const { page, input } = await mount();
    paste(input, [imageFile(1)], {
      plain: "姓名\t年龄\n张三\t30",
      html: '<table><tr><td>姓名</td><td>年龄</td></tr></table>',
    });
    await act(async () => {
      await tick();
    });
    // 有表格文本证据：不拦进附件管线；文本由编辑器自己的粘贴道落进 doc
    // （CM 的粘贴 handler 插文本后 preventDefault，与 textarea 的浏览器默认同效）
    expect(page.queryByTestId("session-attachments")).toBeNull();
    expect(page.queryByTestId("session-image-notice")).toBeNull();
    expect(draftOf(page)).toBe("姓名\t年龄\n张三\t30");
  });

  test("图片 + 无表格证据的普通文本：图片进附件管线，文字落进输入框（不随拦截丢掉）", async () => {
    const { page, input } = await mount();
    const clipboard = paste(input, [imageFile(1)], { plain: "一段普通文字" });
    await act(async () => {
      await tick();
    });
    expect(clipboard.defaultPrevented).toBe(true);
    expect(page.queryByTestId("session-attachment-image:1")).not.toBeNull();
    expect(draftOf(page)).toBe("一段普通文字");
  });

  test("图片 + 文字落在光标处：已有草稿不被整篇替换", async () => {
    const { page, input } = await mount();
    type(page, "看看");
    paste(input, [imageFile(1)], { plain: "这张图\n第二行"});
    await act(async () => {
      await tick();
    });
    expect(draftOf(page)).toBe("看看这张图\n第二行");
  });

  test("图片 + 只有空白的文本：不往输入框插空白", async () => {
    const { page, input } = await mount();
    paste(input, [imageFile(1)], { plain: "  \n" });
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("session-attachment-image:1")).not.toBeNull();
    expect(draftOf(page)).toBe("");
  });

  test("管线在途挂占位 chip（role=status），落地换就绪缩略图", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prepare = async (file: Blob) => {
      await gate;
      return fakePrepare(file);
    };
    const { page, input } = await mount(["text", "image"], prepare);
    paste(input, [imageFile(1)]);
    const preparing = page.queryByTestId("session-attachment-image:1")!;
    expect(preparing.querySelector("[role=status]")!.getAttribute("aria-label")).toBe("正在准备图片");
    expect(preparing.querySelector("img")).toBeNull();
    // 在途期间发送位禁用
    expect((page.queryByTestId("session-send") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      release();
      await tick();
      await tick();
    });
    const ready = page.queryByTestId("session-attachment-image:1")!;
    expect(ready.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,QUJD1");
    expect(ready.querySelector("[role=status]")).toBeNull();
    expect((page.queryByTestId("session-send") as HTMLButtonElement).disabled).toBe(false);
  });

  test("失败 → 重试回到占位 → 同一份 File 再走管线成功 → 就绪", async () => {
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    let attempts = 0;
    const prepare = async (file: Blob): Promise<PreparedResult> => {
      attempts += 1;
      if (attempts === 1) return { ok: false, reason: "unreadable" };
      await retryGate;
      return fakePrepare(file);
    };
    const { page, input } = await mount(["text", "image"], prepare);
    paste(input, [imageFile(1)]);
    await act(async () => {
      await tick();
      await tick();
    });
    expect(page.queryByTestId("session-attachment-image:1")!.querySelector("[role=alert]")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("session-attachment-retry-image:1")!));
    expect(page.queryByTestId("session-attachment-image:1")!.querySelector("[role=status]")).not.toBeNull();
    await act(async () => {
      releaseRetry();
      await tick();
      await tick();
    });
    expect(page.queryByTestId("session-attachment-image:1")!.querySelector("img")).not.toBeNull();
    expect(attempts).toBe(2);
  });

  test("失败条目可以移除（条空了就收起）", async () => {
    const prepare = async (): Promise<PreparedResult> => ({ ok: false, reason: "invalid" });
    const { page, input } = await mount(["text", "image"], prepare);
    paste(input, [imageFile(1)]);
    await act(async () => {
      await tick();
      await tick();
    });
    expect(page.queryByTestId("session-attachments")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("session-attachment-remove-image:1")!));
    expect(page.queryByTestId("session-attachments")).toBeNull();
  });

  test("失败不算附件：不阻塞发送，也不进 images", async () => {
    const prepare = async (): Promise<PreparedResult> => ({ ok: false, reason: "unreadable" });
    const { bridge, page, input } = await mount(["text", "image"], prepare);
    paste(input, [imageFile(1)]);
    await act(async () => {
      await tick();
      await tick();
    });
    // 只有失败图时发送位仍禁用（没有可发的文字/图片）
    expect((page.queryByTestId("session-send") as HTMLButtonElement).disabled).toBe(true);
    type(page, "只看文字");
    expect((page.queryByTestId("session-send") as HTMLButtonElement).disabled).toBe(false);
    act(() => fireEvent.click(page.queryByTestId("session-send")!));
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((message) => message.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toBe("只看文字");
    expect(prompts[0].images).toBeUndefined();
    // 失败的条目留着，用户还能重试或移除
    expect(page.queryByTestId("session-attachment-image:1")).not.toBeNull();
  });

  test("粘贴后立刻回车：发送排队等在途降采样落地，图片不丢", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prepare = async (file: Blob) => {
      await gate;
      return fakePrepare(file);
    };
    const { bridge, page, input } = await mount(["text", "image"], prepare);
    type(page, "图先到");
    paste(input, [imageFile(1)]);
    // 在途：发送位禁用；立刻回车只记下这次发送，不发一条没有图的消息
    expect((page.queryByTestId("session-send") as HTMLButtonElement).disabled).toBe(true);
    act(() => fireEvent.keyDown(input, { key: "Enter" }));
    const promptsBefore = bridge.sent.map((line) => JSON.parse(line)).filter((message) => message.type === "prompt");
    expect(promptsBefore.length).toBe(0);
    // 降采样落地：排队的那一次自动发出，附件随行并清空
    await act(async () => {
      release();
      await tick();
      await tick();
    });
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((message) => message.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toBe("图先到");
    expect(prompts[0].images).toEqual([{ type: "image", data: "QUJD1", mimeType: "image/png" }]);
    expect(page.queryByTestId("session-attachments")).toBeNull();
  });

  test("运行中 Enter 走客户端暂存（排队）也带附件", async () => {
    const { bridge, page, input } = await mount();
    act(() => event(bridge, { type: "agent_start" }));
    paste(input, [imageFile(1)]);
    await act(async () => {
      await tick();
    });
    type(page, "附一张图");
    act(() => fireEvent.keyDown(input, { key: "Enter" }));
    // 纯客户端暂存：不立即发 RPC，附件随条目保留
    const sent = bridge.sent.map((line) => JSON.parse(line));
    expect(sent.filter((message) => message.type === "follow_up" || message.type === "prompt")).toHaveLength(0);
    const entry = stagingFor(SESSION).entries[0];
    expect(entry).toMatchObject({ text: "附一张图", steer: false });
    expect(entry.images).toEqual([{ type: "image", data: "QUJD1", mimeType: "image/png" }]);
  });
});

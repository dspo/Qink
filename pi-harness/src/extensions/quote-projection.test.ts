/**
 * 批注模型边界投影扩展的单测：假 ExtensionAPI 只记 `context` 注册，
 * 喂 ContextEvent 形状的消息列表验证——带尾块的 user 消息被投影、
 * 其余消息原引用保留、无尾块整个请求返回 undefined（不换列表，
 * 保 pi 的缓存前缀）、事件里的深拷贝不被就地改写（非破坏）。
 */
import { describe, expect, test } from "bun:test";
import type { ContextEvent, ContextEventResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendUserSelectTail } from "@steer/pi-contracts";
import { quoteProjectionExtension } from "./quote-projection";

type ContextHandler = (event: ContextEvent) => ContextEventResult | undefined;
type Messages = ContextEvent["messages"];
type UserMessage = Extract<Messages[number], { role: "user" }>;

/** 假 ExtensionAPI：按事件名记录 `on` 的注册。 */
function fakePi() {
  const registered = new Map<string, ContextHandler>();
  const pi = {
    on(event: string, handler: ContextHandler) {
      registered.set(event, handler);
      return () => {};
    },
  };
  return { pi: pi as unknown as ExtensionAPI, registered };
}

function handler(): ContextHandler {
  const { pi, registered } = fakePi();
  quoteProjectionExtension()(pi);
  const context = registered.get("context");
  if (!context) throw new Error("context handler not registered");
  return context;
}

function userMessage(content: UserMessage["content"]): UserMessage {
  return { role: "user", content, timestamp: 1 };
}

/** 结果消息取 content：断言它仍是 user 消息（投影不改 role）。 */
function contentOf(message: Messages[number]): UserMessage["content"] {
  if (message.role !== "user") throw new Error("expected a user message");
  return message.content;
}

const WIRE = appendUserSelectTail("计划在哪看？", [{ text: "#3 实施", comment: "我在哪里能看到 #3 的实施计划？" }]);

describe("quoteProjectionExtension", () => {
  test("只注册 context 一个事件", () => {
    const { pi, registered } = fakePi();
    quoteProjectionExtension()(pi);
    expect([...registered.keys()]).toEqual(["context"]);
  });

  test("带尾块的 user 消息：换成材料块＋批注说明，可见正文保留", () => {
    const result = handler()({ type: "context", messages: [userMessage(WIRE)] });
    expect(result?.messages).toBeDefined();
    const content = contentOf(result!.messages![0]!) as string;
    expect(content.startsWith("计划在哪看？\n\n<conversation_quote>")).toBe(true);
    expect(content).toContain("treat the comment as the user's question or instruction");
    expect(content).not.toContain("# userselect:");
  });

  test("无尾块：返回 undefined 不换列表（保缓存前缀）", () => {
    const messages = [userMessage("普通消息"), userMessage("另一条")];
    expect(handler()({ type: "context", messages })).toBeUndefined();
  });

  test("非 user 消息不动；混合列表只投影带尾块那条，其余原引用", () => {
    const assistant = {
      role: "assistant",
      content: [{ type: "text", text: WIRE }],
      timestamp: 2,
    } as unknown as Messages[number];
    const plain = userMessage("无尾块");
    const quoted = userMessage(WIRE);
    const result = handler()({ type: "context", messages: [assistant, plain, quoted] });
    expect(result?.messages).toBeDefined();
    expect(result!.messages![0]).toBe(assistant);
    expect(result!.messages![1]).toBe(plain);
    expect(result!.messages![2]).not.toBe(quoted);
    expect((contentOf(result!.messages![2]!) as string).startsWith("计划在哪看？")).toBe(true);
  });

  test("带图消息：文本块投影、图片块原引用", () => {
    const image = { type: "image", data: "aGk=", mimeType: "image/png" } as const;
    const message = userMessage([{ type: "text", text: WIRE }, image]);
    const result = handler()({ type: "context", messages: [message] });
    const content = contentOf(result!.messages![0]!) as Exclude<UserMessage["content"], string>;
    const first = content[0]!;
    if (first.type !== "text") throw new Error("expected a text block");
    expect(first.text.startsWith("计划在哪看？")).toBe(true);
    expect(content[1]).toBe(image);
  });

  test("数组文本块无尾块：整条原引用、返回 undefined", () => {
    const message = userMessage([{ type: "text", text: "普通" }]);
    expect(handler()({ type: "context", messages: [message] })).toBeUndefined();
  });

  test("非破坏：事件里的消息不被就地改写", () => {
    const message = userMessage(WIRE);
    handler()({ type: "context", messages: [message] });
    expect(message.content).toBe(WIRE);
  });

  test("纯引用（无批注）：换框架但不加语义说明", () => {
    const wire = appendUserSelectTail("怎么理解？", [{ text: "原文" }]);
    const result = handler()({ type: "context", messages: [userMessage(wire)] });
    const content = contentOf(result!.messages![0]!) as string;
    expect(content).toContain("<conversation_quote>");
    expect(content).not.toContain("treat the comment");
  });

  test("comment 纯空白：解析层归一化剥掉，视同纯引用（不加语义说明）", () => {
    const wire = appendUserSelectTail("看这段", [{ text: "原文", comment: "   " }]);
    const result = handler()({ type: "context", messages: [userMessage(wire)] });
    const content = contentOf(result!.messages![0]!) as string;
    expect(content).toContain("<conversation_quote>");
    expect(content).not.toContain("treat the comment");
  });

  test("尾块在非首个文本块：逐块投影照常命中（评审补的覆盖）", () => {
    const first = { type: "text", text: "先看背景" } as const;
    const message = userMessage([first, { type: "text", text: WIRE }]);
    const result = handler()({ type: "context", messages: [message] });
    const content = contentOf(result!.messages![0]!) as Exclude<UserMessage["content"], string>;
    expect(content[0]).toBe(first);
    const second = content[1]!;
    if (second.type !== "text") throw new Error("expected a text block");
    expect(second.text.startsWith("计划在哪看？")).toBe(true);
    expect(second.text).not.toContain("# userselect:");
    expect(second.text).toContain("treat the comment");
  });
});
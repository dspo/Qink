/**
 * durable entries → 归一化工具调用视图。
 *
 * piano-harness 的 transcript 条目里，assistant 的 toolCall 块与 pi.tool-result 条目按
 * toolCallId 配对；本模块只读 committed entries（hook/task 都通过 durable 的
 * `entries()` 取），不读文件、不依赖运行中的 pi.live 流式半成品。
 */

import type { Context } from "@earendil-works/chord/context";
import type { EntryId, EntryRecord, JsonObject } from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import type { HookApi } from "@earendil-works/pi-durable";
import type { Message, ToolCall } from "@earendil-works/pi-ai";

export type ToolInvocation = {
  readonly callId: string;
  readonly name: string;
  readonly arguments: JsonObject;
  readonly resultText: string;
  readonly resultDetails?: unknown;
  readonly isError: boolean;
  readonly timestamp: number;
  readonly resultTimestamp?: number;
};

type EntriesReader = Pick<HookApi, "entries">;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** ToolResultMessage.content → 纯文本拼接（图片块忽略）。 */
export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

/** 所有 entry.model 消息（按条目内顺序）。 */
export function messagesOfEntry(entry: EntryRecord): readonly Message[] {
  return entry.model ?? [];
}

/** 一条 entry 是否包含 toolCall；返回 call 列表（assistant 条目通常 0 或 1 条消息）。 */
export function toolCallsOfEntry(entry: EntryRecord): Array<ToolCall & { timestamp: number }> {
  const calls: Array<ToolCall & { timestamp: number }> = [];
  for (const message of messagesOfEntry(entry)) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const timestamp = typeof message.timestamp === "number" ? message.timestamp : 0;
    for (const block of message.content) {
      if (isRecord(block) && block.type === "toolCall") {
        const call = block as unknown as ToolCall;
        calls.push({
          type: "toolCall",
          id: typeof call.id === "string" ? call.id : "",
          name: typeof call.name === "string" ? call.name : "?",
          arguments: isRecord(call.arguments) ? (call.arguments as JsonObject) : {},
          timestamp,
        });
      }
    }
  }
  return calls;
}

/** pi.tool-result 条目里的结果消息。 */
export function toolResultOfEntry(entry: EntryRecord): {
  toolCallId: string;
  toolName: string;
  content: string;
  details?: unknown;
  isError: boolean;
  timestamp: number;
} | undefined {
  for (const message of messagesOfEntry(entry)) {
    if (message.role !== "toolResult") continue;
    return {
      toolCallId: message.toolCallId,
      toolName: message.toolName,
      content: textOfContent(message.content),
      ...(message.details !== undefined ? { details: message.details } : {}),
      isError: message.isError === true,
      timestamp: typeof message.timestamp === "number" ? message.timestamp : 0,
    };
  }
  return undefined;
}

/** entries（时间序）→ 工具调用列表（按 assistant 发出顺序）。 */
export function toolInvocations(entries: readonly EntryRecord[]): ToolInvocation[] {
  const calls = new Map<string, { call: ToolCall; timestamp: number }>();
  const order: string[] = [];
  const results = new Map<
    string,
    { content: string; details?: unknown; isError: boolean; timestamp: number; name?: string }
  >();
  for (const entry of entries) {
    for (const message of messagesOfEntry(entry)) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      const timestamp = typeof message.timestamp === "number" ? message.timestamp : 0;
      for (const block of message.content) {
        if (!isRecord(block) || block.type !== "toolCall") continue;
        const call = block as unknown as ToolCall;
        const id = typeof call.id === "string" && call.id !== "" ? call.id : `call-${order.length}`;
        if (!calls.has(id)) order.push(id);
        calls.set(id, { call, timestamp });
      }
    }
    const result = toolResultOfEntry(entry);
    if (result !== undefined) {
      results.set(result.toolCallId, {
        content: result.content,
        ...(result.details !== undefined ? { details: result.details } : {}),
        isError: result.isError,
        timestamp: result.timestamp,
        name: result.toolName,
      });
    }
  }
  return order.map((id) => {
    const found = calls.get(id)!;
    const result = results.get(id);
    return {
      callId: found.call.id,
      name: found.call.name,
      arguments: (isRecord(found.call.arguments) ? found.call.arguments : {}) as JsonObject,
      resultText: result?.content ?? "",
      ...(result?.details !== undefined ? { resultDetails: result.details } : {}),
      isError: result?.isError ?? false,
      timestamp: found.timestamp,
      ...(result !== undefined ? { resultTimestamp: result.timestamp } : {}),
    };
  });
}

/** 翻页读取 entry 区间（升序）。 */
export async function loadEntriesAscending(
  reader: EntriesReader,
  query: { minEntryId?: EntryId; maxEntryId?: EntryId },
  context: Context,
  limitPerPage = 500,
): Promise<EntryRecord[]> {
  const out: EntryRecord[] = [];
  let cursor: unknown = undefined;
  for (;;) {
    const page = await reader.entries({ ...query, order: "ascending" }, limitPerPage, cursor as never, context);
    out.push(...page.items);
    if (page.next === undefined || page.items.length === 0 || out.length > 20_000) break;
    cursor = page.next;
  }
  return out;
}

/** 当前正在运行的 run 的 entries（按 live.run.first 切起；无 first 时退回最近 500 条）。 */
export async function loadCurrentRunEntries(api: HookApi, context: Context): Promise<EntryRecord[]> {
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  const first = live?.run?.first;
  if (first !== undefined) {
    return await loadEntriesAscending(api, { minEntryId: first }, context);
  }
  const page = await api.entries({ order: "descending" }, 500, undefined, context);
  return [...page.items].reverse();
}

/** 一条 assistant 消息里的文本（用于解析 judge 等 side call 返回）。 */
export function assistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("");
}

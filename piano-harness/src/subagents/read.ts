/**
 * 子会话的事务内读取（park 醒来后组结果用）：最后一条 assistant 文本与 usage 合计。
 * 全部在调用方给的 Tx 内进行（api.commit / harness.commit 皆可），本模块不做提交。
 */

import { UsageDoc, type ConversationId, type EntryRecord, type Tx } from "@earendil-works/pi-durable";
import type { SubagentUsage } from "./types";
import { isRecord } from "../server/util";

/** AssistantMessage content 里的纯文本拼接（thinking/toolCall 等块忽略）。 */
function assistantEntryText(entry: EntryRecord): string {
  const message: unknown = entry.model?.[0];
  if (!isRecord(message) || message.role !== "assistant") return "";
  const content: unknown = message.content;
  const texts: string[] = [];
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const block of content) {
      const candidate: unknown = block;
      if (isRecord(candidate) && candidate.type === "text" && typeof candidate.text === "string") {
        texts.push(candidate.text);
      }
    }
  }
  return texts.join("");
}

/** 子会话的最终回答：最新一条有文本的 pi.assistant（EntryQuery 缺省降序）。 */
export async function readChildAnswer(tx: Tx, conversationId: ConversationId): Promise<string> {
  const page = await tx.scanEntries({ conversationId }, 200, undefined);
  for (const entry of page.items) {
    if (entry.kind !== "pi.assistant") continue;
    const text = assistantEntryText(entry);
    if (text !== "") return text;
  }
  return "";
}

/** 一个 usage 桶的计数（JSON 表示，缺项按 0）。 */
function addBucket(total: SubagentUsage, usage: unknown): void {
  if (!isRecord(usage)) return;
  const read = (key: string): number => (typeof usage[key] === "number" ? (usage[key] as number) : 0);
  total.input += read("input");
  total.output += read("output");
  total.cacheRead += read("cacheRead");
  total.cacheWrite += read("cacheWrite");
}

/**
 * 子会话的 usage 合计（pi.usage.models 各模型桶相加；工具桶不记模型身份，不重复计）。
 * 没有任何花销（如无模型跑失败）返回 undefined，details 里省略 usage 字段。
 */
export async function readChildUsage(tx: Tx, conversationId: ConversationId): Promise<SubagentUsage | undefined> {
  const state = await tx.doc(UsageDoc, conversationId);
  const total: SubagentUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const value of Object.values(state.models)) addBucket(total, value);
  return total.input + total.output > 0 ? total : undefined;
}

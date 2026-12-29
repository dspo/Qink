/**
 * 会话分叉图（docs/piano-protocol.md §4 conversations.graph / §12）：给定一个
 * 会话，沿 parent 边上溯到根，再收全部后代，返回家族节点摘要与边。
 *
 * 边有两种：fork 的 parent 边（ConversationRecord.parent，fork at 在边上）、
 * 子代理的 owner 边（ConversationRecord.owner，subagent 工具的 task 派生）。
 * 家族闭包用 id 升序全量扫描迭代到不动点（parent/owner 通常指向前建的会话，
 * 单趟一般就收敛；迭代只是防御环/乱序）。
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, ConversationRecord, Harness } from "@earendil-works/pi-durable";
import { conversationSummary, type ConversationSummary } from "./meta";
import { namedError } from "./process";

/** 契约 §4 的一条家族边。 */
export interface ForkGraphEdge {
  /** 父会话 id（fork 来源或子代理的父会话）。 */
  from: number;
  /** 子会话 id。 */
  to: number;
  kind: "fork" | "subagent";
  /** fork 的分叉点条目 id（subagent 边没有）。 */
  at?: number;
}

/** 家族成员记录（家族 id → 记录）。 */
async function familyRecords(tx: import("@earendil-works/pi-durable").Tx, start: ConversationRecord): Promise<Map<ConversationId, ConversationRecord>> {
  const family = new Map<ConversationId, ConversationRecord>([[start.id, start]]);
  // 上溯到根（parent 边；断链即止——来源会话被删等极端实况不阻塞 graph）
  let cursor = start;
  while (cursor.parent !== undefined) {
    const parent = await tx.conversation(cursor.parent.conversationId);
    if (parent === undefined) break;
    family.set(parent.id, parent);
    cursor = parent;
  }
  // 下代收全（不动点）：fork 的 parent 边 + 子代理的 owner 边
  const page = await tx.scanConversations({ order: "ascending" }, 10_000, undefined);
  let grew = true;
  while (grew) {
    grew = false;
    for (const record of page.items) {
      if (family.has(record.id)) continue;
      const parentId = record.parent?.conversationId ?? record.owner?.conversationId;
      if (parentId !== undefined && family.has(parentId)) {
        family.set(record.id, record);
        grew = true;
      }
    }
  }
  return family;
}

/** conversations.graph 的实现：`{ nodes, edges }`（节点按 id 升序）。 */
export async function conversationGraph(harness: Harness, conversationId: ConversationId): Promise<{ nodes: ConversationSummary[]; edges: ForkGraphEdge[] }> {
  return harness.commit(async (tx) => {
    const start = await tx.conversation(conversationId);
    if (start === undefined) throw namedError("NotFound", `conversation not found: ${conversationId}`);
    const family = await familyRecords(tx, start);
    const nodes: ConversationSummary[] = [];
    for (const record of family.values()) nodes.push(await conversationSummary(tx, record));
    nodes.sort((a, b) => a.id - b.id);
    const edges: ForkGraphEdge[] = [];
    for (const record of family.values()) {
      // 根没有入边；fork 边的 reason 标签在节点的 summary.forkOrigin 上（§7）
      if (record.parent !== undefined && family.has(record.parent.conversationId)) {
        edges.push({ from: record.parent.conversationId, to: record.id, kind: "fork", at: record.parent.at });
      } else if (record.owner !== undefined && family.has(record.owner.conversationId)) {
        edges.push({ from: record.owner.conversationId, to: record.id, kind: "subagent" });
      }
    }
    edges.sort((a, b) => a.to - b.to);
    return { nodes, edges };
  }, BACKGROUND_CONTEXT);
}

/**
 * piano.ask：会话级待答提问文档。
 *
 * - 值形状 `{ pending: PendingAsk | null }`，version 1；scope conversation /
 *   history latest / fork initial——分叉不继承父会话的待答提问。
 * - 工具任务写入（fresh execute），答案/忽略/让位/中止时清空；频道挂
 *   `watchDoc` 推 `ask` 事件，宿主据 pending 画提问卡。
 */

import { defineDoc } from "@earendil-works/pi-durable";
import type { ConversationDocToken, JsonObject, Tx, ConversationId } from "@earendil-works/pi-durable";
import type { PendingAsk, PianoAskState } from "./types";

export const PianoAskDoc = defineDoc<JsonObject>({
  kind: "piano.ask",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: (): JsonObject => ({ pending: null }),
  checkpointWhen: () => false,
}) as unknown as ConversationDocToken<PianoAskState>;

/** 写入待答提问（fresh execute 用）。 */
export async function setPendingAsk(
  tx: Tx,
  conversationId: ConversationId,
  pending: PendingAsk | null,
): Promise<void> {
  const doc = await tx.doc(PianoAskDoc, conversationId);
  doc.pending = pending;
}

/** 只清 callId 匹配的待答项（幂等；cancel / wake / 频道应答共用）。 */
export async function clearPendingAsk(
  tx: Tx,
  conversationId: ConversationId,
  callId: string,
): Promise<boolean> {
  const doc = await tx.doc(PianoAskDoc, conversationId);
  if (doc.pending?.callId !== callId) return false;
  doc.pending = null;
  return true;
}

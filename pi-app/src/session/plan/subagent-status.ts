/**
 * 名册六态的展示词与色调（单一出处）：计划节的名册头行与转录里 dispatch 卡的
 * 行尾状态文字共用——同一份状态事实两处同词同色，不再各造一套。
 * 文案键与状态名一一对应（i18n 词表）；failed 走 destructive，其余安静——状态
 * 语义由狐獴表情 + 文字承担，颜色不重复编码。
 */
import { K, t } from "@/ui/i18n";
import type { SubagentStatus } from "@steer/pi-contracts";

/** 六态文案（statusLabel）：名册的 queued「排队中」说的是子代理排队 */
export function statusLabel(status: SubagentStatus): string {
  switch (status) {
    case "queued":
      return t(K.subagents.queued);
    case "running":
      return t(K.subagents.running);
    case "settled":
      return t(K.subagents.settled);
    case "failed":
      return t(K.subagents.failed);
    case "aborted":
      return t(K.subagents.aborted);
    case "interrupted":
      return t(K.subagents.interrupted);
  }
}

/** 状态文字的色调（照名册 StatusText 的形）：failed destructive，其余安静 */
export const STATUS_TONE: Record<SubagentStatus, string> = {
  queued: "text-faint",
  running: "text-foreground",
  settled: "text-muted-foreground",
  failed: "text-destructive",
  aborted: "text-muted-foreground",
  interrupted: "text-muted-foreground",
};

/**
 * 名册六态的展示词、色调与可见性（单一出处）：计划节的名册头行与转录里
 * dispatch 卡的状态文字共用——同一份状态事实两处同词同色。
 *
 * 颜色不随机分配给 agent：进行中统一蓝（--info）、已完成/已交付统一绿
 * （--success），失败走 destructive，其余安静。agent 图标与名字、其 todos
 * 的竖线都按同一套状态色着色（见 STATUS_TONE / STATUS_SPINE_TONE）。
 */
import { K, t } from "@/ui/i18n";
import type { SubagentRun, SubagentStatus } from "@steer/pi-contracts";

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

/** 状态文字 / agent 名 / agent 图标共用的状态色：进行中蓝、完成绿、失败红，
 *  排队与已停止/已中断安静（不再按 agent 随机分配身份色） */
export const STATUS_TONE: Record<SubagentStatus, string> = {
  queued: "text-muted-foreground",
  running: "text-info",
  settled: "text-success",
  failed: "text-destructive",
  aborted: "text-muted-foreground",
  interrupted: "text-muted-foreground",
};

/** agent → todos 竖线的状态色（半透明，退到图标/文字后面；与 STATUS_TONE 同语义） */
export const STATUS_SPINE_TONE: Record<SubagentStatus, string> = {
  queued: "bg-muted-foreground/25",
  running: "bg-info/35",
  settled: "bg-success/35",
  failed: "bg-destructive/35",
  aborted: "bg-muted-foreground/25",
  interrupted: "bg-muted-foreground/25",
};

/** 已交付（settled，或结果已被主会话模型读过 collected）的子代理不再显示
 *  自己的 todos：它的计划已消费完，留作历史噪声 */
export function subagentTodosHidden(run: Pick<SubagentRun, "status" | "collected">): boolean {
  return run.collected === true || run.status === "settled";
}
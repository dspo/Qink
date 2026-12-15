/**
 * Agent 状态图标：lucide Bot / BotCheck（取代旧狐獴状态表情）。
 * 未完成态一律 Bot，已交付/完成态 BotCheck；颜色由状态色（STATUS_TONE）
 * 统一决定：进行中蓝、完成绿、失败红、其余安静。plan 名册与转录 dispatch 卡共用。
 */
import { Bot, BotCheck } from "lucide-react";
import { cn } from "cn";
import type { SubagentStatus } from "@steer/pi-contracts";
import { STATUS_TONE } from "@/session/plan/subagent-status";

export function AgentIcon(props: { status: SubagentStatus; size?: number; className?: string }) {
  const done = props.status === "settled";
  const Icon = done ? BotCheck : Bot;
  return (
    <Icon
      size={props.size ?? 16}
      data-agent-icon={done ? "bot-check" : "bot"}
      aria-hidden="true"
      className={cn("flex-none", STATUS_TONE[props.status], props.className)}
    />
  );
}
/**
 * Agent 身份色（agents-plan_todos 双形态改造）：多 Agent 态里每个 Agent 一份
 * 彼此不同、低饱和舒适的颜色——组头狐獴与 Agent 名着色用。
 *
 * ## 色相
 * 7 个基色（蓝 212 / 靛 246 / 紫 280 / 品红 315 / 玫红 342 / 橙 24 / 青 188）
 * 按 Agent 序轮转 ±6° 抖动（AgentHueJitter）防撞色。与语义色相带的实测最小距
 * （带 = 基色 ±6°；语义色相现算自 theme.css 浅/深两套，门禁见 agent-colors.test）：
 *
 *   up 绿 155.4/155.7      ≥26.3°
 *   warn 琥珀 35.7/35.9    ≥5.7°
 *   destructive 红 354.0   ≥6.0°
 *   info 蓝 224.6/220.5    2.5°（212 带 206–218 紧邻 info 深色端）
 *   brand 紫 248.5/255.1   0°（246 带 240–252 整段压在浅色 brand 色相上）
 *
 * 如实结论：绿/琥珀/红三方留 ≥5° 余量且有门禁锁；蓝/紫两方与 info/brand 重叠
 * 是配色环的容量限制——蓝区被 info(220) 与 brand(248) 掐成 25° 窄带，7 个 12°
 * 宽的带塞不进去（把 212 挪开就撞 info，把 246 挪开就撞 brand 另一端）。重叠靠
 * 饱和度/明度区分，且身份色只上狐獴与 Agent 名（info 只做 6px 状态点、brand 只
 * 出现于 spinner/链接/主按钮），不承担状态语义、不双重编码。
 *
 * ## 明度
 * 主题档 `--agent-fg-l`（浅 42% / 深 68%，theme.css）＋各基色补偿 SHIFTS——
 * 同一 HSL 明度不等于同一感知亮度：浅底要「压暗才清楚」（青 42% 对 --muted 仅
 * 2.5:1、橙 3.8:1），深底却要「提亮才清楚」（靛 68% 对深 --muted 只有 4.34:1）。
 * 故补偿有正有负，按实测取最小可行偏移：青 −12pp、橙 −4pp、靛 +1pp，其余 0。
 * 全 7 色 × 浅/深 ×（--background, --muted）最差：浅 4.51:1（橙族）／深 4.62:1
 * （靛族），门禁见 agent-colors.test（把四组底色都算了进去）。
 *
 * ## 索引
 * 主 Agent 恒 0，子 Agent 按 startedAt 升序取 1..n（agent-plan.tsx 现算）。
 * 名册条目增删会让后续索引平移——颜色是装饰性身份，可接受。
 */
import type { CSSProperties } from "react";

/** 基色环（hue，度） */
export const AGENT_BASE_HUES = [212, 246, 280, 315, 342, 24, 188] as const;

/** 色相抖动幅度（±度）：避免相邻轮转撞成同色 */
export const AGENT_HUE_JITTER = 6;

/** 饱和度档位（%） */
const SATS = [50, 54, 58, 62] as const;

/** 各基色的明度补偿（百分点，加在主题档 --agent-fg-l 上；序同 AGENT_BASE_HUES）
 * ——青 −12（浅底太亮）、橙 −4（浅底临界）、靛 +1（深底偏暗），其余不动；
 * 正负都有是因为浅底要压、深底要提（见文件头「明度」）。 */
const SHIFTS = [0, 1, 0, 0, 0, -4, -12] as const;

const baseIndexOf = (index: number) => ((index % AGENT_BASE_HUES.length) + AGENT_BASE_HUES.length) % AGENT_BASE_HUES.length;

/** 第 index 个 Agent 的色相（基色 ±抖动） */
export function agentHue(index: number): number {
  const base = AGENT_BASE_HUES[baseIndexOf(index)]!;
  const jitter = ((((index * AGENT_HUE_JITTER) % 13) + 13) % 13) - AGENT_HUE_JITTER;
  return ((((base + jitter) % 360) + 360) % 360);
}

/** 第 index 个 Agent 的饱和度（%） */
export function agentSat(index: number): number {
  return SATS[(((index * 3) % SATS.length) + SATS.length) % SATS.length]!;
}

/** 第 index 个 Agent 的明度补偿（百分点，可正可负：浅底压暗、深底提亮） */
export function agentLightnessShift(index: number): number {
  return SHIFTS[baseIndexOf(index)]!;
}

/** 组头根节点挂的 CSS 变量：色相/饱和度/明度补偿（主题档由 theme.css 给） */
export function agentColorStyle(index: number): CSSProperties {
  return {
    "--agent-h": `${agentHue(index)}`,
    "--agent-s": `${agentSat(index)}%`,
    "--agent-shift": `${agentLightnessShift(index)}%`,
  } as CSSProperties;
}

/** 狐獴 tint 与 Agent 名的 color 引用：明度 = 主题档 + 基色补偿（两变量都由
 * agentColorStyle 挂在组头根节点上，故本串只能在组头子树内使用） */
export const AGENT_COLOR = "hsl(var(--agent-h) var(--agent-s) calc(var(--agent-fg-l) + var(--agent-shift)))";

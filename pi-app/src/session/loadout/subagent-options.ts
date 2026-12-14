/**
 * 子代理的思考档位与覆写规则（装载块的「本对话配置」弹层与计划节的委派面板
 * 共用）：档位选项随所选模型走 SDK 实际支持档（loadout subagents 面的 levels
 * 投影，不硬编码七档），旧后端缺 levels 时回落扩展梯。模型目录的条目形状与
 * 初值（modelPickerGroups / firstModelValue）单一出处在 session/model-options，
 * 本文件不再另存一份。
 */
import { loadoutFor } from "@/store/loadout";

/** reasoning effort 梯（contracts SubagentLoadoutOverride.thinking 的词汇） */
export const EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** 一个模型实际支持的档位；没有 levels 投影时回落扩展梯 */
export function effortLevelsFor(sessionId: string, model: string): string[] {
  return loadoutFor(sessionId)?.faces.subagents.levels?.[model] ?? [...EFFORT_LEVELS];
}

/** 把档位收进支持档：在就原样，否则 medium，再否则末档 */
export function clampEffort(value: string, opts: string[]): string {
  return opts.includes(value) ? value : opts.includes("medium") ? "medium" : (opts[opts.length - 1] ?? "off");
}

/** 委派面板两个下拉里「不覆盖」那一项的值（空串在 Select 里不是好值） */
export const DEFAULT_OVERRIDE = "default";

/** 覆写字段的上线值：没选（空串）与「默认」项都是不覆盖——不带键 */
export function overrideValue(value: string): string {
  return value === "" || value === DEFAULT_OVERRIDE ? "" : value;
}

/** 选定模型下档位草稿成不成立：没选、「默认」、或模型支持的档位成立；草稿与目录
 *  脱节（换模型后留着一个它不认的档）不成立 */
export function effortAllowed(thinking: string, levels: string[]): boolean {
  return thinking === "" || thinking === DEFAULT_OVERRIDE || levels.includes(thinking);
}

/** 可以委派的代理名：loadout subagents 面里生效的那些（items）；没有 loadout 投影
 *  （旧后端 / 只读镜像）就是空——调用方退回手输名字 */
export function dispatchableAgents(sessionId: string): string[] {
  const face = loadoutFor(sessionId)?.faces.subagents;
  return face ? [...face.items] : [];
}

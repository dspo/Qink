/**
 * 工具结果卡的注册表（ tool-cards.ts 同形）：按 pi 的工具名分派渲染器。
 * 注册表故意很小：模块按工具名注册自己的卡；没有注册、或结果没有 details 的
 * 工具走紧凑行。details 是模型可控数据：卡只读它，不把它插进 HTML、不 eval，
 * 也不推导它没带的东西（行的状态仍来自传输层，不是 details 字段）。
 */
import type { ReactNode } from "react";

/** 卡渲染器收到什么：工具、它的参数、它的 details、它的状态与位置 */
export interface ToolCardProps {
  name: string;
  entryId?: string;
  /** 工具调用的参数（Pi 的 rawInput 原样；模型可控，卡自己验形状） */
  rawInput?: unknown;
  details: unknown;
  state: "running" | "done" | "failed";
  /** 这一行是不是转录的最后一行：ask 结果卡据此默认展开、随后自动折叠 */
  isLast: boolean;
}

export type ToolCardRenderer = (props: ToolCardProps) => ReactNode;

const renderers = new Map<string, ToolCardRenderer>();

/** 按工具名注册；同名再注册是替换（最后一个模块赢） */
export function registerToolCard(name: string, renderer: ToolCardRenderer): void {
  renderers.set(name, renderer);
}

export function toolCardFor(name: string): ToolCardRenderer | undefined {
  return renderers.get(name);
}

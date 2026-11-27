/**
 * 工具结果卡的注册表（ tool-cards.ts 同形）：按 pi 的工具名分派渲染器。
 * 注册表故意很小：模块按工具名注册自己的卡；没有注册、或结果没有 details 的
 * 工具走紧凑行。details 是模型可控数据：卡只读它，不把它插进 HTML、不 eval，
 * 也不推导它没带的东西（行的状态仍来自传输层，不是 details 字段）。
 */
import type { ReactNode } from "react";

/** 卡渲染器收到什么：工具、它的 details、它的状态 */
export interface ToolCardProps {
  name: string;
  entryId?: string;
  details: unknown;
  state: "running" | "done" | "failed";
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

/**
 * 工具结果卡的注册表：按 pi 的工具名分派渲染器。
 * 注册表故意很小：模块按工具名注册自己的卡；没有注册、或结果没有 details 的
 * 工具走紧凑行。声明了 `always` 的卡例外——任何阶段（pending/in_progress，details
 * 还没到）都走卡（dispatch 卡的「正在派发」就活在执行中）。details 是模型可控
 * 数据：卡只读它，不把它插进 HTML、不 eval，也不推导它没带的东西（行的状态仍
 * 来自传输层，不是 details 字段）。
 */
import type { ReactNode } from "react";
import type { ToolStatus } from "@/store/transcript";

/** 卡渲染器收到什么：工具、它的参数、它的 details、它的现状与位置 */
export interface ToolCardProps {
  name: string;
  /** 所属会话 id：名册投影与只读镜像页签都按它取（dispatch 卡） */
  sessionId?: string;
  entryId?: string;
  /** 工具调用的参数（Pi 的 rawInput 原样；模型可控，卡自己验形状） */
  rawInput?: unknown;
  /** 结果的 details（Pi 原样搬运；pending/in_progress 时往往还没有） */
  details: unknown;
  /** 调用条目的现状：dispatch 卡的阶段推导在执行期间跟随（status 在条目上，
   *  不在 details 里；output 是失败原因与结果泳道的来源） */
  status: ToolStatus;
  output: string;
  /** 这一行是不是转录的最后一行：ask 结果卡据此默认展开、随后自动折叠 */
  isLast: boolean;
}

export type ToolCardRenderer = (props: ToolCardProps) => ReactNode;

/** 注册选项：always = 任何阶段都渲染（缺省只对「有 details 的结果」分派） */
export interface ToolCardOptions {
  always?: boolean;
}

interface Registration {
  renderer: ToolCardRenderer;
  always: boolean;
}

const renderers = new Map<string, Registration>();

/** 按工具名注册；同名再注册是替换（最后一个模块赢） */
export function registerToolCard(name: string, renderer: ToolCardRenderer, options?: ToolCardOptions): void {
  renderers.set(name, { renderer, always: options?.always === true });
}

/** 按工具名取渲染器；没有注册返回 undefined */
export function toolCardFor(name: string): ToolCardRenderer | undefined {
  return renderers.get(name)?.renderer;
}

/** 这张卡是否声明了「任何阶段都渲染」 */
export function toolCardAlways(name: string): boolean {
  return renderers.get(name)?.always ?? false;
}

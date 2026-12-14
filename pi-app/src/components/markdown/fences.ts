/**
 * 围栏渲染器注册表：按围栏语言把代码块交给专门的渲染器。内置的 svg 与
 * mermaid 走同一张表（应用可再注册别的语言，如 A2UI 这类异步渲染器）。
 */
import { useSyncExternalStore, type ComponentType } from "react";

/** 围栏渲染器的属性面 */
export interface FenceProps {
  /** 围栏内的源码 */
  code: string;
  /** 归一后的语言名（小写） */
  language: string;
  /** 语言标记之后的部分（如 `{1} title="x"`）；没有则 undefined */
  meta?: string;
  /** 流入中（围栏尚未闭合）：染色、画图这类重活留给闭合之后 */
  incomplete: boolean;
}

export type FenceComponent = ComponentType<FenceProps>;

/** 内置渲染器（svg、mermaid）：应用注册的同名渲染器优先，注销后回到内置 */
const builtIn = new Map<string, FenceComponent>();
/** 应用经 registerFence 注册的渲染器 */
const registered = new Map<string, FenceComponent>();

let version = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): number {
  return version;
}

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

/** 模块初始化时登记内置渲染器 */
export function registerBuiltInFence(language: string, component: FenceComponent): void {
  builtIn.set(language, component);
}

/**
 * 注册围栏语言的渲染器；返回注销函数。同名的既有注册被替换，注销后该语言
 * 回到内置渲染器（没有则回到普通代码块）。
 */
export function registerFence(language: string, component: FenceComponent): () => void {
  registered.set(language, component);
  notify();
  return () => {
    if (registered.get(language) !== component) return;
    registered.delete(language);
    notify();
  };
}

/**
 * 取某语言的渲染器与来路（随注册表变化重渲染）。来路决定兜底方式：应用渲染器
 * 可能落 null（不归它画），需要外层套「落空退回普通代码块」的观察壳；内置渲染器
 * 各自带退路，产物结构有的靠子选择器锚定（mermaid），不能多一层壳。
 */
export function useFenceRenderer(language: string): { component: FenceComponent | undefined; fromApp: boolean } {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  const app = registered.get(language);
  if (app) return { component: app, fromApp: true };
  return { component: builtIn.get(language), fromApp: false };
}

/**
 * 重依赖（mermaid、Shiki）的延迟装载开关：组件测试在预载里关掉——断言的
 * 是结构（代码占位、素代码块），不拉大库。
 */
const lazyLibs = { enabled: true };

export function setLazyLibsEnabled(enabled: boolean): void {
  lazyLibs.enabled = enabled;
}

export function lazyLibsEnabled(): boolean {
  return lazyLibs.enabled;
}

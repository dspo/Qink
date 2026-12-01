/**
 * glue 独立 typecheck 门禁的最小 ambient 声明（评审 B3）：CI 不 fetch 上游，
 * 胶水对上游模块的依赖面在这里定型——上游 shape 变化时此处与 vite 构建一起
 * loudly 失败。声明只覆盖 glue 实际用到的导出，形状对照 pin tag v0.1.55。
 */
declare module "@/platform/webBridge" {
  export function encodeWebArgs(value: unknown, channels?: number[]): unknown;
}
declare module "@/platform/platformInfo" {
  export const usePlatform: {
    getState(): { os: string; overlayTitleBar: boolean; framelessTitleBar: boolean };
    setState(p: { overlayTitleBar?: boolean; framelessTitleBar?: boolean }): void;
    subscribe(fn: () => void): () => void;
  };
}
declare module "@/platform/i18n" {
  export function setLocale(value: string): Promise<string>;
  export const useI18n: { getState(): { locale: string } };
}
declare module "@/platform/actions" {
  export function executeAction(id: string, arg?: unknown): Promise<boolean>;
}

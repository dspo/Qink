/**
 * 宿主注入面：Markdown 里仅有的两处宿主语义（链接缺省打开行为、mermaid 主题
 * 深浅）由应用入口一次性配置（configureMarkdownHost），全挂载面生效。
 * 未配置时诚实降级：链接点击 warn 一次、不导航；mermaid 主题恒 default。
 *
 * 主题源是 get+subscribe 形状（React useSyncExternalStore 直读），不绑定任何
 * 响应式库。
 */

/** mermaid 主题名（mermaid.initialize 的 theme 值） */
export type MarkdownTheme = "dark" | "default";

/** 主题源：读一次 + 订阅变化（useSyncExternalStore 的 store 形状） */
export interface MarkdownThemeSource {
  get(): MarkdownTheme;
  subscribe(onChange: () => void): () => void;
}

export interface MarkdownHostConfig {
  /**
   * 链接缺省打开行为（pi-app 接桥：单击集成浏览器新页签、主修饰键系统默认
   * 浏览器、危险 scheme 拒绝）。调用方给 onLinkPress 时本配置不被走到。
   */
  openLink: (url: string, modifiers: { control: boolean; meta: boolean }) => void | Promise<void>;
  /** mermaid 主题源（宿主外壳深浅）；缺省恒 default 且不订阅 */
  theme?: MarkdownThemeSource;
}

let hostConfig: MarkdownHostConfig | null = null;
let warned = false;

/** 未配置时的常量降级面（模块级单例——保证 get/subscribe 引用稳定，不触发
 * useSyncExternalStore 反复重订阅） */
const FALLBACK: MarkdownHostConfig = {
  openLink: () => undefined,
};

/** 应用入口调用一次；重复调用以最后一次为准 */
export function configureMarkdownHost(config: MarkdownHostConfig): void {
  hostConfig = config;
}

/** 组件内取主题源（稳定引用） */
export function markdownThemeSource(): MarkdownThemeSource {
  return hostConfig?.theme ?? STATIC_DEFAULT_THEME;
}

const STATIC_DEFAULT_THEME: MarkdownThemeSource = {
  get: () => "default",
  subscribe: () => () => undefined,
};

/** 组件内链接触发缺省打开 */
export function markdownOpenLink(url: string, modifiers: { control: boolean; meta: boolean }): void | Promise<void> {
  const config = hostConfig ?? fallbackWithWarning();
  return config.openLink(url, modifiers);
}

function fallbackWithWarning(): MarkdownHostConfig {
  if (!warned) {
    warned = true;
    console.warn(
      "[markdown] configureMarkdownHost() 未调用：链接缺省行为降级为不导航。"
        + "应用入口请调用 configureMarkdownHost({ openLink, theme? })。",
    );
  }
  return FALLBACK;
}

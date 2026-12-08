/**
 * `zu launch` 的 picker：pi-tui SelectList 上的三步选择（agent → provider →
 * model）。逻辑与渲染分层——过滤、排序、徽标映射、默认选中都是纯函数（可
 * 单测），TUI 壳只做装配与生命周期（`runPickerStep`）。
 *
 * 视觉参数（目视验收参考）：主列宽 20–28 列（SelectList 布局参数），每屏
 * 最多 10 行，徽标符号 api-key `✓` / oauth ready `●` / needs-refresh `↻` /
 * not-logged-in `○`；未登录 provider 置灰不可选（选中回车无效）。
 *
 * Esc / Ctrl+C 取消 → runPickerStep resolve undefined → launch 不启动、
 * exit 0 静默。TUI 只在真 TTY 下构造（launch 分支已挡，壳内再断言一次）。
 */

import {
  type Component,
  ProcessTerminal,
  SelectList,
  type SelectListTheme,
  type SelectItem,
  TuiMainScreen,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { AGENT_PROTOCOLS, type LauncherAgent } from "./inject";
import { effectiveApi, type LauncherConfig, type LauncherModel, type LauncherProvider } from "./source";
import type { CredentialState } from "./auth";

// ── 纯层：徽标 ──────────────────────────────────────────────────────

/**
 * launch 支持的 agent 名清单——**单一事实源**：从 inject 的协议过滤表键派生
 * （th_Y7ZZQB：此前四处独立定义，加一个 agent 要改四处、漏一处运行时静默
 * 不认）。`--agent` 校验、picker 的 agent 步、send 的前缀反查、help 文案
 * 全部引这里。
 */
export const AGENT_KEYS: readonly LauncherAgent[] = Object.keys(AGENT_PROTOCOLS) as LauncherAgent[];

/** agent 的一句话定位（picker 的 agent 步描述行）。 */
const AGENT_DESCRIPTIONS: Record<LauncherAgent, string> = {
  claude: "Claude Code CLI（anthropic-messages）",
  codex: "Codex CLI（openai 系协议）",
  copilot: "GitHub Copilot CLI（三协议通吃）",
};

/** 凭据徽标的四个值（`zu models` 与 picker 共用）。 */
export type CredentialBadge = "api-key" | "ready" | "needs-refresh" | "not-logged-in";

/** CredentialState → 徽标；api-key 无状态细分，oauth 看 ready/needs-refresh。 */
export function credentialBadge(state: CredentialState): CredentialBadge {
  switch (state.kind) {
    case "api-key":
      return "api-key";
    case "oauth":
      return state.status;
    case "not-logged-in":
      return "not-logged-in";
  }
}

/** 徽标的符号与颜色（SGR；零宽不影响列宽计算）。 */
export const BADGE_MARKS: Record<CredentialBadge, { glyph: string; sgr: string }> = {
  "api-key": { glyph: "✓", sgr: "\x1b[32m" }, // 绿
  ready: { glyph: "●", sgr: "\x1b[32m" }, // 绿
  "needs-refresh": { glyph: "↻", sgr: "\x1b[33m" }, // 黄
  "not-logged-in": { glyph: "○", sgr: "\x1b[2m" }, // 灰
};

const SGR_RESET = "\x1b[22;39m";

/** 徽标字符串（picker 的 description 与 `zu models` 的人话行共用符号语义）。 */
export function formatBadge(badge: CredentialBadge): string {
  const { glyph, sgr } = BADGE_MARKS[badge];
  return badge === "not-logged-in" ? `${glyph} 未登录` : `${glyph} ${badge}`;
}

// ── 纯层：条目构建 / 过滤 / 排序 / 默认 ──────────────────────────────

export interface PickerItem extends SelectItem {
  /** 置灰不可选（not-logged-in 的 provider）。 */
  disabled?: boolean;
}

const DIM = "\x1b[2m";
const DIM_RESET = "\x1b[22m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const COLOR_RESET = "\x1b[39m";

/** provider 条目：名 + 徽标；not-logged-in 置灰不可选。 */
export function buildProviderItems(
  providers: LauncherProvider[],
  badgeOf: (provider: LauncherProvider) => CredentialBadge,
): PickerItem[] {
  return providers.map((provider) => {
    const badge = badgeOf(provider);
    const disabled = badge === "not-logged-in";
    const name = provider.name ?? provider.id;
    const mark = BADGE_MARKS[badge];
    const label = disabled
      ? `${DIM}${name}${DIM_RESET}  ${mark.glyph} 未登录${DIM_RESET}`
      : `${name}  ${mark.sgr}${mark.glyph} ${badge === "api-key" ? "key" : badge === "ready" ? "oauth" : "刷新"}${COLOR_RESET}`;
    return {
      value: provider.id,
      label,
      description: provider.api !== undefined ? `api: ${provider.api}` : undefined,
      ...(disabled ? { disabled: true } : {}),
    };
  });
}

/** agent 条目：清单派生自 AGENT_KEYS，定位取 AGENT_DESCRIPTIONS。 */
export function buildAgentItems(): PickerItem[] {
  return AGENT_KEYS.map((agent) => ({
    value: agent,
    label: agent,
    description: AGENT_DESCRIPTIONS[agent],
  }));
}

/** model 条目：id 为主列，name / reasoning 进描述。 */
export function buildModelItems(models: LauncherModel[]): PickerItem[] {
  return models.map((model) => ({
    value: model.id,
    label: model.name !== undefined ? `${model.id}  ${DIM}${model.name}${DIM_RESET}` : model.id,
    description: model.reasoning === true ? "reasoning" : undefined,
  }));
}

/**
 * agent 视角的协议过滤：provider 留下「至少有一个模型协议匹配」的；模型
 * 按 `effectiveApi` ∈ AGENT_PROTOCOLS[agent] 过滤。纯函数。
 */
export function providersForAgent(providers: LauncherProvider[], agent: LauncherAgent): LauncherProvider[] {
  const allowed = AGENT_PROTOCOLS[agent];
  return providers.filter((provider) => provider.models.some((model) => allowed.includes(effectiveApi(provider, model) ?? "")));
}

export function modelsForAgent(provider: LauncherProvider, agent: LauncherAgent): LauncherModel[] {
  const allowed = AGENT_PROTOCOLS[agent];
  return provider.models.filter((model) => allowed.includes(effectiveApi(provider, model) ?? ""));
}

/**
 * picker 的过滤口径与 SelectList.setFilter 一致：value 的不区分大小写前缀
 * 匹配。纯函数。
 */
export function filterPickerItems(items: PickerItem[], query: string): PickerItem[] {
  const lowered = query.toLowerCase();
  return items.filter((item) => item.value.toLowerCase().startsWith(lowered));
}

/**
 * 排序：可选的在前（保持配置文件顺序），置灰不可选的垫底。纯函数，稳定。
 */
export function sortProvidersForPicker(items: PickerItem[]): PickerItem[] {
  const selectable = items.filter((item) => item.disabled !== true);
  const disabled = items.filter((item) => item.disabled === true);
  return [...selectable, ...disabled];
}

/** 默认选中：settings 缺省值命中列表取之，否则 0。纯函数。 */
export function defaultPickerIndex(items: PickerItem[], preferred?: string): number {
  if (preferred === undefined) return 0;
  const index = items.findIndex((item) => item.value === preferred);
  return index >= 0 ? index : 0;
}

// ── TUI 壳 ──────────────────────────────────────────────────────────

const selectTheme: SelectListTheme = {
  // 前缀由 SelectList 自绘（"→ "/"  "），theme.selectedPrefix 在 1.5.0 未接线。
  selectedPrefix: (text) => text,
  selectedText: (text) => `\x1b[1m${text}\x1b[21m`,
  description: (text) => `${DIM}${text}${DIM_RESET}`,
  scrollInfo: (text) => `${DIM}${text}${DIM_RESET}`,
  noMatch: (text) => `${DIM}${text}${DIM_RESET}`,
};

export interface PickerStepOptions {
  /** 每屏最多可见行数。 */
  maxVisible?: number;
  /** 预选值（settings 缺省命中时落在它上面）。 */
  preferred?: string;
}

/**
 * 一次 picker 会话：**一个** TuiMainScreen 贯穿全部步骤（th_2723RS——每步各
 * 装一套 TUI 会在步骤之间闪屏），换步只换 shell 委托的 SelectList。step()
 * resolve undefined = 用户取消（Esc / Ctrl+C）。会话结束必须 close()（幂等）；
 * 任何一步抛错都走 finally 兜底停 TUI，终端不停在 raw/备用屏态。
 * 壳内再断言一次真 TTY（launch 分支已挡过一次；测试以注入环境跑不到这里）。
 */
export interface PickerSession {
  step(title: string, items: PickerItem[], options?: PickerStepOptions): Promise<PickerItem | undefined>;
  /** 停 TUI 并清理（幂等；步骤抛错时已自动调用）。 */
  close(): void;
}

export function openPickerSession(maxVisible = 10): PickerSession {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    throw new Error("picker 需要真实终端（stdin+stdout 都是 TTY）");
  }

  const ui = new TuiMainScreen(new ProcessTerminal());
  let current: SelectList | null = null;
  let shellTitle: string | null = null;
  let closed = false;

  const shell: Component = {
    render(width: number): string[] {
      if (current === null) return [];
      const lines = shellTitle !== null ? [GREEN + shellTitle + COLOR_RESET, ""] : [];
      return [...lines, ...current.render(width)].map((line) => truncateToWidth(line, width));
    },
    handleInput(data: string): void {
      current?.handleInput(data);
    },
    invalidate(): void {},
  };

  const stopUi = (): void => {
    if (closed) return;
    closed = true;
    try {
      ui.clear();
      ui.requestRender();
    } catch {
      // 清屏失败不阻碍 stop
    }
    try {
      ui.stop();
    } catch {
      // 已停就当成功
    }
  };

  return {
    step(title: string, items: PickerItem[], options: PickerStepOptions = {}): Promise<PickerItem | undefined> {
      if (closed) return Promise.resolve(undefined);
      const byValue = new Map(items.map((item) => [item.value, item]));
      const list = new SelectList(
        items as SelectItem[],
        options.maxVisible ?? maxVisible,
        selectTheme,
        { minPrimaryColumnWidth: 20, maxPrimaryColumnWidth: 28 },
      );
      list.setSelectedIndex(defaultPickerIndex(items, options.preferred));
      shellTitle = title;
      current = list;
      ui.requestRender();

      return new Promise((resolve) => {
        list.onSelect = (selected) => {
          const item = byValue.get(selected.value);
          if (item === undefined || item.disabled === true) return; // 置灰不可选
          resolve(item);
        };
        list.onCancel = () => resolve(undefined);
      });
    },
    close(): void {
      stopUi();
    },
  };
}

/**
 * `zu launch` 的 picker：pi-tui SelectList 上的三级菜单（Agents →
 * Providers → Models）。逻辑与渲染分层——过滤、排序、徽标映射、默认选中、
 * 面包屑都是纯函数（可单测），TUI 壳只做装配与生命周期。
 *
 * 视觉参数（目视验收参考）：顶部面包屑（已完成段 = 所选值，绿色；当前步
 * 加粗；未到步置灰；分隔符 `›` 置灰），主列宽 20–28 列（SelectList 布局
 * 参数），每屏最多 10 行，底部按键提示行置灰；徽标符号 api-key `✓` /
 * oauth ready `●` / needs-refresh `↻` / not-logged-in `○`；未登录
 * provider 置灰不可选（选中回车无效）。过滤与 pi tui `/model` 一致：直接
 * 输入即按 value 前缀过滤（不区分大小写）、Backspace 回删、Esc 仍是整体
 * 取消；模型步展示 provider 全部模型，协议不匹配的置灰禁用。
 *
 * 步结果三态（PickerStepResult）：picked = Enter/→ 选中进入下一步；back =
 * ← 回退上一步（首步时调用方自行"什么也不做"）；quit = Esc/Ctrl+C 整体
 * 取消（launch exit 0 静默）。TUI 只在真 TTY 下构造（launch 分支已挡，壳
 * 内再断言一次）。会话构造即接线 pi-tui 三件套（addChild/setFocus/start），
 * close() 负责 stop() 恢复终端。
 */

import {
  type Component,
  decodeKittyPrintable,
  matchesKey,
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

// SGR 色值（全文件共用，声明在最前避免 TDZ——PICKER_HINT 等模块级常量在
// 初始化期就要用）。
const DIM = "\x1b[2m";
const DIM_RESET = "\x1b[22m";
const BOLD = "\x1b[1m";
const BOLD_RESET = "\x1b[22m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const COLOR_RESET = "\x1b[39m";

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
  claude: "Claude Code CLI",
  codex: "Codex CLI",
  copilot: "GitHub Copilot CLI",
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

// ── 纯层：三级菜单面包屑 ────────────────────────────────────────────

/**
 * 三级菜单的步名——**单一事实源**：面包屑渲染、launch 的步标题、文档与
 * 测试断言全部引这里。
 */
export const STEP_KEYS = ["Agents", "Providers", "Models"] as const;

// 面包屑配色（与徽标同族：完成绿、当前加粗、未到置灰），色值见文件头。

export interface BreadcrumbState {
  /** 步名序列（STEP_KEYS）。 */
  steps: readonly string[];
  /** 当前步下标。 */
  current: number;
  /** 已完成步的展示值（所选 value；下标 < current）。 */
  values: readonly (string | undefined)[];
}

/**
 * 三级菜单面包屑：已完成段显示所选值（绿）、当前步加粗、未到步置灰，
 * 分隔符 `›` 置灰。纯函数，单测覆盖。
 */
export function renderBreadcrumb(state: BreadcrumbState): string {
  const separator = `${DIM} › ${DIM_RESET}`;
  return state.steps
    .map((name, index) => {
      if (index < state.current) {
        const value = state.values[index] ?? name;
        return `${GREEN}${value}${COLOR_RESET}`;
      }
      if (index === state.current) return `${BOLD}${name}${BOLD_RESET}`;
      return `${DIM}${name}${DIM_RESET}`;
    })
    .join(separator);
}

/** 步名 → 面包屑行；不在三级菜单里的标题返回 undefined（调用方回退纯标题）。 */
export function breadcrumbFor(title: string, trail?: readonly string[]): string | undefined {
  const index = (STEP_KEYS as readonly string[]).indexOf(title);
  if (index < 0) return undefined;
  return renderBreadcrumb({ steps: STEP_KEYS, current: index, values: (trail ?? []).slice(0, index) });
}

/** 底部按键提示行（置灰）。 */
export const PICKER_HINT = `${DIM}↑/↓ 选择 · →/Enter 确认 · ← 回退 · 输入过滤 · Esc 取消${DIM_RESET}`;

/** 过滤行（活动时替换面包屑下的空行；▏ 作假光标）。 */
export function renderFilterLine(query: string): string {
  return `${DIM}filter › ${query}▏${DIM_RESET}`;
}

/**
 * 导航吸附（th_VAGJQB）：↑/↓/翻页落在置灰行时，从落点沿行进方向找最近的
 * 可选中项（环绕）；全禁用则原位不动。dir=1 向后（↓/pageDown），-1 向前
 * （↑/pageUp）。纯函数。
 */
export function snapToEnabled(items: PickerItem[], landedValue: string, dir: 1 | -1): number {
  const landed = items.findIndex((item) => item.value === landedValue);
  if (landed < 0) return 0;
  if (items[landed]!.disabled !== true) return landed;
  for (let step = 1; step <= items.length; step++) {
    const index = (landed + dir * step + items.length) % items.length;
    if (items[index]!.disabled !== true) return index;
  }
  return landed;
}

/** modifyOtherKeys 形态的可打印键（xterm `CSI 27;<modifier>;<codepoint>~`）。 */
function decodeModifyOtherKeysPrintable(data: string): string | undefined {
  const match = /^\x1b\[27;\d+;(\d+)~$/.exec(data);
  if (match === null) return undefined;
  const codepoint = Number(match[1]!);
  // 控制键（Enter=13/Esc=27/Backspace=127…）不进过滤词，交给键位层。
  if (codepoint < 0x20 || codepoint === 0x7f) return undefined;
  return String.fromCodePoint(codepoint);
}

/**
 * 过滤输入解析：可打印字符（legacy 单字符 / kitty CSI-u / modifyOtherKeys）
 * 追加，Backspace 回删，其余（方向键/Enter/Esc/序列）不处理交给列表键位。
 * 纯函数，单测覆盖。
 */
export function filterKeyInput(query: string, data: string): { query: string; handled: boolean } {
  // Backspace 先判（\x7f 的 charCode 127 ≥ 32，会落进 legacy 可打印兜底）；
  // 空 query 时返回未处理——交给列表键位（SelectList 不绑 backspace，零副
  // 作用）。若在空 query 时也 handled，壳层会调 setFilter("")，SelectList
  // 内部无条件 selectedIndex = 0，预选会被无声抹掉（th_ZYQEGP）。
  if (data === "\x7f" || data === "\b") {
    return query === "" ? { query, handled: false } : { query: query.slice(0, -1), handled: true };
  }
  // 三形态并集：legacy 单字符、kitty CSI-u、modifyOtherKeys（th_2BZG63：
  // kitty 协商失败时 pi-tui 主动开 \x1b[>4;2m，xterm 类终端的无修饰文本键
  // 也被编码，只认前两种会让「输入即滤」在 xterm 上静默失效）。
  const printable =
    decodeKittyPrintable(data) ??
    decodeModifyOtherKeysPrintable(data) ??
    (data.length === 1 && data.charCodeAt(0) >= 32 ? data : undefined);
  if (printable !== undefined) return { query: query + printable, handled: true };
  return { query, handled: false };
}

// ── 纯层：条目构建 / 过滤 / 排序 / 默认 ──────────────────────────────

export interface PickerItem extends SelectItem {
  /** 置灰不可选（not-logged-in 的 provider）。 */
  disabled?: boolean;
}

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

/**
 * agent 视角的 model 条目：provider **全部**模型都展示（与 pi /model 的
 * 完整清单对齐），协议不匹配的置灰禁用——描述列实际 api 与不可注入说明，
 * 且置灰垫底（与 provider 步同款排序，th_VAGJQB：可注入/不可注入交错排列
 * 时 ↑/↓ 一键就落进置灰行）。可注入 = effectiveApi ∈ AGENT_PROTOCOLS[agent]。
 * 纯函数。
 */
export function buildModelItemsForAgent(provider: LauncherProvider, agent: LauncherAgent): PickerItem[] {
  const allowed = AGENT_PROTOCOLS[agent];
  const items = provider.models.map((model) => {
    const api = effectiveApi(provider, model);
    if (api !== undefined && allowed.includes(api)) {
      return {
        value: model.id,
        label: model.name !== undefined ? `${model.id}  ${DIM}${model.name}${DIM_RESET}` : model.id,
        description: model.reasoning === true ? "reasoning" : undefined,
      };
    }
    const note = api === undefined ? "协议未声明" : api;
    return {
      value: model.id,
      label: `${DIM}${model.id}${DIM_RESET}`,
      description: `${note} · 不可注入 ${agent}`,
      disabled: true,
    };
  });
  return sortProvidersForPicker(items);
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

/** 列表里第一个可选中项的下标；全禁用才退 0（此时确认键静默无效是诚实的）。 */
function firstEnabledIndex(items: PickerItem[]): number {
  const index = items.findIndex((item) => item.disabled !== true);
  return index >= 0 ? index : 0;
}

/**
 * 默认选中：preferred 命中且可选中取之；否则第一个可选中项。
 * 不变量（th_BGVGHH）：高亮永远落在可选项上——禁用项上 Enter/→ 是静默
 * 死键，首屏高亮落在置灰行等于看起来卡死。
 */
export function defaultPickerIndex(items: PickerItem[], preferred?: string): number {
  if (preferred === undefined) return firstEnabledIndex(items);
  const index = items.findIndex((item) => item.value === preferred);
  if (index < 0 || items[index]!.disabled === true) return firstEnabledIndex(items);
  return index;
}

// ── TUI 壳 ──────────────────────────────────────────────────────────

const selectTheme: SelectListTheme = {
  // 前缀由 SelectList 自绘（"→ "/"  "），theme.selectedPrefix 在 1.10.0 仍未接线。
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
  /**
   * 已定步骤的值（面包屑已完成段，按步序）。跳步场景（显式旗标）由调用方
   * 补齐；未传 = 已完成段显示步名。
   */
  trail?: readonly string[];
}

/**
 * 一步的结果：picked（选中项）/ back（← 回退）/ quit（Esc/Ctrl+C 整体取消）。
 */
export type PickerStepResult =
  | { kind: "picked"; item: PickerItem }
  | { kind: "back" }
  | { kind: "quit" };

/**
 * 一次 picker 会话：**一个** TuiMainScreen 贯穿全部步骤（th_2723RS——每步各
 * 装一套 TUI 会在步骤之间闪屏），换步只换 shell 委托的 SelectList。会话结束
 * 必须 close()（幂等）；任何一步抛错都走 finally 兜底停 TUI，终端不停在
 * raw/备用屏态。
 * 壳内再断言一次真 TTY（launch 分支已挡过一次；测试以注入环境跑不到这里）。
 */
export interface PickerSession {
  step(title: string, items: PickerItem[], options?: PickerStepOptions): Promise<PickerStepResult>;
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
  let breadcrumbLine: string | null = null;
  let closed = false;
  // 活动步的解析器与条目（←/→/filter 都在 shell 层拦截，需要触达当步的
  // resolve 与条目）。stepItems = 当步全量；mountedItems = 当前挂载（可能
  // 已过滤）。
  let activeResolve: ((result: PickerStepResult) => void) | null = null;
  let stepItems: PickerItem[] = [];
  let mountedItems: PickerItem[] = [];
  let stepPreferred: string | undefined;
  let stepMaxVisible: number;
  // 输入过滤（与 pi /model 一致）：每步重置；换步/回退即丢弃。
  let filterQuery = "";

  // 挂一张列表：接线 onSelect/onCancel（三出口统一在 resolve 前置空
  // activeResolve——th_VBKW9A，「谁持有活动 resolve」只有一个写法）、按
  // 高亮不变量落选中（defaultPickerIndex 跳过禁用项）、请求渲染。
  // 过滤不走 SelectList.setFilter（其内部无条件 selectedIndex = 0，过滤后
  // 首行可能是禁用项，会复活死键）——而是按过滤结果重建列表，选中由
  // defaultPickerIndex(mountedItems, stepPreferred) 重新落位。
  const mountList = (items: PickerItem[]): void => {
    const list = new SelectList(
      items as SelectItem[],
      stepMaxVisible,
      selectTheme,
      { minPrimaryColumnWidth: 20, maxPrimaryColumnWidth: 28 },
    );
    list.setSelectedIndex(defaultPickerIndex(items, stepPreferred));
    list.onSelect = (selected) => {
      const item = items.find((entry) => entry.value === selected.value);
      if (item === undefined || item.disabled === true || activeResolve === null) return;
      const resolve = activeResolve;
      activeResolve = null;
      resolve({ kind: "picked", item });
    };
    list.onCancel = () => {
      if (activeResolve === null) return;
      const resolve = activeResolve;
      activeResolve = null;
      resolve({ kind: "quit" });
    };
    mountedItems = items;
    current = list;
    ui.requestRender();
  };

  const shell: Component = {
    render(width: number): string[] {
      if (current === null) return [];
      const head =
        breadcrumbLine !== null
          ? [breadcrumbLine, ""]
          : shellTitle !== null
            ? [GREEN + shellTitle + COLOR_RESET, ""]
            : [];
      // 过滤行：活动时替换面包屑下的空行（▏ 作假光标）。
      if (filterQuery !== "") head.push(renderFilterLine(filterQuery));
      // 尾部按键提示行：三级菜单的固定页脚。
      return [...head, ...current.render(width), "", PICKER_HINT].map((line) =>
        truncateToWidth(line, width),
      );
    },
    handleInput(data: string): void {
      if (current === null) return;
      // → 确认当前项（等同 Enter，禁用项无效）；← 回退上一步。两键未被
      // SelectList 占用（tui.select.* 默认键位不含 left/right），在 shell 层
      // 拦截不遮蔽任何既有行为。
      if (activeResolve !== null && matchesKey(data, "right")) {
        const selected = current.getSelectedItem();
        const item = selected !== null ? mountedItems.find((entry) => entry.value === selected.value) : undefined;
        if (item !== undefined && item.disabled !== true) {
          const resolve = activeResolve;
          activeResolve = null;
          resolve({ kind: "picked", item });
        }
        return;
      }
      if (activeResolve !== null && matchesKey(data, "left")) {
        const resolve = activeResolve;
        activeResolve = null;
        resolve({ kind: "back" });
        return;
      }
      // 导航键（↑/↓/翻页）先转发给列表，再吸附：落在置灰行时沿行进方向
      // 找最近可选中项——确认死键从首屏挪到一键之外也算死键（th_VAGJQB）。
      if (
        activeResolve !== null &&
        (matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "pageUp") || matchesKey(data, "pageDown"))
      ) {
        current.handleInput(data);
        const selected = current.getSelectedItem();
        const item = selected !== null ? mountedItems.find((entry) => entry.value === selected.value) : undefined;
        if (item !== undefined && item.disabled === true) {
          const dir = matchesKey(data, "up") || matchesKey(data, "pageUp") ? -1 : 1;
          current.setSelectedIndex(snapToEnabled(mountedItems, item.value, dir));
        }
        ui.requestRender();
        return;
      }
      // 输入过滤：可打印字符追加、Backspace 回删；其余键交给列表键位。
      // 按 value 前缀过滤（filterPickerItems，不区分大小写）后重建列表，
      // 高亮由 defaultPickerIndex 重新落位。
      const filter = filterKeyInput(filterQuery, data);
      if (filter.handled) {
        filterQuery = filter.query;
        mountList(filterPickerItems(stepItems, filterQuery));
        return;
      }
      current.handleInput(data);
    },
    invalidate(): void {},
  };

  // pi-tui 接线三件套，缺一即坏（th_20251209：此前一件都没接——shell 不在渲染
  // 树上画的是空帧、无焦点收不到键盘、未 start 则 stdin 不进 raw 且从不读取，
  // 表现为 picker 永久卡死）：
  // - addChild：shell 进渲染树，requestRender 才有内容可画；
  // - setFocus：键盘只分发给 focusedComponent（TuiBase.handleTerminalInput）；
  // - start：raw 态 + stdin 接管 + 渲染循环（README 契约，start 前请求的帧
  //   也只有 start 后的 requestRender 才接得上输入）。
  // 键盘 only：TuiMainScreen 不发 ?1000h/?1002h/?1006h（鼠标上报是
  // TuiAltScreen 的能力），滚轮/点击无效果不是 bug——目视验收别拿触摸板
  // 试。要鼠标就得换 TuiAltScreen（SelectList.handleMouse 已实现 wheel +
  // click）并重估「主屏保 scrollback」的取舍。
  ui.addChild(shell);
  ui.setFocus(shell);
  ui.start();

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
    step(title: string, items: PickerItem[], options: PickerStepOptions = {}): Promise<PickerStepResult> {
      if (closed) return Promise.resolve({ kind: "quit" });
      shellTitle = title;
      breadcrumbLine = breadcrumbFor(title, options.trail) ?? null;
      stepItems = items;
      stepPreferred = options.preferred;
      stepMaxVisible = options.maxVisible ?? maxVisible;
      filterQuery = ""; // 换步即重置过滤

      return new Promise((resolve) => {
        activeResolve = resolve;
        mountList(items);
      });
    },
    close(): void {
      stopUi();
    },
  };
}

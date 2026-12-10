/**
 * 上下文组成分解面板（A 面板 + B 下钻的单面板落地）：
 *
 * - 头条：「上下文容量」+ 等宽 `used/size (xx.x%)`。唯一测量源是 harness 的
 *   contextUsage（Pi 原生 getContextUsage 语义 + 前缀守卫）：优先 usage 专线
 *   （message_update 附的同口径字段，会话当前态），未到达时用组成应答里的
 *   同源快照。tokens:null → 诚实未知态（「—／待下一次响应」），不回落误导性
 *   估算头条。旁标只在 usageTokens=0（纯估算）时画「估算」；混合式与 Pi TUI
 *   同口径不加旁标。phase 小标只描述**分解快照**来源（预演/最近请求），
 *   与头条测量解耦。
 * - 分段进度条：总宽 = used/size（组成快照的测量）；已用部分按粗类别
 *   **chars 占比** 切段，单蓝色阶按占比降序（最大最深，info 混 popover
 *   多档）；无 coarse/Σchars≤0 退化单色。
 * - 分类行：色点（2×2 圆角方块带边框）+ 名 + 右对齐等宽 **占已用百分比**
 *   （chars/Σchars，不是占窗口），按 chars 降序、同值按固定序。默认不显示
 *   分项 token（对齐截图）。
 * - 下钻（B 能力）：分类行可展开该粗类别对应细类别的 items（name+tokens，
 *   默认 8 条 + 「再显示 N 项」），标「估算」。默认收起。
 * - 页脚：「平均缓存命中率」，hitRate null 或 <0.78 整行隐藏（DEV 绕过阈值
 *   显示真实低值）；有分类行时带分隔线。
 * - 空/不支持：enabled:false、size≤0 或既无测量也无分解 → 「当前版本不支持
 *   上下文组成」。测量未知但有分解时仍画分解（头条未知态，分段条不画）。
 *
 * 分解数据走 store 的 sessionContextComposition 专线（低频，刷新事件集不变）；
 * 头条行是 sessionUsage 专线的订阅面（高频重渲染限制在头条行，不波及面板
 * 主体与 composer）。
 */
import { useSignal } from "@preact/signals-react";
import type { CSSProperties } from "react";
import type { ContextCoarseCategoryId, ContextCompositionData, ContextFineCategoryId, ContextUsageSnapshot } from "@steer/pi-contracts";
import { contextCompositionFor, usageFor } from "../store/sessions";
import { Glyph } from "../ui/glyphs";
import { K, t } from "../ui/i18n";
import { If, Text, View } from "../ui/nsh";
import { useReactive } from "../ui/reactive";
import { token } from "../ui/tokens";
import { formatTokens } from "./token-format";

/** 粗类别固定序（chars 同值时的分类行/分段次序） */
const COARSE_ORDER: readonly ContextCoarseCategoryId[] = [
  "messages",
  "system_tools",
  "mcp_tools",
  "other",
  "skills",
  "system_prompt",
];

const COARSE_LABEL_KEYS: Record<ContextCoarseCategoryId, string> = {
  messages: K.session.context.messages,
  system_tools: K.session.context.systemTools,
  mcp_tools: K.session.context.mcpTools,
  other: K.session.context.other,
  skills: K.session.context.skills,
  system_prompt: K.session.context.systemPrompt,
};

/**
 * 细类别 → 粗类别（下钻投影，镜像设计文档 §2.1 的表）。deferred 工具按来源
 * 归 system/mcp：条目名带 `mcp__` 前缀的归 MCP工具，其余归系统工具。
 */
const FINE_TO_COARSE: Record<ContextFineCategoryId, ContextCoarseCategoryId> = {
  system_prompt: "system_prompt",
  tool_prompt: "system_tools",
  skills: "skills",
  instructions: "other",
  reminders: "other",
  system_tool_schemas: "system_tools",
  extension_tool_schemas: "system_tools",
  mcp_tool_schemas: "mcp_tools",
  deferred_tool_schemas: "system_tools",
  compact_summary: "messages",
  messages: "messages",
};

/** 一个粗类别的下钻条目：对应细类别 items 合并后按 token 降序 */
function itemsForCoarse(data: ContextCompositionData, coarse: ContextCoarseCategoryId): Array<{ name: string; tokens: number }> {
  const items: Array<{ name: string; tokens: number }> = [];
  for (const category of data.categories ?? []) {
    const mapped = FINE_TO_COARSE[category.id];
    for (const item of category.items ?? []) {
      const target =
        category.id === "deferred_tool_schemas" && item.name.startsWith("mcp__") ? "mcp_tools" : mapped;
      if (target === coarse) items.push(item);
    }
  }
  return items.sort((a, b) => b.tokens - a.tokens);
}

/** 命中率显示阈值：低于此值整行隐藏，DEV 绕过看真实低值 */
const CACHE_HIT_RATE_DISPLAY_THRESHOLD = 0.78;

/** 下钻默认条数与每次「再显示」的步长 */
const ITEMS_PAGE = 8;

/** 比率 → 百分比文案：钳 [0,1]，≤1 位小数（10% / 10.5%） */
function formatPercent(ratio: number): string {
  const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  return `${Math.round(clamped * 1000) / 10}%`;
}

/** 单蓝色阶：占比降序的名次越靠前越深（info 混 popover，100% → 40%）。
 * 色值经自定义属性下发（background 引用 var）：happy-dom 的 CSSOM 不收
 * color-mix 裸值，自定义属性原样保留——生产与单测同一条路。 */
function shadeStyle(rank: number, count: number): CSSProperties {
  const depth = count <= 1 ? 100 : 100 - (rank * 60) / (count - 1);
  return {
    "--segment-color": `color-mix(in srgb, ${token("info")} ${Math.round(depth)}%, ${token("popover")})`,
    background: "var(--segment-color)",
  } as CSSProperties;
}

/** 面板里的一行等宽读数 */
function MonoText(props: { children: string; class?: string; testID?: string }) {
  return (
    <Text testID={props.testID} class={props.class} style={{ fontFamily: "var(--sheet-font-mono)" }}>
      {props.children}
    </Text>
  );
}

/**
 * 头条行：sessionUsage 专线的唯一订阅面（高频 usage patch 只重渲染这里）。
 * 优先 usage 专线的同口径测量（会话当前态）；还没收到过 message_update 时
 * 用组成应答里的同源快照（同一测量源，只是送达渠道不同）。tokens:null →
 * 诚实未知态；旁标只在 usageTokens=0（纯估算）时画。
 */
function ContextHeadline(props: { sessionId: string; fallback: ContextUsageSnapshot }) {
  useReactive();
  const measurement = usageFor(props.sessionId).contextUsage ?? props.fallback;
  const size = measurement.contextWindow;
  const used = measurement.tokens;
  if (used === null) {
    return (
      <View class="flex-row items-baseline gap-1">
        <MonoText testID="context-headline" class="text-ui-xs text-muted-foreground">
          {`— / ${formatTokens(size)}`}
        </MonoText>
        <Text testID="context-unknown" class="text-ui-2xs text-faint">
          {t(K.session.context.unknown)}
        </Text>
      </View>
    );
  }
  const ratio = measurement.percent !== null ? measurement.percent / 100 : size > 0 ? used / size : 0;
  return (
    <View class="flex-row items-baseline gap-1">
      <MonoText testID="context-headline" class="text-ui-xs text-muted-foreground">
        {`${formatTokens(used)} / ${formatTokens(size)} (${formatPercent(ratio)})`}
      </MonoText>
      <If when={measurement.usageTokens === 0}>
        <Text testID="context-estimated" class="text-ui-2xs text-faint">
          {t(K.session.context.estimated)}
        </Text>
      </If>
    </View>
  );
}

export function ContextCompositionPanel(props: { sessionId: string }) {
  useReactive();
  // 下钻开合与「再显示」计数：面板实例自己的 UI 态（关闭即卸，天然复位）
  const expanded = useSignal<Record<string, boolean>>({});
  const shown = useSignal<Record<string, number>>({});
  const state = contextCompositionFor(props.sessionId);
  const data = state?.enabled === true ? state.data : undefined;
  // 分段条/空态判据用组成快照里的测量（低频专线）；头条行自己订阅 usage
  // 专线拿会话当前态（ContextHeadline），高频 patch 不重渲染面板主体
  const measurement = data?.contextUsage;
  const size = measurement?.contextWindow ?? 0;
  const used = measurement?.tokens ?? null;
  const rows = [...(data?.coarse ?? [])].sort(
    (a, b) => b.chars - a.chars || COARSE_ORDER.indexOf(a.id) - COARSE_ORDER.indexOf(b.id),
  );
  const totalChars = rows.reduce((sum, row) => sum + row.chars, 0);
  const hasBreakdown = rows.length > 0 && totalChars > 0;
  // 测量未知（tokens:null）但有分解 → 仍画分解（头条未知态）；两者都没有
  // 才是空态。分解估算不再冒充头条测量。
  const supported =
    !!data && Number.isFinite(size) && size > 0 && ((used !== null && Number.isFinite(used) && used > 0) || hasBreakdown);
  if (!data || !supported) {
    return (
      <View testID="context-composition" class="gap-2 p-3">
        <Text testID="context-composition-empty" class="text-ui-xs-half leading-[16px] text-faint">
          {t(K.session.context.unsupported)}
        </Text>
      </View>
    );
  }
  const usedRatio = used !== null && size > 0 ? used / size : 0;
  const hitRate = data.cache?.hitRate;
  const showCache =
    typeof hitRate === "number" && Number.isFinite(hitRate) && (hitRate >= CACHE_HIT_RATE_DISPLAY_THRESHOLD || import.meta.env.DEV);
  const toggle = (id: string) => {
    expanded.value = { ...expanded.value, [id]: !expanded.value[id] };
  };
  const showMore = (id: string) => {
    shown.value = { ...shown.value, [id]: (shown.value[id] ?? ITEMS_PAGE) + ITEMS_PAGE };
  };
  return (
    <View testID="context-composition" class="gap-2 p-3">
      {/* 头条：标题 + phase 小标（只描述分解快照来源） | 单一测量源的读数 */}
      <View class="flex-row items-baseline justify-between gap-2">
        <View class="flex-row items-baseline gap-1.5">
          <Text class="text-ui-sm font-medium text-foreground">{t(K.session.context.title)}</Text>
          <Text testID="context-phase" class="text-ui-2xs text-faint">
            {data.phase === "request" ? t(K.session.context.lastRequest) : t(K.session.context.preview)}
          </Text>
        </View>
        <ContextHeadline sessionId={props.sessionId} fallback={data.contextUsage} />
      </View>
      {/* 分段进度条：总宽 = used/size（组成快照测量）；测量未知时不画——
          不拿估算冑充总宽；已用部分按 chars 占比切段（单蓝色阶） */}
      <If when={used !== null && used > 0}>
        <View class="h-1.5 w-full overflow-hidden rounded-(--radius-full)" style={{ background: token("track") }}>
          <View testID="context-bar" class="h-full flex-row overflow-hidden" style={{ width: `${Math.min(1, Math.max(0, usedRatio)) * 100}%` }}>
            <If
              when={hasBreakdown}
              else={
                <div data-testid="context-segment" style={{ width: "100%", height: "100%", ...shadeStyle(0, 1) }} />
              }
            >
              {rows.map((row, rank) => (
                <div
                  key={row.id}
                  data-testid="context-segment"
                  style={{ width: `${(row.chars / totalChars) * 100}%`, height: "100%", ...shadeStyle(rank, rows.length) }}
                />
              ))}
            </If>
          </View>
        </View>
      </If>
      {/* 分类行：色点 + 名 + 占已用百分比；有下钻的行可展开 */}
      <If when={hasBreakdown}>
        <View class="gap-0.5">
          {rows.map((row, rank) => {
            const items = itemsForCoarse(data, row.id);
            const open = expanded.value[row.id] === true;
            const visible = shown.value[row.id] ?? ITEMS_PAGE;
            const remaining = Math.max(0, items.length - visible);
            return (
              <View key={row.id} class="gap-0.5">
                <View
                  role={items.length > 0 ? "button" : undefined}
                  testID={`context-category-${row.id}`}
                  accessibilityState={items.length > 0 ? { expanded: open } : undefined}
                  class="flex-row items-center gap-2 rounded-(--radius-small) px-1 py-1 hover:bg-hover active:opacity-70"
                  onPress={items.length > 0 ? () => toggle(row.id) : undefined}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: "var(--radius-small)",
                      flexShrink: 0,
                      ...shadeStyle(rank, rows.length),
                      border: `1px solid ${token("line")}`,
                    }}
                  />
                  <Text class="flex-1 text-ui-sm text-foreground" style={{ numberOfLines: 1 }}>
                    {t(COARSE_LABEL_KEYS[row.id])}
                  </Text>
                  <MonoText class="text-ui-xs text-muted-foreground">{formatPercent(row.chars / totalChars)}</MonoText>
                  <If when={items.length > 0}>
                    <span aria-hidden="true" style={{ transform: open ? "rotate(180deg)" : undefined, display: "inline-flex" }}>
                      <Glyph name="caret-down" size={8} tint={token("faint")} />
                    </span>
                  </If>
                </View>
                {/* 下钻：细类别 items（name + 估算 token），默认 8 条 + 再显示 N 项 */}
                <If when={open && items.length > 0}>
                  <View testID={`context-items-${row.id}`} class="gap-0.5 py-0.5 pl-5">
                    <Text class="text-ui-2xs text-faint">{t(K.session.context.estimated)}</Text>
                    {items.slice(0, visible).map((item, index) => (
                      <View key={`${item.name}:${index}`} class="flex-row items-baseline gap-2 px-1">
                        <Text class="flex-1 text-ui-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
                          {item.name}
                        </Text>
                        <MonoText class="text-ui-2xs text-faint">{formatTokens(item.tokens)}</MonoText>
                      </View>
                    ))}
                    <If when={remaining > 0}>
                      <View
                        role="button"
                        testID={`context-more-${row.id}`}
                        class="items-start rounded-(--radius-small) px-1 py-0.5 hover:bg-hover active:opacity-70"
                        onPress={() => showMore(row.id)}
                      >
                        <Text class="text-ui-xs text-muted-foreground">{t(K.session.context.showMore, { count: remaining })}</Text>
                      </View>
                    </If>
                  </View>
                </If>
              </View>
            );
          })}
        </View>
      </If>
      {/* 页脚：平均缓存命中率（null/低值整行隐藏，DEV 绕过）；有分类行带分隔线 */}
      <If when={showCache}>
        <>
          <If when={hasBreakdown}>
            <div className="h-px bg-line" />
          </If>
          <View testID="context-cache-hit" class="flex-row items-baseline justify-between gap-2 px-1">
            <Text class="text-ui-xs text-muted-foreground">{t(K.session.context.cacheHitRate)}</Text>
            <MonoText class="text-ui-xs text-muted-foreground">{formatPercent(hitRate ?? 0)}</MonoText>
          </View>
        </>
      </If>
    </View>
  );
}
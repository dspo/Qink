/**
 * 上下文组成分解面板（ A 面板 + B 下钻的单面板落地，行为规格见
 * .zu/artifacts/-context-ui-spec.md 的「Steer 落地决策」）：
 *
 * - 头条：「上下文容量」+ 等宽 `used/size (xx.x%)`。used 优先服务商口径
 *   providerContextTokens（phase=request，与读数行恒等）；否则 estimatedTokens
 *   旁标「估算」。phase 以小标呈现（预演/最近请求），不喧宾夺主。
 * - 分段进度条：总宽 = used/size；已用部分按粗类别 **chars 占比** 切段，
 *   单蓝色阶按占比降序（最大最深，info 混 popover 多档）；无 coarse/Σchars≤0
 *   退化单色。
 * - 分类行：色点（2×2 圆角方块带边框）+ 名 + 右对齐等宽 **占已用百分比**
 *   （chars/Σchars，不是占窗口），按 chars 降序、同值按固定序。默认不显示
 *   分项 token（对齐截图）。
 * - 下钻（B 能力）：分类行可展开该粗类别对应细类别的 items（name+tokens，
 *   默认 8 条 + 「再显示 N 项」），标「估算」。默认收起。
 * - 页脚：「平均缓存命中率」，hitRate null 或 <0.78 整行隐藏（DEV 绕过阈值
 *   显示真实低值）；有分类行时带分隔线。
 * - 空/不支持：enabled:false 或 used≤0/size≤0 → 「当前版本不支持上下文组成」。
 *
 * 数据走 store 的 sessionContextComposition 专线（与高频 sessionUsage 分离）：
 * 本组件是它的唯一订阅面，刷新只重渲染面板，不波及 composer 主体。
 */
import { useSignal } from "@preact/signals-react";
import type { CSSProperties } from "react";
import type { ContextCoarseCategoryId, ContextCompositionData, ContextFineCategoryId } from "@steer/pi-contracts";
import { contextCompositionFor } from "../store/sessions";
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

/** 命中率显示阈值（ 同款）：低于此值整行隐藏，DEV 绕过看真实低值 */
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

export function ContextCompositionPanel(props: { sessionId: string }) {
  useReactive();
  // 下钻开合与「再显示」计数：面板实例自己的 UI 态（关闭即卸，天然复位）
  const expanded = useSignal<Record<string, boolean>>({});
  const shown = useSignal<Record<string, number>>({});
  const state = contextCompositionFor(props.sessionId);
  const data = state?.enabled === true ? state.data : undefined;
  const size = data?.model.contextWindow ?? 0;
  // used 优先服务商口径（phase=request 才有）；否则回落估算并旁标「估算」
  const providerUsed =
    data && data.phase === "request" && typeof data.providerContextTokens === "number" ? data.providerContextTokens : null;
  const used = providerUsed ?? data?.estimatedTokens ?? 0;
  const estimated = providerUsed === null;
  const supported = !!data && Number.isFinite(used) && used > 0 && Number.isFinite(size) && size > 0;
  if (!data || !supported) {
    return (
      <View testID="context-composition" class="gap-2 p-3">
        <Text testID="context-composition-empty" class="text-[11.5px] leading-[16px] text-faint">
          {t(K.session.context.unsupported)}
        </Text>
      </View>
    );
  }
  const usedRatio = used / size;
  const rows = [...(data.coarse ?? [])].sort(
    (a, b) => b.chars - a.chars || COARSE_ORDER.indexOf(a.id) - COARSE_ORDER.indexOf(b.id),
  );
  const totalChars = rows.reduce((sum, row) => sum + row.chars, 0);
  const hasBreakdown = rows.length > 0 && totalChars > 0;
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
      {/* 头条：标题 + phase 小标 | 等宽 used/size (xx.x%) + 估算旁标 */}
      <View class="flex-row items-baseline justify-between gap-2">
        <View class="flex-row items-baseline gap-1.5">
          <Text class="text-[12px] font-medium text-foreground">{t(K.session.context.title)}</Text>
          <Text testID="context-phase" class="text-[10px] text-faint">
            {data.phase === "request" ? t(K.session.context.lastRequest) : t(K.session.context.preview)}
          </Text>
        </View>
        <View class="flex-row items-baseline gap-1">
          <MonoText testID="context-headline" class="text-[11px] text-muted-foreground">
            {`${formatTokens(used)} / ${formatTokens(size)} (${formatPercent(usedRatio)})`}
          </MonoText>
          <If when={estimated}>
            <Text testID="context-estimated" class="text-[10px] text-faint">
              {t(K.session.context.estimated)}
            </Text>
          </If>
        </View>
      </View>
      {/* 分段进度条：总宽 = used/size；已用部分按 chars 占比切段（单蓝色阶） */}
      <View class="h-1.5 w-full overflow-hidden rounded-full" style={{ background: token("track") }}>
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
                  class="flex-row items-center gap-2 rounded px-1 py-1 hover:bg-hover"
                  onPress={items.length > 0 ? () => toggle(row.id) : undefined}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 2,
                      flexShrink: 0,
                      ...shadeStyle(rank, rows.length),
                      border: `1px solid ${token("line")}`,
                    }}
                  />
                  <Text class="flex-1 text-[12px] text-foreground" style={{ numberOfLines: 1 }}>
                    {t(COARSE_LABEL_KEYS[row.id])}
                  </Text>
                  <MonoText class="text-[11px] text-muted-foreground">{formatPercent(row.chars / totalChars)}</MonoText>
                  <If when={items.length > 0}>
                    <span aria-hidden="true" style={{ transform: open ? "rotate(180deg)" : undefined, display: "inline-flex" }}>
                      <Glyph name="caret-down" size={8} tint={token("faint")} />
                    </span>
                  </If>
                </View>
                {/* 下钻：细类别 items（name + 估算 token），默认 8 条 + 再显示 N 项 */}
                <If when={open && items.length > 0}>
                  <View testID={`context-items-${row.id}`} class="gap-0.5 py-0.5 pl-5">
                    <Text class="text-[10px] text-faint">{t(K.session.context.estimated)}</Text>
                    {items.slice(0, visible).map((item, index) => (
                      <View key={`${item.name}:${index}`} class="flex-row items-baseline gap-2 px-1">
                        <Text class="flex-1 text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                          {item.name}
                        </Text>
                        <MonoText class="text-[10px] text-faint">{formatTokens(item.tokens)}</MonoText>
                      </View>
                    ))}
                    <If when={remaining > 0}>
                      <View
                        role="button"
                        testID={`context-more-${row.id}`}
                        class="items-start rounded px-1 py-0.5 hover:bg-hover"
                        onPress={() => showMore(row.id)}
                      >
                        <Text class="text-[11px] text-muted-foreground">{t(K.session.context.showMore, { count: remaining })}</Text>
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
            <Text class="text-[11px] text-muted-foreground">{t(K.session.context.cacheHitRate)}</Text>
            <MonoText class="text-[11px] text-muted-foreground">{formatPercent(hitRate ?? 0)}</MonoText>
          </View>
        </>
      </If>
    </View>
  );
}
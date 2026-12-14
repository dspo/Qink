/**
 * 上下文占用环与组成面板（设计规格 §9.7）：页脚的 12px 小环开一个 320px 的
 * 组成气泡。v1 的 ContextUsageTrigger（composer/input.tsx）与
 * context-composition-panel.tsx 是行为规格，信息结构逐项照搬：
 *
 * 触发器（纯图标 + 前导分隔点）：
 * - store 用量专线（sessions.sessionUsage）的唯一订阅面。流式期间
 *   message_update 的高频 usage patch 只重渲染这一枚图标，composer 主体不随
 *   token 读数抖动（renderProbe 渲染计数回归守住这条线）。
 * - 弧长 = tokens / contextWindow；测量未知（tokens:null）时弧长 0——不拿
 *   估算冒充。
 * - 桌面 hover/focus 即开、指针离开 120ms 缓关（跨越缝隙的宽限）；触屏 click
 *   切换。开合不惊动焦点：开不抢输入框焦点、关不把焦点拉回触发器——
 *   Base UI 侧是 Popup 的 initialFocus={false} + finalFocus={false}
 *   （v1 的 onOpenAutoFocus / onCloseAutoFocus preventDefault 的等价物）。
 * - 开即 setContextCompositionOpen(true) 拉数据，关即停拉。
 *
 * 面板（ContextCompositionPanel）：
 * - 头条：标题 + phase 小标 + 等宽 `used / size (xx.x%)`。唯一测量源是
 *   harness 的 contextUsage：优先 usage 专线（会话当前态），未到达时用组成
 *   应答里的同源快照。tokens:null → 诚实未知态（「待下一次响应」），不回落
 *   误导性估算头条。旁标「估算」只在 usageTokens=0（纯估算）时画。
 * - 分段进度条：总宽 = used/size（组成快照的测量）；已用部分按粗类别 chars
 *   占比切段，单蓝色阶按占比降序；无 coarse/Σchars≤0 退化单色；测量未知不画。
 * - 分类行：色点 + 名 + 右对齐等宽占已用百分比（不是占窗口），按 chars 降序。
 * - 下钻：分类行可展开细类别 items（name + 估算 token，默认 8 条 + 「再显示
 *   N 项」），标「估算」。默认收起。
 * - 页脚：「平均缓存命中率」，hitRate null 或 <0.78 整行隐藏（DEV 绕过阈值）。
 * - 空/不支持：enabled:false、size≤0 或既无测量也无分解 → 空态文案。测量未知
 *   但有分解时仍画分解（头条未知态，分段条不画）。
 *
 * 分解数据走 store 的 sessionContextComposition 专线（低频）；头条行自成一个
 * 订阅组件（ContextHeadline），高频 usage patch 只重渲染头条，不波及面板主体。
 */
import { useSignal } from "@preact/signals-react";
import { useEffect, useRef, type CSSProperties } from "react";
import type { ContextCoarseCategoryId, ContextCompositionData, ContextFineCategoryId, ContextUsageSnapshot } from "@steer/pi-contracts";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useReactive } from "@/ui/reactive";
import { K, t } from "@/ui/i18n";
import { cn } from "cn";
import { contextCompositionFor, setContextCompositionOpen, usageFor, viewFor } from "@/store/sessions";
import { formatTokens } from "@/session/token-format";

/** 触发器的小圆环：弧长 = used/size（单色弧，不分段——分段只在面板里）。
 * 测量未知（tokens:null）时弧长 0，不拿估算冒充。 */
function ContextRing(props: { fraction: number }) {
  const radius = 4.5;
  const circumference = 2 * Math.PI * radius;
  const arc = Math.min(1, Math.max(0, props.fraction)) * circumference;
  return (
    <svg width={12} height={12} viewBox="0 0 12 12" aria-hidden="true" className="block shrink-0">
      <circle cx={6} cy={6} r={radius} fill="none" strokeWidth={2} className="stroke-line" />
      <circle
        data-testid="session-context-ring-arc"
        cx={6}
        cy={6}
        r={radius}
        fill="none"
        strokeWidth={2}
        strokeDasharray={`${arc} ${circumference}`}
        strokeLinecap="round"
        transform="rotate(-90 6 6)"
        className="stroke-info"
      />
    </svg>
  );
}

export function ContextUsageTrigger(props: { sessionId: string; renderProbe?: () => void }) {
  useReactive();
  props.renderProbe?.();
  const open = useSignal(false);
  /** 关合的宽限计时：指针从触发器跨到弹层（sideOffset 缝隙）不误关 */
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 最近一次指针是否触屏：触屏走 click 切换，hover/focus 道让位 */
  const touchPointer = useRef(false);
  const usage = () => usageFor(props.sessionId)?.contextUsage;
  const fraction = () => {
    const current = usage();
    if (!current || current.tokens === null || current.contextWindow <= 0) return 0;
    return current.tokens / current.contextWindow;
  };
  const setOpen = (next: boolean) => {
    if (open.value === next) return;
    open.value = next;
    // 开即拉一次；关即停拉（store 侧的事件驱动刷新只在打开期间生效）
    setContextCompositionOpen(props.sessionId, next);
  };
  const cancelClose = () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = setTimeout(() => setOpen(false), 120);
  };
  // 卸载/换会话：计时器清掉，打开位随旧会话放下（停拉）
  useEffect(() => {
    const id = props.sessionId;
    return () => {
      cancelClose();
      setContextCompositionOpen(id, false);
    };
  }, [props.sessionId]);
  return (
    <>
      <Popover
        open={open.value}
        onOpenChange={(next, details) => {
          // 桌面 hover 已开：触发器点击不切换（v1 的 click preventDefault 语义）；
          // 触屏放行给 click 切换。其余来路（Esc、外点）照常关。
          if (!next && details.reason === "trigger-press" && !touchPointer.current) return;
          cancelClose();
          setOpen(next);
        }}
      >
        <PopoverTrigger
          data-testid="session-context-trigger"
          aria-label={t(K.session.contextUsage)}
          title={t(K.session.contextUsage)}
          className="flex h-6 items-center rounded-sm px-1 outline-none transition-colors hover:bg-hover focus-visible:bg-accent data-popup-open:bg-accent motion-reduce:transition-none"
          onPointerDown={(event) => {
            touchPointer.current = event.pointerType === "touch";
          }}
          onPointerEnter={(event) => {
            if (event.pointerType === "touch") return;
            cancelClose();
            setOpen(true);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "touch") return;
            scheduleClose();
          }}
          onFocus={() => {
            if (touchPointer.current) return;
            cancelClose();
            setOpen(true);
          }}
          onBlur={(event) => {
            // 焦点移进弹层（下钻行）不算离开
            const next = event.relatedTarget as Node | null;
            if (next && document.querySelector("[data-testid=context-composition]")?.contains(next)) return;
            scheduleClose();
          }}
        >
          <ContextRing fraction={fraction()} />
        </PopoverTrigger>
        {/* hover 开合不惊动焦点：initialFocus/finalFocus 都关——打开不抢输入框
            焦点，关闭也不把焦点拉回触发器（v1 两个 preventDefault 的等价物） */}
        <PopoverContent
          data-testid="context-composition-popover"
          side="top"
          align="end"
          className="p-0"
          initialFocus={false}
          finalFocus={false}
          onPointerEnter={(event) => {
            if (event.pointerType === "touch") return;
            cancelClose();
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "touch") return;
            scheduleClose();
          }}
        >
          <ContextCompositionPanel sessionId={props.sessionId} />
        </PopoverContent>
      </Popover>
    </>
  );
}

// --- 组成面板 ------------------------------------------------------------------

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
 * 细类别 → 粗类别（下钻投影）。deferred 工具按来源归 system/mcp：条目名带
 * `mcp__` 前缀的归 MCP工具，其余归系统工具。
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
    "--segment-color": `color-mix(in srgb, var(--info) ${Math.round(depth)}%, var(--popover))`,
    background: "var(--segment-color)",
  } as CSSProperties;
}

/** 面板里的一行等宽读数 */
function MonoText(props: { children: string; className?: string; testId?: string }) {
  return (
    <span data-testid={props.testId} className={cn("font-mono text-xs tabular-nums", props.className)}>
      {props.children}
    </span>
  );
}

/**
 * 头条行：sessionUsage 专线的订阅面（高频 usage patch 只重渲染这里）。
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
      <div className="flex items-baseline gap-1">
        <MonoText testId="context-headline" className="text-muted-foreground">
          {`— / ${formatTokens(size)}`}
        </MonoText>
        <span data-testid="context-unknown" className="text-2xs text-faint">
          {t(K.session.context.unknown)}
        </span>
      </div>
    );
  }
  const ratio = measurement.percent !== null ? measurement.percent / 100 : size > 0 ? used / size : 0;
  return (
    <div className="flex items-baseline gap-1">
      <MonoText testId="context-headline" className="text-muted-foreground">
        {`${formatTokens(used)} / ${formatTokens(size)} (${formatPercent(ratio)})`}
      </MonoText>
      {measurement.usageTokens === 0 ? (
        <span data-testid="context-estimated" className="text-2xs text-faint">
          {t(K.session.context.estimated)}
        </span>
      ) : null}
    </div>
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
      <div data-testid="context-composition" className="flex flex-col gap-2 p-3">
        <p data-testid="context-composition-empty" className="text-xs text-faint">
          {t(K.session.context.unsupported)}
        </p>
      </div>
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
    <div data-testid="context-composition" className="flex flex-col gap-2 p-3">
      {/* 头条：标题 + phase 小标（只描述分解快照来源） | 单一测量源的读数 */}
      <div className="flex items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-1.5">
          <span className="text-sm font-medium text-foreground">{t(K.session.context.title)}</span>
          <span data-testid="context-phase" className="text-2xs text-faint">
            {data.phase === "request" ? t(K.session.context.lastRequest) : t(K.session.context.preview)}
          </span>
        </div>
        <ContextHeadline sessionId={props.sessionId} fallback={data.contextUsage} />
      </div>
      {/* 分段进度条：总宽 = used/size（组成快照测量）；测量未知时不画——
          不拿估算冒充总宽；已用部分按 chars 占比切段（单蓝色阶） */}
      {used !== null && used > 0 ? (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div
            data-testid="context-bar"
            className="flex h-full overflow-hidden"
            style={{ width: `${Math.min(1, Math.max(0, usedRatio)) * 100}%` }}
          >
            {hasBreakdown ? (
              rows.map((row, rank) => (
                <div
                  key={row.id}
                  data-testid="context-segment"
                  style={{ width: `${(row.chars / totalChars) * 100}%`, height: "100%", ...shadeStyle(rank, rows.length) }}
                />
              ))
            ) : (
              <div data-testid="context-segment" style={{ width: "100%", height: "100%", ...shadeStyle(0, 1) }} />
            )}
          </div>
        </div>
      ) : null}
      {/* 分类行：色点 + 名 + 占已用百分比；有下钻的行可展开 */}
      {hasBreakdown ? (
        <div className="flex flex-col gap-0.5">
          {rows.map((row, rank) => {
            const items = itemsForCoarse(data, row.id);
            const open = expanded.value[row.id] === true;
            const visible = shown.value[row.id] ?? ITEMS_PAGE;
            const remaining = Math.max(0, items.length - visible);
            const rowBody = (
              <>
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-[2px] border border-line"
                  style={shadeStyle(rank, rows.length)}
                />
                {/* 可展开的行：折叠暗示不靠尖角（行右侧不放 chevron），行文字平时
                    次要色，hover / 键盘聚焦提亮到前景色；只读行不参与这套暗示 */}
                <span className={cn("min-w-0 flex-1 truncate text-sm", items.length === 0 && "text-foreground")}>
                  {t(COARSE_LABEL_KEYS[row.id])}
                </span>
                <MonoText className="text-muted-foreground">{formatPercent(row.chars / totalChars)}</MonoText>
              </>
            );
            return (
              <div key={row.id} className="flex flex-col gap-0.5">
                {items.length > 0 ? (
                  <button
                    type="button"
                    data-testid={`context-category-${row.id}`}
                    aria-expanded={open}
                    onClick={() => toggle(row.id)}
                    className="flex items-center gap-2 rounded-sm px-1 py-1 text-left text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground active:opacity-70 motion-reduce:transition-none"
                  >
                    {rowBody}
                  </button>
                ) : (
                  <div data-testid={`context-category-${row.id}`} className="flex items-center gap-2 rounded-sm px-1 py-1">
                    {rowBody}
                  </div>
                )}
                {/* 下钻：细类别 items（name + 估算 token），默认 8 条 + 再显示 N 项 */}
                {open && items.length > 0 ? (
                  <div data-testid={`context-items-${row.id}`} className="flex flex-col gap-0.5 py-0.5 pl-5">
                    <span className="text-2xs text-faint">{t(K.session.context.estimated)}</span>
                    {items.slice(0, visible).map((item, index) => (
                      <div key={`${item.name}:${index}`} className="flex items-baseline gap-2 px-1">
                        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{item.name}</span>
                        <MonoText className="text-2xs text-faint">{formatTokens(item.tokens)}</MonoText>
                      </div>
                    ))}
                    {remaining > 0 ? (
                      <button
                        type="button"
                        data-testid={`context-more-${row.id}`}
                        onClick={() => showMore(row.id)}
                        className="rounded-sm px-1 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:bg-hover active:opacity-70 motion-reduce:transition-none"
                      >
                        {t(K.session.context.showMore, { count: remaining })}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {/* 页脚：平均缓存命中率（null/低值整行隐藏，DEV 绕过）；有分类行带分隔线 */}
      {showCache ? (
        <>
          {hasBreakdown ? <div className="h-px bg-line" /> : null}
          <div data-testid="context-cache-hit" className="flex items-baseline justify-between gap-2 px-1">
            <span className="text-xs text-muted-foreground">{t(K.session.context.cacheHitRate)}</span>
            <MonoText className="text-muted-foreground">{formatPercent(hitRate ?? 0)}</MonoText>
          </div>
        </>
      ) : null}
    </div>
  );
}

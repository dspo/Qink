/**
 * composer（DESIGN §3.6）：裸输入加一行全右对齐的页脚。
 * 发丝线是 composer 自己的、正好它自己宽；消息区与 composer 共享页面背景——
 * 没有卡片、气泡或投影。
 *
 * 页脚点名会话的模型、思考档位与上下文，然后是动作（圆形图标按钮）：
 * 空闲是一枚品牌实心圆发送；一轮在跑＋可提交是 split 胶囊（左半箭头默认排队，
 * 右半 caret 拉出排队/引导/打断三道），不可提交时回落中性圆停止（绝对——不被
 * 草稿门控）。模型菜单只有提供方→模型两级。
 *
 * 数据层照实适配（本线是 Pi 原生 RPC，不是 ACP）：模型目录读 store 的
 * sessionModels（没有 reason 码：空目录就是「没有模型」，error 状态带原因）；
 * 思考档位读 configOptions 的 thought_level 选择器。扩展的三种旁路界面请求
 * 在停靠区落地：set_editor_text 是命令，到达即预填草稿并聚焦（预填从 store
 * 取走即清），setStatus 的状态行与 setWidget 的工作指示按「安静一行」画——
 * faint 小字、无卡片、不拦截点击。发送三态（排队/引导/打断）与 stop 作用于绑定
 * 会话（桥即地址）。nsh 的 authSource 行这条线上没有来源数据，不画。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { useEffect, useRef } from "react";
import { If, Text, View } from "../../ui/nsh";
import { isMacPlatform, type SubmitModifiers } from "../../ui/input";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent, DropdownMenuNote } from "../../ui/dropdown";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";
import { Glyph, motionStyle, reduceMotion, type GlyphName } from "../../ui/glyphs";
import { token } from "../../ui/tokens";
import { K, t } from "../../ui/i18n";
import { useReactive } from "../../ui/reactive";
import {
  chooseSessionModel,
  fastTrackFirst,
  interruptMessage,
  loadSessionModels,
  pendingAnswerCount,
  queueMessage,
  send,
  sessionModels,
  setContextCompositionOpen,
  setThinkingLevel,
  stagingFor,
  steerMessage,
  stop,
  suggestSessionFiles,
  takeEditorText,
  usageFor,
  viewFor,
  type SessionThinkingLevel,
} from "../../store/sessions";
import { ContextCompositionPanel } from "../context-composition-panel";
import { formatTokens } from "../token-format";
import {
  arbitratePaste,
  imageDataUri,
  prepareImageAttachment,
  readyAttachments,
  type AttachmentEntry,
  type PreparedResult,
} from "../attachments";
import {
  addComposerFiles,
  clearComposerPendingSubmit,
  composerFor,
  removeComposerAttachment,
  retryComposerAttachment,
  setComposerDraft,
  setComposerPendingSubmit,
  takeComposerPayload,
} from "../../store/composer";
import type { Completion } from "@steer/editor/autocomplete";
import { openModelMenuRequest, runSlash, slashCommands, thinkingLevels } from "../slash";
import { candidateInfoNode, createComposerView, type ComposerEditor } from "../composer-editor";
import { selectionCommentsFor, takeSelectionComments } from "../../store/selection-comments";
import { SelectionCommentChipRow } from "../selection-comments/chip-row";
import { AskCard } from "./ask-card";
import { requestAskJump } from "../../store/ask-drafts";

/** 触发器的小圆环：弧长 = used/size（单色弧，不分段——分段只在面板里）。
 * 测量未知（tokens:null）时弧长 0，不拿估算冒充。 */
function ContextRing(props: { fraction: number }) {
  const radius = 4.5;
  const circumference = 2 * Math.PI * radius;
  const arc = Math.min(1, Math.max(0, props.fraction)) * circumference;
  return (
    <svg width={12} height={12} viewBox="0 0 12 12" aria-hidden="true" style={{ flexShrink: 0, display: "block" }}>
      <circle cx={6} cy={6} r={radius} fill="none" stroke={token("line")} strokeWidth={2} />
      <circle
        data-testid="session-context-ring-arc"
        cx={6}
        cy={6}
        r={radius}
        fill="none"
        stroke={token("info")}
        strokeWidth={2}
        strokeDasharray={`${arc} ${circumference}`}
        strokeLinecap="round"
        transform="rotate(-90 6 6)"
      />
    </svg>
  );
}

/**
 * 页脚的上下文触发器（纯图标，含前导分隔点）：store 用量专线
 * （sessions.sessionUsage）的唯一订阅面。流式期间 message_update 的高频
 * usage patch 只重渲染这一枚图标，ChatComposer 主体与斜杠菜单不再随 token
 * 读数抖动（composer.test 有渲染计数回归守着这条线）。分隔点跟着页脚点名
 * 次序：有模型或档位才画。
 *
 * 数字读数已移除（issue_1）：上下文组成气泡是唯一数字出口，这里只留
 * ContextRing 小环（弧长反映 used/size，不带数字）。触发器常驻：测量未知
 * 时环为空，气泡里是诚实未知态而非误导性估算。
 *
 * Popover 交互不变：桌面 hover/focus 即开（openDelay≈0）、指针离开缓关
 * （留一点跨越缝隙的宽限）；触屏 click 切换。面板数据走独立的
 * sessionContextComposition 专线（开面板才拉、才订阅），usage 专线的隔离
 * 不变：这里只读 usageFor 画圆环。
 */
export function ContextUsageTrigger(props: { sessionId: string; renderProbe?: () => void }) {
  useReactive();
  props.renderProbe?.();
  const open = useSignal(false);
  /** 关合的宽限计时：指针从触发器跨到弹层（sideOffset 缝隙）不误关 */
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 最近一次指针是否触屏：触屏走 click 切换，hover/focus 道让位 */
  const touchPointer = useRef(false);
  const view = () => viewFor(props.sessionId);
  const prefixed = () =>
    !!view()?.model || !!(view()?.thinkingLevel ?? view()?.configOptions.find((option) => option.id === "thought_level"));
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
      <If when={prefixed()}>
        <Text class="text-ui-xs text-faint">·</Text>
      </If>
      <Popover
        open={open.value}
        onOpenChange={(next) => {
          cancelClose();
          setOpen(next);
        }}
      >
        <PopoverTrigger
          testID="session-context-trigger"
          aria-label={t(K.session.contextUsage)}
          className="flex h-6 flex-row items-center gap-1 rounded-(--radius-small) px-1 hover:bg-hover focus-visible:bg-accent data-[state=open]:bg-accent"
          style={{ ...motionStyle("fast") }}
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
          onClick={(event) => {
            // 桌面：hover 已开，click 不再切换；
            // 触屏：放行给 Radix 的 click 切换
            if (!touchPointer.current) event.preventDefault();
          }}
        >
          <ContextRing fraction={fraction()} />
        </PopoverTrigger>
        <PopoverContent
          testID="context-composition-popover"
          side="top"
          align="end"
          className="w-[320px]"
          onPointerEnter={(event) => {
            if (event.pointerType === "touch") return;
            cancelClose();
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "touch") return;
            scheduleClose();
          }}
          // hover 开合不惊动焦点：打开不抢输入框焦点，关闭也不把焦点拉回触发器
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <ContextCompositionPanel sessionId={props.sessionId} />
        </PopoverContent>
      </Popover>
    </>
  );
}

/** 页脚的一枚动作。primary 是空闲发送；danger 是停止。chips 是页脚的尺度 */
function ComposerChip(props: {
  testID: string;
  label: string;
  glyph?: GlyphName;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const disabled = props.disabled ?? false;
  const look = disabled
    ? "bg-muted opacity-40"
    : props.primary
      ? "bg-primary hover:bg-primary/90 active:opacity-80"
      : props.danger
        ? "border border-line hover:bg-destructive/10 active:opacity-70"
        : "border border-line hover:bg-hover active:opacity-70";
  const ink = disabled
    ? token("faint")
    : props.primary
      ? token("primary-foreground")
      : props.danger
        ? token("destructive")
        : token("foreground");
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.label}
      disabled={disabled}
      class={`h-6 flex-row items-center justify-center gap-1 rounded-(--radius-small) px-2 focus-visible:bg-accent ${look}`}
      style={{ ...motionStyle("fast") }}
      onPress={() => {
        if (!disabled) props.onPress();
      }}
    >
      {props.glyph ? <Glyph name={props.glyph} size={11} tint={ink} /> : null}
      <Text class="text-ui-xs font-medium" style={{ color: ink }}>
        {props.label}
      </Text>
    </View>
  );
}

/**
 * 扩展工作指示（setWidget）的一块：只读文本行，「安静一行」的语言——faint
 * 小字、无卡片、不拦截点击。placement 决定挂在输入框上方还是输入框与页脚之间。
 */
function WidgetBlock(props: { testID: string; lines: string[] }) {
  return (
    <View testID={props.testID} class="flex-col items-start gap-0.5">
      {props.lines.map((line, index) => (
        <Text key={index} class="text-ui-xs leading-[16px] text-faint">
          {line}
        </Text>
      ))}
    </View>
  );
}

/**
 * 模型选择器：页脚的 `provider · id` trigger 开两级菜单（提供方，再它的
 * 模型）。当前模型带勾；选一个就切换会话并合上。出错菜单留着让原因可读，
 * 成功自己合上。
 */
export function ModelPicker(props: { sessionId: string }) {
  useReactive();
  const open = useSignal(false);
  // `/model` 命令落到这里：开一次，然后清掉请求
  useSignalEffect(() => {
    if (openModelMenuRequest.value !== props.sessionId) return;
    openModelMenuRequest.value = null;
    open.value = true;
  });

  const view = () => viewFor(props.sessionId);
  const state = () => sessionModels.value[props.sessionId];
  const providers = () => state()?.data?.providers ?? [];
  const current = () => view()?.model ?? state()?.data?.current;
  const currentKey = () => (current() ? `${current()!.provider}/${current()!.id}` : "");
  const label = () => {
    const model = current();
    if (!model) return t(K.session.model);
    return [model.provider, model.id || model.name].filter(Boolean).join(" · ");
  };
  const choose = async (provider: string, id: string) => {
    if (await chooseSessionModel(props.sessionId, provider, id)) open.value = false;
  };
  return (
    <DropdownMenu
      open={open.value}
      onOpenChange={(next) => {
        open.value = next;
        // 开菜单即「可能要重新鉴权」的意图
        if (next) void loadSessionModels(props.sessionId);
      }}
    >
      <DropdownMenuTrigger
        testID="model-picker"
        aria-label={label()}
        className="flex h-6 min-w-0 flex-row items-center gap-1 rounded-(--radius-small) px-1.5 hover:bg-hover active:opacity-70 focus-visible:bg-accent data-[state=open]:bg-accent"
        style={{ ...motionStyle("fast") }}
      >
          <If
            when={!!current()}
            else={
              <Text class="min-w-0 text-ui-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
                {t(K.session.model)}
              </Text>
            }
          >
            {() => (
              <>
                <Text class="text-ui-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {current()!.provider}
                </Text>
                <Text class="text-ui-xs text-faint">·</Text>
                <Text class="min-w-0 text-ui-xs font-medium text-foreground" style={{ numberOfLines: 1 }}>
                  {current()!.id || current()!.name}
                </Text>
              </>
            )}
          </If>
        <Glyph name="caret-down" size={8} tint={token("faint")} />
      </DropdownMenuTrigger>
      {/* 宽度自适应由 ui/dropdown 的封装默认给出（w-max + 下限 + 视口上限） */}
      <DropdownMenuContent align="start" testID="model-menu">
        <If when={state()?.status === "loading"}>
          <DropdownMenuNote>{t(K.session.modelsLoading)}</DropdownMenuNote>
        </If>
        <If when={state()?.status === "error"}>
          <DropdownMenuNote className="text-destructive">
            {t(K.session.modelsError, { error: state()?.error ?? "" })}
          </DropdownMenuNote>
          <DropdownMenuItem testID="model-retry" onSelect={(event) => { event.preventDefault(); void loadSessionModels(props.sessionId, true); }}>
            <Text class="text-ui-sm text-foreground">{t(K.engine.retry)}</Text>
          </DropdownMenuItem>
        </If>
        <If when={state()?.status === "ready" && providers().length === 0}>
          <DropdownMenuNote testID="model-reason">{t(K.session.modelsEmpty)}</DropdownMenuNote>
          <DropdownMenuItem testID="model-retry" onSelect={(event) => { event.preventDefault(); void loadSessionModels(props.sessionId, true); }}>
            <Text class="text-ui-sm text-foreground">{t(K.engine.retry)}</Text>
          </DropdownMenuItem>
        </If>
        {providers().map((provider) => (
          <DropdownMenuSub key={provider.id}>
            <DropdownMenuSubTrigger testID={`model-provider-${provider.id}`}>
              <View style={{ flex: 1, minWidth: 0, gap: "var(--space-1)" }}>
                <Text class="text-ui-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>
                  {provider.name}
                </Text>
                <Text class="text-ui-2xs text-faint" style={{ numberOfLines: 1 }}>
                  {provider.id}
                </Text>
              </View>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {provider.models.map((model) => (
                <DropdownMenuItem
                  key={`${model.provider}/${model.id}`}
                  testID={`model-${model.provider}-${model.id}`}
                  checked={currentKey() === `${model.provider}/${model.id}`}
                  // 成功才合菜单（出错留着让原因可读）
                  onSelect={(event) => {
                    event.preventDefault();
                    void choose(model.provider, model.id);
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: "var(--space-1)" }}>
                    <Text class="text-ui-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>
                      {model.name}
                    </Text>
                    <Text class="text-ui-2xs text-faint" style={{ numberOfLines: 1 }}>
                      {model.id}
                      {model.contextWindow ? ` · ${formatTokens(model.contextWindow)}` : ""}
                    </Text>
                  </View>
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * 思考档位控件（issue #54）：页脚自己的 chip 与菜单，挨着模型选择器。选项是
 * 会话活的 thought_level 选择器——pi 把所选 clamp 到模型自己的梯。有档位但
 * 没有选择器时 chip 画成纯标签：没什么可选。
 */
function EffortControl(props: { sessionId: string }) {
  useReactive();
  const open = useSignal(false);
  const view = () => viewFor(props.sessionId);
  const thought = () => view()?.configOptions.find((option) => option.id === "thought_level");
  const options = () => thought()?.options ?? [];
  const current = () => view()?.thinkingLevel ?? thought()?.currentValue;
  const choose = async (value: string) => {
    if (await setThinkingLevel(props.sessionId, value as SessionThinkingLevel)) open.value = false;
  };
  const trigger = (
    <>
      <Text class="text-ui-xs font-medium text-foreground" style={{ numberOfLines: 1 }}>
        {current() ?? "off"}
      </Text>
      <Glyph name="caret-down" size={8} tint={token("faint")} />
    </>
  );
  if (options().length === 0) {
    return (
      <View testID="effort-picker" accessibilityLabel={t(K.session.effort)} class="h-6 flex-row items-center gap-1 rounded-(--radius-small) px-1.5">
        {trigger}
      </View>
    );
  }
  return (
    <DropdownMenu open={open.value} onOpenChange={(next) => (open.value = next)}>
      <DropdownMenuTrigger
        testID="effort-picker"
        aria-label={t(K.session.effort)}
        className="flex h-6 flex-row items-center gap-1 rounded-(--radius-small) px-1.5 hover:bg-hover active:opacity-70 focus-visible:bg-accent data-[state=open]:bg-accent"
        style={{ ...motionStyle("fast") }}
      >
        {trigger}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {options().map((option) => (
          <DropdownMenuItem
            key={option.value}
            testID={`effort-${option.value}`}
            checked={current() === option.value}
            onSelect={(event) => {
              event.preventDefault();
              void choose(option.value);
            }}
          >
            <Text class="text-ui-sm text-foreground">{option.name}</Text>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * 附件缩略图条：composer 上方的一排小图。每张图从进入管线起就有可见的存在：
 * 占位是安静的 braille spinner（role=status），就绪换成缩略图，失败留在条上
 * （role=alert）带重试与移除。缩略图直接吃内存里的 data URI——不出网，和转录
 * 里的用户横幅同一份数据。
 */
const BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** 占位 chip 的 braille 点阵 spinner（与工具卡页脚同一个 TUI 惯例） */
function BrailleSpinner() {
  const spin = useSignal(0);
  useSignalEffect(() => {
    if (reduceMotion()) return;
    const timer = setInterval(() => (spin.value = (spin.value + 1) % BRAILLE.length), 80);
    return () => clearInterval(timer);
  });
  return <Text class="text-ui-sm leading-[12px] text-muted-foreground">{BRAILLE[spin.value]}</Text>;
}

/** 一个附件槽位：占位 / 就绪 / 失败三种样子，同一个 testID 便于断言 */
function AttachmentChip(props: {
  entry: AttachmentEntry;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}) {
  const entry = props.entry;
  const frame = "items-center justify-center rounded-(--radius-small) border border-line bg-muted";
  const body =
    entry.status === "preparing" ? (
      <View
        role="status"
        accessibilityLabel={t(K.session.imagePreparing)}
        class={frame}
        style={{ width: 64, height: 64 }}
      >
        <BrailleSpinner />
      </View>
    ) : entry.status === "ready" ? (
      <View class="overflow-hidden rounded-(--radius-small) border border-line bg-muted" style={{ width: 64, height: 64 }}>
        <img
          src={imageDataUri(entry.image)}
          alt={t(K.session.imageAttachment)}
          style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
        />
      </View>
    ) : (
      <View
        role="alert"
        accessibilityLabel={t(K.session.imageFailed)}
        class={`${frame} gap-0.5`}
        style={{ width: 64, height: 64 }}
      >
        <Glyph name="alert" size={12} tint={token("destructive")} />
        <View class="flex-row items-center gap-1">
          <View
            role="button"
            testID={`session-attachment-retry-${entry.id}`}
            accessibilityLabel={t(K.engine.retry)}
            tooltip={t(K.engine.retry)}
            class="h-4 w-4 items-center justify-center rounded-(--radius-small) hover:bg-hover active:opacity-70 focus-visible:bg-accent"
            onPress={() => props.onRetry(entry.id)}
          >
            <Glyph name="reload" size={8} tint={token("muted-foreground")} />
          </View>
          <View
            role="button"
            testID={`session-attachment-remove-${entry.id}`}
            accessibilityLabel={t(K.session.imageRemove)}
            tooltip={t(K.session.imageRemove)}
            class="h-4 w-4 items-center justify-center rounded-(--radius-small) hover:bg-hover active:opacity-70 focus-visible:bg-accent"
            onPress={() => props.onRemove(entry.id)}
          >
            <Glyph name="close" size={8} tint={token("muted-foreground")} />
          </View>
        </View>
      </View>
    );
  return (
    <View testID={`session-attachment-${entry.id}`} class="relative">
      {body}
      {/* 就绪的移除按钮挂右上角（失败的自带移除，不重复画） */}
      {entry.status === "ready" ? (
        <View
          role="button"
          testID={`session-attachment-remove-${entry.id}`}
          accessibilityLabel={t(K.session.imageRemove)}
          tooltip={t(K.session.imageRemove)}
          class="absolute flex h-4 w-4 items-center justify-center rounded-(--radius-full) border border-line bg-popover hover:bg-hover active:opacity-70"
          style={{ top: -5, right: -5 }}
          onPress={() => props.onRemove(entry.id)}
        >
          <Glyph name="close" size={8} tint={token("muted-foreground")} />
        </View>
      ) : null}
    </View>
  );
}

function AttachmentStrip(props: {
  entries: AttachmentEntry[];
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}) {
  if (props.entries.length === 0) return null;
  return (
    <View testID="session-attachments" class="flex flex-row flex-wrap items-center gap-1.5">
      {props.entries.map((entry) => (
        <AttachmentChip key={entry.id} entry={entry} onRemove={props.onRemove} onRetry={props.onRetry} />
      ))}
    </View>
  );
}

/** 发送道的快捷键标注（平台归一：mac ⌘/⇧，Win/Linux Ctrl/Shift）。 */
function laneKeys(): { queue: string; steer: string; interrupt: string } {
  return isMacPlatform()
    ? { queue: "Enter", steer: "⌘ Enter", interrupt: "⇧ ⌘ Enter" }
    : { queue: "Enter", steer: "Ctrl Enter", interrupt: "Shift Ctrl Enter" };
}

/**
 * 页脚的圆形图标动作（几何：24px 实心圆、纯图标、无文字）。
 * primary＝品牌实心（发送）；neutral＝中性实心（停止，红色留给破坏性动作）。
 */
function RoundAction(props: {
  testID: string;
  label: string;
  glyph: GlyphName;
  variant: "primary" | "neutral";
  disabled?: boolean;
  onPress: () => void;
}) {
  const disabled = props.disabled ?? false;
  const look = disabled
    ? "bg-muted opacity-50"
    : props.variant === "primary"
      ? "bg-primary hover:bg-primary/90"
      : "bg-muted hover:bg-hover";
  const tint = disabled ? token("faint") : props.variant === "primary" ? token("primary-foreground") : token("foreground");
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.label}
      disabled={disabled}
      class={`h-6 w-6 items-center justify-center rounded-(--radius-full) active:opacity-80 focus-visible:bg-accent ${look}`}
      style={{ ...motionStyle("fast") }}
      onPress={() => {
        if (!disabled) props.onPress();
      }}
    >
      <Glyph name={props.glyph} size={14} tint={tint} />
    </View>
  );
}

/**
 * 运行中＋可提交时的 split 发送：品牌实心胶囊，左半向上箭头＝默认排队，右半
 * 弱化 caret 拉出三条道（排队/引导/打断）各带快捷键；菜单宽度纯随内容。
 * 不可提交时回落中性圆形停止（见 ChatComposer 页脚）。
 */
function SendSplitButton(props: { onQueue: () => void; onSteer: () => void; onInterrupt: () => void }) {
  useReactive();
  const open = useSignal(false);
  const keys = laneKeys();
  const items: Array<{ testID: string; label: string; keys: string; run: () => void }> = [
    { testID: "session-lane-queue", label: t(K.session.queue), keys: keys.queue, run: props.onQueue },
    { testID: "session-lane-steer", label: t(K.session.steer), keys: keys.steer, run: props.onSteer },
    { testID: "session-lane-interrupt", label: t(K.session.interrupt), keys: keys.interrupt, run: props.onInterrupt },
  ];
  return (
    <View class="flex-row items-stretch overflow-hidden rounded-(--radius-full) bg-primary" style={{ height: 24 }}>
      <View
        role="button"
        testID="session-send"
        accessibilityLabel={`${t(K.session.send)} · ${t(K.session.queue)}`}
        tooltip={`${t(K.session.send)} · ${t(K.session.queue)} (${keys.queue})`}
        class="items-center justify-center pl-2.5 pr-1.5 hover:bg-primary/90 active:opacity-80 focus-visible:bg-accent"
        style={{ ...motionStyle("fast") }}
        onPress={props.onQueue}
      >
        <Glyph name="arrow-up" size={14} tint={token("primary-foreground")} />
      </View>
      <DropdownMenu open={open.value} onOpenChange={(next) => (open.value = next)}>
        <DropdownMenuTrigger
          testID="session-send-caret"
          aria-label={t(K.session.more)}
          className="flex items-center justify-center border-l border-primary-foreground/25 pr-2 pl-1 hover:bg-primary/90 active:opacity-80 focus-visible:bg-accent data-[state=open]:bg-primary/90"
          style={{ ...motionStyle("fast") }}
        >
          <Glyph name="caret-down" size={9} tint={token("primary-foreground")} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" fitContent>
          {items.map((item) => (
            <DropdownMenuItem key={item.testID} testID={item.testID} onSelect={() => item.run()}>
              <Text class="flex-1 text-ui-sm text-foreground">{item.label}</Text>
              <Text class="text-ui-2xs tracking-wide text-faint" style={{ fontFamily: "var(--sheet-font-mono)" }}>
                {item.keys}
              </Text>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

/**
 * 会话 composer：输入加一行全右对齐的页脚。
 *
 * 图片：粘贴在输入区捕获（clipboardData.items）；文件拖拽由对话 pane 的根
 * 统一接管后写 store/composer 的 addComposerFiles（不再经 ref）。
 * 图片先经 attachments.ts 的降采样管线：从进入管线起就有可见占位，落地换成
 * 缩略图，失败的留在条上可重试；发送时随 prompt/steer/follow_up 的 images
 * 字段一起走。当前模型的 input 不接受 image 时，粘贴不挂附件，只留一条安静
 * 提示（不打断输入）。草稿/附件状态住 store/composer（per-session），
 * CM6 是草稿的 view（同步协议见组件内注释）。
 */
export function ChatComposer(props: {
  sessionId: string;
  autofocus?: boolean;
  /** 图片归一化的注入点（单测给假实现；生产走 attachments.ts 的真管线） */
  prepareImage?: (file: Blob) => Promise<PreparedResult>;
  /** 渲染计数探针（渲染隔离回归用）：composer 函数体每被 React 调起一次计一次 */
  renderProbe?: () => void;
  /** 同上，但计的是上下文触发器（usage 专线唯一订阅面）的重渲染 */
  contextRenderProbe?: () => void;
  /** 空闲直发成功（走 send，不是排队/引导）时上报：ChatView 据此滚底并恢复跟随 */
  onSubmitted?: () => void;
}) {
  useReactive();
  props.renderProbe?.();
  // 草稿/附件/提示/在途/排队发送/节开合全住 store/composer（per-session，
  // 独立信号根）。CM6 是草稿的 view：doc→store 经 onDraftChange，store→doc
  // 经下面的同步 effect（setText 写前比对防回环 + IME composing 门）。
  const composerState = () => composerFor(props.sessionId);
  /** CM6 编辑器句柄与挂载点 */
  const editorRef = useRef<ComposerEditor | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const prepare = props.prepareImage ?? prepareImageAttachment;
  // CM6 键道只装一次：submit 现写 ref 避免闭包过期（组件内部细节，
  // 不是跨组件脚手架——跨组件的 ChatComposerHandle 已随 store 归位删除）
  const submitRef = useRef<(modifiers?: SubmitModifiers) => void>(() => {});
  // store→doc 同步在 IME 组合期间的延后写（compositionend  flush）
  const pendingWrite = useRef<string | null>(null);
  // CM6 编辑器只装一次：回调现写进 ref（submitRef 同款），避免闭包过期。
  // 草稿真源是 store/composer；CM6 是它的 view（doc→store 经 onDraftChange，
  // store→doc 经同步 effect，setText 写前比对防回环）。
  // sessionId 也经 ref 现取（app.tsx 的 ChatView 不带 key，同实例可能换 id）
  const sessionIdRef = useRef(props.sessionId);
  sessionIdRef.current = props.sessionId;
  /**
   * 斜杠参数的候选解析器（composer-editor 的 slashArgumentSource 消费）：
   * model → 模型目录展平成 provider/id 全名（await loadSessionModels，
   * force=false 就绪即缓存命中；async resolve 由 CM6 原生接住）；thinking →
   * 会话档位梯（configOptions 优先，缺省固定梯）；其余命令 null（/rename
   * 自由文本、广告命令都无参数规格）。只读 store 现值与 ref，不经渲染闭包。
   */
  const resolveSlashArguments = (command: string): Completion[] | Promise<Completion[]> | null => {
    const sessionId = sessionIdRef.current;
    if (command === "model") {
      return loadSessionModels(sessionId).then(() => {
        const providers = sessionModels.value[sessionId]?.data?.providers ?? [];
        return providers.flatMap((provider) =>
          provider.models.map((model): Completion => {
            const label = `${model.provider}/${model.id}`;
            const detail = [model.name, model.contextWindow ? formatTokens(model.contextWindow) : ""].filter(Boolean).join(" · ");
            return {
              label,
              detail,
              type: "model",
              section: { name: t(K.slash.sectionModels) },
              info: () => candidateInfoNode(label, detail),
            };
          }),
        );
      });
    }
    if (command === "thinking") {
      return thinkingLevels(sessionId).map((level): Completion => ({
        label: level,
        section: { name: t(K.slash.sectionThinking) },
      }));
    }
    return null;
  };
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const editor = createComposerView({
      parent: host,
      commands: () => slashCommands(sessionIdRef.current),
      resolveArguments: resolveSlashArguments,
      // @ 文件补全的候选拉取：会话路由自带 cwd（suggestSessionFiles 读绑定桥），
      // 失败回 null 由源按无候选落定
      suggestFiles: (query) => suggestSessionFiles(query),
      onDraftChange: (text) => setComposerDraft(sessionIdRef.current, text),
      onSubmit: (modifiers) => submitRef.current(modifiers),
      // 粘贴仲裁贴在 CM contentDOM 的用户级 handler（先于 CM 内建粘贴道）：
      // 剪贴板常常同时有多个表示——有表格文本证据时放行默认（文本落输入框），
      // 没证据的截图/图片复制才拦下来进附件管线。拖拽由 pane 的 drop 面接管。
      onPaste: (event) => {
        const decision = arbitratePaste(event.clipboardData);
        if (decision.kind !== "attach") return false;
        event.preventDefault();
        void addComposerFiles(sessionIdRef.current, decision.files, {
          acceptsImages: acceptsImagesRef.current(),
          prepare,
        });
        return true;
      },
      placeholder: t(K.session.placeholder),
    });
    editorRef.current = editor;
    // IME 组合结束的延后写 flush（规格 2）：组合期间 store 写进 pendingWrite，
    // compositionend 后落进编辑器（写前比对防回环）
    const onCompositionEnd = () => {
      const text = pendingWrite.current;
      pendingWrite.current = null;
      if (text !== null && editor.getText() !== text) editor.setText(text);
    };
    editor.view.contentDOM.addEventListener("compositionend", onCompositionEnd);
    if (props.autofocus) editor.focus();
    return () => {
      editor.view.contentDOM.removeEventListener("compositionend", onCompositionEnd);
      editorRef.current = null;
      editor.destroy();
    };
    // 挂载效应只此一次；回调经 ref 现取，依赖为空是有意的
  }, []);
  // 流式占位文案跟随 streaming（Compartment 重配，不动草稿）
  useSignalEffect(() => {
    const streamingNow = (viewFor(props.sessionId)?.streaming ?? false) === true;
    editorRef.current?.setPlaceholder(streamingNow ? t(K.session.placeholderStreaming) : t(K.session.placeholder));
  });
  // set_editor_text 是命令（「此刻替换编辑框内容」）：预填从 store 取走即清，
  // 所以同一值重复到达会再次预填，组件重挂也不会把过期的预填再贴回来
  useSignalEffect(() => {
    if (viewFor(props.sessionId)?.editorText === undefined) return;
    const text = takeEditorText(props.sessionId) ?? "";
    setComposerDraft(props.sessionId, text);
    editorRef.current?.setText(text);
    editorRef.current?.focus();
  });
  // store→doc 同步（规格 2/3）：外部写（编辑移回/预填/drop 后的草稿变更）
  // 经这里落进编辑器；setText 写前比对防回环，IME 组合期间延后到
  // compositionend（否则替换掉正在拼的组合段）。doc→store 投影在
  // onDraftChange，同值不写回——两方向同帧收敛，无一帧旧值闪烁。
  useSignalEffect(() => {
    const text = composerState().draft;
    const editor = editorRef.current;
    if (!editor || editor.getText() === text) return;
    if (editor.view.composing) {
      pendingWrite.current = text;
      return;
    }
    editor.setText(text);
  });
  // 聚焦请求（编辑移回/预填等 store 侧动作）：计数变化即聚焦
  useSignalEffect(() => {
    const seq = composerState().focusSeq;
    if (seq > 0) editorRef.current?.focus();
  });
  // 在途归零＋有排队的发送：补发（原 finishIntake 的 store 版，submit 住 input）
  useSignalEffect(() => {
    const state = composerState();
    if (state.intakeBusy === 0 && state.pendingSubmit) {
      const { modifiers } = state.pendingSubmit;
      clearComposerPendingSubmit(props.sessionId);
      submitRef.current(modifiers);
    }
  });
  const view = () => viewFor(props.sessionId);
  const streaming = () => view()?.streaming ?? false;
  const models = () => sessionModels.value[props.sessionId];
  /** 这台机器没有模型可点名：目录就绪但空 */
  const modelsUnavailable = () => models()?.status === "ready" && (models()?.data?.providers.length ?? 0) === 0;
  const waiting = () => view()?.sessionState === "waiting_user";
  /** 有可发的内容（草稿、就绪附件或对话批注）——发送按钮/提交门/三发送道
   * 共用的单一谓词（防漂移）。quotes-only 亦合法：尾块组装后线上文本非空。 */
  const hasContent = () =>
    composerState().draft.trim().length > 0 ||
    readyAttachments(composerState().attachments).length > 0 ||
    selectionCommentsFor(props.sessionId).length > 0;
  // 失败的附件不算消息的一部分：既不挡发送，也不进 images
  const canSubmit = () =>
    hasContent() &&
    !!view() &&
    !modelsUnavailable() &&
    !waiting() &&
    composerState().intakeBusy === 0;
  // 模型能力门控：input 里没有 image 就不挂附件（目录没给 input 时不拦——
  // 未知不等于不支持，后端 SDK 仍会按模型归一化）。切换模型后立即生效。
  const acceptsImages = () => {
    const input = view()?.model?.input;
    return !input || input.includes("image");
  };
  // 粘贴监听只装一次：能力门控现取（同 submitRef 的闭包纪律）
  const acceptsImagesRef = useRef(acceptsImages);
  acceptsImagesRef.current = acceptsImages;
  // 一个 composer 问一次模型目录，空态才知道原因；重试是回去的路
  const asked = useSignal(false);
  useSignalEffect(() => {
    if (asked.value) return;
    asked.value = true;
    void loadSessionModels(props.sessionId);
  });
  /** 取走草稿与就绪附件（失败的留下可重试）；编辑器即时清空（本地镜像，
   * 不等 effect——发送清框是同一帧的 UX） */
  const takePayload = () => {
    const payload = takeComposerPayload(props.sessionId);
    editorRef.current?.setText("");
    return payload;
  };
  const currentEffort = () => !!(view()?.thinkingLevel ?? view()?.configOptions.find((option) => option.id === "thought_level"));
  // 扩展旁路界面请求（setStatus / setWidget）：安静一行——faint 小字，没有就不画
  const statusText = () =>
    Object.values(view()?.status ?? {})
      .filter((text) => !!text)
      .join(" · ");
  const widgetEntries = () => Object.entries(view()?.widgets ?? {});
  const widgetsAt = (placement: "aboveEditor" | "belowEditor") =>
    widgetEntries().filter(([, widget]) => (widget.placement ?? "aboveEditor") === placement);
  // 只有一块时叫 session-widget；多块带键名区分
  const widgetTestID = (key: string) => (widgetEntries().length > 1 ? `session-widget-${key}` : "session-widget");
  // 斜杠草稿的判定与执行纪律不变：前导 `/` 的草稿进 runSlash（本地命令直执、
  // 其余原样进 prompt）。候选名单、模糊过滤、键盘导航与 IME 组合门控全部交给
  // CM6 autocomplete 原生机制（见 composer-editor.ts），这里不再维护手搓弹层。
  const slashDraft = () => {
    const text = composerState().draft.trimStart();
    return text.startsWith("/") ? text : "";
  };
  const runDraft = () => {
    const text = slashDraft();
    if (!text) return false;
    // 斜杠草稿原样进 prompt 也是一次空闲直发（slash.runSlash 走 send）：与
    // 普通发送同样回到跟随最新；本地命令、运行中的草稿都不动视图
    const idle = !streaming();
    void runSlash(props.sessionId, text).then((outcome) => {
      if (outcome.kind === "prompt" && idle) props.onSubmitted?.();
    });
    setComposerDraft(props.sessionId, "");
    editorRef.current?.setText("");
    return true;
  };
  /** 按钮/菜单的直接发送道（取当前草稿）；空闲岔由各道函数交引擎裁决归置，不再一律降级为普通发送。 */
  const sendVia = (lane: "queue" | "steer" | "interrupt") => {
    if (runDraft()) return;
    if (composerState().intakeBusy > 0) {
      setComposerPendingSubmit(props.sessionId, lane === "interrupt" ? { mod: true, shift: true, alt: false } : lane === "steer" ? { mod: true, shift: false, alt: false } : undefined);
      return;
    }
    if (!hasContent() || !view() || modelsUnavailable()) return;
    const { text, images } = takePayload();
    // 对话批注随这条消息走：整表取走（读+清），作用域回到空
    const quotes = takeSelectionComments(props.sessionId);
    if (lane === "interrupt") interruptMessage(text, images, quotes);
    else if (lane === "steer") steerMessage(text, images, quotes);
    else queueMessage(text, images, quotes);
  };
  /**
   * 键盘 Enter 的提交道（CM6 键道回调，composer-editor 归一的 modifiers）。
   * 补全激活时 Enter 已被 completionKeymap 原生 accept 消费（插入命令文本，
   * 再按一次执行）；落到这里的都是无激活补全的提交——斜杠草稿经 runSlash，
   * 其余按修饰键走三发送道（空闲岔由道函数交引擎裁决归置）。⌘/⇧⌘ 修饰道
   * 不被补全劫持（键道先于 accept 判定）。按钮不经这里：点「发送」始终是
   * 发送这个草稿（runDraft）。
   */
  const submit = (modifiers?: SubmitModifiers) => {
    if (runDraft()) return;
    // 图还在降采样：把这一下记下来，落地后自动发（草稿与附件原样留着）
    if (composerState().intakeBusy > 0) {
      setComposerPendingSubmit(props.sessionId, modifiers);
      return;
    }
    // 运行中＋空草稿＋有暂存： plain Enter 立即发队首（fast-track）
    if (streaming() && !hasContent() && !modifiers?.mod && stagingFor(props.sessionId).entries.length > 0) {
      fastTrackFirst();
      return;
    }
    if (!canSubmit()) return;
    const { text, images } = takePayload();
    // 对话批注随这条消息走：整表取走（读+清），作用域回到空
    const quotes = takeSelectionComments(props.sessionId);
    // 三态按修饰键分派：⇧⌘Enter 打断、⌘Enter 引导、Enter 排队。空闲岔由各
    // 道函数自处理——引擎裁决归置（prompt+streamingBehavior），陈旧投影不再
    // 砸 already processing 硬拒；运行中三态道与既往一致。
    const idle = !streaming(); // 先取快照再分派：turnCommand 乐观置 streaming，之后读视图已翻真
    if (modifiers?.mod && modifiers.shift) interruptMessage(text, images, quotes);
    else if (modifiers?.mod) steerMessage(text, images, quotes);
    else queueMessage(text, images, quotes);
    // 空闲直发回到「跟随最新」——queue/steer 是在用户阅读位置排队，不按用户
    // 要求强行跳底，所以只在空闲时跳底
    if (idle) props.onSubmitted?.();
  };
  // intake 的 finally 与 CM6 键道都在异步路径上调它：现写 ref，拿到的总是
  // 本次渲染的 submit
  submitRef.current = submit;
  return (
    <View
      testID="session-composer"
      style={{
        // 列宽归 dock（COMPOSER_COLUMN 单一真源）：这里不写 maxWidth/alignSelf
        width: "100%",
        gap: "var(--space-3)",
        position: "relative",
        // 分隔线是 composer 自己的，正好列宽
        borderTopWidth: 1,
        borderTopColor: token("line"),
        paddingTop: "var(--space-4)",
      }}
    >
      {/* AskCard 属于输入道（决策 a）：阻塞作答不是 bar，不折叠——发丝线之下、
          B 组行（no-model 等）之上。没有待答提问时自渲染为空 */}
      <AskCard sessionId={props.sessionId} />
      {/* 没有模型不是死 composer：输入还在，发送等着，一行点名原因带自己的重试 */}
      <If when={modelsUnavailable()}>
        <View testID="session-no-model" class="flex-row items-start gap-1.5">
          <View style={{ paddingTop: "var(--space-1)" }}>
            <Glyph name="alert" size={10} tint={token("faint")} />
          </View>
          <Text class="text-ui-xs leading-[16px] text-faint" style={{ flex: 1 }}>
            {t(K.session.modelsEmpty)}
          </Text>
          <ComposerChip testID="session-no-model-retry" label={t(K.engine.retry)} onPress={() => void loadSessionModels(props.sessionId, true)} />
        </View>
      </If>
      <If when={waiting()}>
        <View testID="session-waiting" class="flex-row items-center gap-1.5">
          <Glyph name="alert" size={10} tint={token("warn")} />
          <Text class="text-ui-xs text-warn">{t(K.session.waitingConfirmation)}</Text>
          {/* 待答计数（issue_14）：待答提问 + 挂起界面请求，与 waiting 谓词同源 */}
          <Text testID="session-waiting-count" class="text-ui-xs text-warn tabular-nums">
            {t(K.session.waitingCount, { n: pendingAnswerCount(props.sessionId) })}
          </Text>
          {/* 跳转（issue_14）：滚到首张待答 ask 卡并 flash 高亮，不强制 auto-scroll。
              只有 ask 卡才有跳转落点；纯 elicitation 等待时弹层自己就在眼前 */}
          <If when={(view()?.pendingAsks.length ?? 0) > 0}>
            <ComposerChip testID="session-waiting-jump" label={t(K.session.waitingJump)} onPress={() => requestAskJump()} />
          </If>
        </View>
      </If>
      {/* 图片的安静提示：模型不收、超过张数——faint 一行，4 秒自散 */}
      <If when={!!composerState().notice}>
        <View testID="session-image-notice" class="flex-row items-center gap-1.5">
          <Glyph name="alert" size={10} tint={token("faint")} />
          <Text class="text-ui-xs leading-[16px] text-faint">{composerState().notice}</Text>
        </View>
      </If>
      {/* 扩展的旁路界面请求：状态行（多键「 · 」连接）与输入框上方的工作指示 */}
      <If when={statusText()}>
        <Text testID="session-status" class="text-ui-xs leading-[16px] text-faint">
          {statusText()}
        </Text>
      </If>
      {widgetsAt("aboveEditor").map(([key, widget]) => (
        <WidgetBlock key={key} testID={widgetTestID(key)} lines={widget.lines ?? []} />
      ))}
      {/* 对话批注 chip 行（挂载点独立组件，空作用域不渲染）：批注随下一条消息发送 */}
      <SelectionCommentChipRow sessionId={props.sessionId} />
      <AttachmentStrip
        entries={composerState().attachments}
        onRemove={(id) => removeComposerAttachment(props.sessionId, id)}
        onRetry={(id) => void retryComposerAttachment(props.sessionId, id, prepare)}
      />
      {/* CM6 编辑器的挂载点。testID=session-input 落在 CM 的 contentDOM 上
          （composer-editor 的 contentAttributes）；斜杠候选弹层由 CM 的
          autocomplete tooltip 承担（role=listbox 的 ul，挂在编辑器 DOM 内），
          不再是 composer JSX 的一部分 */}
      {/* 输入框无边框是既有 User 决定（input.tsx 注记同款）：挂载点不加任何
          边框/底色/焦点环，视觉升级只落在补全弹层自身 */}
      <div ref={hostRef} data-testid="session-editor-host" />
      {/* placement 为 belowEditor 的工作指示：输入框与页脚之间 */}
      {widgetsAt("belowEditor").map(([key, widget]) => (
        <WidgetBlock key={key} testID={widgetTestID(key)} lines={widget.lines ?? []} />
      ))}
      {/* 一行，全右对齐（DESIGN §3.6）：模型与档位 chips、上下文表、运行中
          的 ⋯ lanes、然后动作——空闲的发送与流式的停止在同一个位置 */}
      <View class="flex-row items-center justify-end gap-2">
        <ModelPicker sessionId={props.sessionId} />
        <If when={!!currentEffort()}>
          <EffortControl sessionId={props.sessionId} />
        </If>
        {/* 上下文触发器自己订阅 usage 专线：高频 token patch 只重渲染这枚图标 */}
        <ContextUsageTrigger sessionId={props.sessionId} renderProbe={props.contextRenderProbe} />
        {/* 空闲＝圆形发送；运行中＋可提交＝split 发送（默认排队）；运行中＋不可
            提交（空草稿、等待应答、降采样在途、无模型）＝中性圆形停止。形态判据
            用 canSubmit 而非 hasContent：停止是绝对的，任何门控下都能从 UI 停。 */}
        <If
          when={streaming()}
          else={
            <RoundAction testID="session-send" label={`${t(K.session.send)} (Enter)`} glyph="arrow-up" variant="primary" disabled={!canSubmit()} onPress={() => submit()} />
          }
        >
          <If
            when={canSubmit()}
            else={
              <RoundAction testID="session-stop" label={t(K.session.stop)} glyph="stop" variant="neutral" onPress={() => void stop()} />
            }
          >
            <SendSplitButton
              onQueue={() => sendVia("queue")}
              onSteer={() => sendVia("steer")}
              onInterrupt={() => sendVia("interrupt")}
            />
          </If>
        </If>
      </View>
    </View>
  );
}

/**
 *  composer.tsx 的移植（DESIGN §3.6）：裸输入加一行全右对齐的页脚。
 * 发丝线是 composer 自己的、正好它自己宽；消息区与 composer 共享页面背景——
 * 没有卡片、气泡或投影。
 *
 * 页脚点名会话的模型、思考档位与上下文，然后是动作（ 同款圆形图标按钮）：
 * 空闲是一枚品牌实心圆发送；一轮在跑＋可提交是 split 胶囊（左半箭头默认排队，
 * 右半 caret 拉出排队/引导/打断三道），不可提交时回落中性圆停止（绝对——不被
 * 草稿门控）。模型菜单只有提供方→模型两级（审批策略已按产品决定移除）。
 *
 * 数据层照实适配（本线是 Pi 原生 RPC，不是 ACP）：模型目录读 store 的
 * sessionModels（没有 reason 码：空目录就是「没有模型」，error 状态带原因）；
 * 思考档位读 configOptions 的 thought_level 选择器。扩展的三种旁路界面请求
 * 在停靠区落地：set_editor_text 是命令，到达即预填草稿并聚焦（预填从 store
 * 取走即清），setStatus 的状态行与 setWidget 的工作指示按「安静一行」画——
 * faint 小字、无卡片、不拦截点击。发送三态（排队/引导/打断）与 stop 作用于绑定
 * 会话（桥即地址）。nsh 的 authSource 行这条线上没有来源数据，不画。
 */
import { useComputed, useSignal, useSignalEffect } from "@preact/signals-react";
import { useEffect, useImperativeHandle, useRef, type KeyboardEvent, type Profiler, type Ref } from "react";
import { If, Text, View } from "../ui/nsh";
import { Input, isMacPlatform, type InputHandle, type SubmitModifiers } from "../ui/input";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent, DropdownMenuNote } from "../ui/dropdown";
import { Glyph, motionStyle, reduceMotion, shadowRaised, type GlyphName } from "../ui/glyphs";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { useReactive } from "../ui/reactive";
import {
  chooseSessionModel,
  fastTrackFirst,
  interruptMessage,
  loadSessionModels,
  queueMessage,
  send,
  sessionModels,
  setThinkingLevel,
  stagingFor,
  steerMessage,
  stop,
  takeEditorText,
  usageFor,
  viewFor,
  type SessionThinkingLevel,
} from "../store/sessions";
import {
  MAX_ATTACHMENTS,
  arbitratePaste,
  beginAttachment,
  imageDataUri,
  prepareImageAttachment,
  readyAttachments,
  removeAttachmentEntry,
  retryAttachment,
  settleAttachment,
  toRpcImagesFromEntries,
  type AttachmentEntry,
  type PreparedResult,
} from "./attachments";
import type { RpcImageContent } from "@steer/pi-contracts";
import { openModelMenuRequest, runSlash, slashCandidates, type SlashCommand } from "./slash";

/** `12.3k`、`1M`、`840`：一眼的 token 数 */
function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "—";
  if (tokens >= 1_000_000) {
    const value = tokens / 1_000_000;
    return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10}M`;
  }
  if (tokens >= 1_000) {
    const value = tokens / 1_000;
    return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10}k`;
  }
  return String(Math.round(tokens));
}

/** 上下文表的一行：`12.3k / 1M · 1%` */
function contextLine(usage: { tokens: number | null; contextWindow: number; percent: number | null } | null | undefined): string {
  if (!usage || usage.tokens === null || usage.tokens === undefined) return "";
  const percent =
    typeof usage.percent === "number" ? usage.percent : usage.contextWindow > 0 ? (usage.tokens / usage.contextWindow) * 100 : 0;
  return `${formatTokens(usage.tokens)} / ${formatTokens(usage.contextWindow)} · ${Math.round(percent)}%`;
}

/**
 * 页脚的上下文读数（含前导分隔点）：store 用量专线（sessions.sessionUsage）
 * 的唯一订阅面。流式期间 message_update 的高频 usage patch 只重渲染这一行，
 * ChatComposer 主体与斜杠菜单不再随 token 读数抖动（composer.test 有渲染
 * 计数回归守着这条线）。分隔点跟着页脚点名次序：有模型或档位才画。
 */
export function ContextUsageLine(props: { sessionId: string }) {
  useReactive();
  const context = () => contextLine(usageFor(props.sessionId)?.contextUsage);
  const view = () => viewFor(props.sessionId);
  const prefixed = () =>
    !!view()?.model || !!(view()?.thinkingLevel ?? view()?.configOptions.find((option) => option.id === "thought_level"));
  return (
    <If when={!!context()}>
      <>
        <If when={prefixed()}>
          <Text class="text-[11px] text-faint">·</Text>
        </If>
        <Text testID="session-context" class="text-[11px] text-faint" accessibilityLabel={t(K.session.contextUsage)}>
          {context()}
        </Text>
      </>
    </If>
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
      class={`h-6 flex-row items-center justify-center gap-1 rounded-md px-2 focus-visible:bg-accent ${look}`}
      style={{ ...motionStyle("fast") }}
      onPress={() => {
        if (!disabled) props.onPress();
      }}
    >
      {props.glyph ? <Glyph name={props.glyph} size={11} tint={ink} /> : null}
      <Text class="text-[11px] font-medium" style={{ color: ink }}>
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
        <Text key={index} class="text-[11px] leading-[16px] text-faint">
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
        className="flex h-6 min-w-0 flex-row items-center gap-1 rounded-md px-1.5 hover:bg-hover active:opacity-70 focus-visible:bg-accent data-[state=open]:bg-accent"
        style={{ ...motionStyle("fast") }}
      >
          <If
            when={!!current()}
            else={
              <Text class="min-w-0 text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {t(K.session.model)}
              </Text>
            }
          >
            {() => (
              <>
                <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {current()!.provider}
                </Text>
                <Text class="text-[11px] text-faint">·</Text>
                <Text class="min-w-0 text-[11px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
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
            <Text class="text-[12px] text-foreground">{t(K.engine.retry)}</Text>
          </DropdownMenuItem>
        </If>
        <If when={state()?.status === "ready" && providers().length === 0}>
          <DropdownMenuNote testID="model-reason">{t(K.session.modelsEmpty)}</DropdownMenuNote>
          <DropdownMenuItem testID="model-retry" onSelect={(event) => { event.preventDefault(); void loadSessionModels(props.sessionId, true); }}>
            <Text class="text-[12px] text-foreground">{t(K.engine.retry)}</Text>
          </DropdownMenuItem>
        </If>
        {providers().map((provider) => (
          <DropdownMenuSub key={provider.id}>
            <DropdownMenuSubTrigger testID={`model-provider-${provider.id}`}>
              <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                <Text class="text-[12px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                  {provider.name}
                </Text>
                <Text class="text-[10px] text-faint" style={{ numberOfLines: 1 }}>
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
                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <Text class="text-[12px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                      {model.name}
                    </Text>
                    <Text class="text-[10px] text-faint" style={{ numberOfLines: 1 }}>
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
      <Text class="text-[11px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
        {current() ?? "off"}
      </Text>
      <Glyph name="caret-down" size={8} tint={token("faint")} />
    </>
  );
  if (options().length === 0) {
    return (
      <View testID="effort-picker" accessibilityLabel={t(K.session.effort)} class="h-6 flex-row items-center gap-1 rounded-md px-1.5">
        {trigger}
      </View>
    );
  }
  return (
    <DropdownMenu open={open.value} onOpenChange={(next) => (open.value = next)}>
      <DropdownMenuTrigger
        testID="effort-picker"
        aria-label={t(K.session.effort)}
        className="flex h-6 flex-row items-center gap-1 rounded-md px-1.5 hover:bg-hover active:opacity-70 focus-visible:bg-accent data-[state=open]:bg-accent"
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
            <Text class="text-[12px] text-foreground">{option.name}</Text>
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
  return <Text class="text-[12px] leading-[12px] text-muted-foreground">{BRAILLE[spin.value]}</Text>;
}

/** 一个附件槽位：占位 / 就绪 / 失败三种样子，同一个 testID 便于断言 */
function AttachmentChip(props: {
  entry: AttachmentEntry;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}) {
  const entry = props.entry;
  const frame = "items-center justify-center rounded-md border border-line bg-muted";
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
      <View class="overflow-hidden rounded-md border border-line bg-muted" style={{ width: 64, height: 64 }}>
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
            class="h-4 w-4 items-center justify-center rounded hover:bg-hover active:opacity-70 focus-visible:bg-accent"
            onPress={() => props.onRetry(entry.id)}
          >
            <Glyph name="reload" size={8} tint={token("muted-foreground")} />
          </View>
          <View
            role="button"
            testID={`session-attachment-remove-${entry.id}`}
            accessibilityLabel={t(K.session.imageRemove)}
            tooltip={t(K.session.imageRemove)}
            class="h-4 w-4 items-center justify-center rounded hover:bg-hover active:opacity-70 focus-visible:bg-accent"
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
          class="absolute flex h-4 w-4 items-center justify-center rounded-full border border-line bg-popover hover:bg-hover active:opacity-70"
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
 * 页脚的圆形图标动作（ 同款几何：24px 实心圆、纯图标、无文字）。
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
      class={`h-6 w-6 items-center justify-center rounded-full active:opacity-80 focus-visible:bg-accent ${look}`}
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
    <View class="flex-row items-stretch overflow-hidden rounded-full bg-primary" style={{ height: 24 }}>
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
              <Text class="flex-1 text-[12px] text-foreground">{item.label}</Text>
              <Text class="text-[10px] tracking-wide text-faint" style={{ fontFamily: "var(--sheet-font-mono)" }}>
                {item.keys}
              </Text>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

/** ChatComposer 的命令式入口：对话 pane 的 drop 面把文件交到这里 */
export interface ChatComposerHandle {
  addFiles: (files: File[]) => void;
  /** 暂存条目编辑：文本追加进草稿、图片回挂就绪附件，并聚焦（dock 经此移回） */
  appendDraft: (text: string, images: RpcImageContent[]) => void;
}

/**
 * 会话 composer：输入加一行全右对齐的页脚。
 *
 * 图片：粘贴在输入区捕获（clipboardData.items）；文件拖拽由对话 pane 的根
 * 统一接管后经 ref 调 addFiles（composer 不再单独注册 drop，见 chat-view）。
 * 图片先经 attachments.ts 的降采样管线：从进入管线起就有可见占位，落地换成
 * 缩略图，失败的留在条上可重试；发送时随 prompt/steer/follow_up 的 images
 * 字段一起走。当前模型的 input 不接受 image 时，粘贴不挂附件，只留一条安静
 * 提示（不打断输入）。
 */
export function ChatComposer(props: {
  sessionId: string;
  autofocus?: boolean;
  /** 图片归一化的注入点（单测给假实现；生产走 attachments.ts 的真管线） */
  prepareImage?: (file: Blob) => Promise<PreparedResult>;
  /** 渲染计数探针（渲染隔离回归用）：composer 函数体每被 React 调起一次计一次 */
  renderProbe?: () => void;
  /** 对话 pane 的 drop 面经这里把文件交进来（附件状态仍住 composer） */
  ref?: Ref<ChatComposerHandle>;
}) {
  useReactive();
  props.renderProbe?.();
  const draft = useSignal("");
  const inputRef = useRef<InputHandle | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // 附件活在 composer 里（不进 store）：发送即清空就绪的，失败的留着可重试
  const attached = useSignal<AttachmentEntry[]>([]);
  /** 安静的图片提示（模型不收、超过张数）：4 秒后自己消失 */
  const imageNotice = useSignal("");
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * 降采样在途张数。非 0 时发送位禁用；此时按下的发送记进 pendingSubmit，
   * 等在途的图全部落地后自动发出——图与人按下的那一下都不悄悄丢。
   */
  const intakeBusy = useSignal(0);
  const pendingSubmit = useRef(false);
  const pendingModifiers = useRef<SubmitModifiers | undefined>(undefined);
  const submitRef = useRef<(modifiers?: SubmitModifiers) => void>(() => {});
  const attachmentSeq = useRef(0);
  const prepare = props.prepareImage ?? prepareImageAttachment;
  // 监听器只装一次：回调现写进 ref，避免每次渲染重挂 native 监听
  const intakeRef = useRef<(files: File[]) => void>(() => {});
  const showNotice = (text: string) => {
    imageNotice.value = text;
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => {
      imageNotice.value = "";
      noticeTimer.current = null;
    }, 4_000);
  };
  useEffect(() => () => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
  }, []);
  // set_editor_text 是命令（「此刻替换编辑框内容」）：预填从 store 取走即清，
  // 所以同一值重复到达会再次预填，组件重挂也不会把过期的预填再贴回来
  useSignalEffect(() => {
    if (viewFor(props.sessionId)?.editorText === undefined) return;
    draft.value = takeEditorText(props.sessionId) ?? "";
    inputRef.current?.focus();
  });
  // 斜杠弹层的显式收起（User 决定：点弹层与输入框之外即收）：草稿保留，
  // 再输入即恢复候选
  const slashDismissed = useSignal(false);
  const view = () => viewFor(props.sessionId);
  const streaming = () => view()?.streaming ?? false;
  const models = () => sessionModels.value[props.sessionId];
  /** 这台机器没有模型可点名：目录就绪但空 */
  const modelsUnavailable = () => models()?.status === "ready" && (models()?.data?.providers.length ?? 0) === 0;
  const waiting = () => view()?.sessionState === "waiting_user";
  // 失败的附件不算消息的一部分：既不挡发送，也不进 images
  const canSubmit = () =>
    (draft.value.trim().length > 0 || readyAttachments(attached.value).length > 0) &&
    !!view() &&
    !modelsUnavailable() &&
    !waiting() &&
    intakeBusy.value === 0;
  // 模型能力门控：input 里没有 image 就不挂附件（目录没给 input 时不拦——
  // 未知不等于不支持，后端 SDK 仍会按模型归一化）。切换模型后立即生效。
  const acceptsImages = () => {
    const input = view()?.model?.input;
    return !input || input.includes("image");
  };
  // 一个 composer 问一次模型目录，空态才知道原因；重试是回去的路
  const asked = useSignal(false);
  useSignalEffect(() => {
    if (asked.value) return;
    asked.value = true;
    void loadSessionModels(props.sessionId);
  });
  const take = () => {
    const text = draft.value;
    draft.value = "";
    return text;
  };
  /** intake 结束（含重试）：在途归零，把排队的那次发送补上 */
  const finishIntake = () => {
    intakeBusy.value -= 1;
    if (intakeBusy.value === 0 && pendingSubmit.current) {
      pendingSubmit.current = false;
      // 走完整的 submit（斜杠草稿等门控与用户按下时一致），修饰键原样带上
      const modifiers = pendingModifiers.current;
      pendingModifiers.current = undefined;
      submitRef.current(modifiers);
    }
  };
  /** 一张图落地：成功换成就绪缩略图，失败换成带重试的 chip（File 留着） */
  const runPrepare = async (id: string, file: File) => {
    let result: PreparedResult;
    try {
      result = await prepare(file);
    } catch {
      result = { ok: false, reason: "unreadable" };
    }
    attached.value = settleAttachment(attached.value, id, result, file);
  };
  // 粘贴/拖拽进来的文件：先验模型能力，再逐张走降采样管线。每张图在管线开始
  // 时就挂占位（preparing）——在途可见，落地可见，失败也可见（带重试/移除）。
  const intake = async (files: File[]) => {
    if (files.length === 0) return;
    if (!acceptsImages()) {
      showNotice(t(K.session.imageUnsupported));
      return;
    }
    const accepted: Array<{ id: string; file: File }> = [];
    let list = attached.value;
    let full = false;
    for (const file of files) {
      attachmentSeq.current += 1;
      const id = `image:${attachmentSeq.current}`;
      const next = beginAttachment(list, id, file);
      list = next.list;
      if (next.rejected) {
        full = true;
        continue;
      }
      accepted.push({ id, file });
    }
    attached.value = list;
    if (full) showNotice(t(K.session.imageLimit, { count: MAX_ATTACHMENTS }));
    if (accepted.length === 0) return;
    // 在途期间发送位禁用；已按下的发送排到全部落地之后（不丢图、不丢话）
    intakeBusy.value += 1;
    try {
      for (const item of accepted) await runPrepare(item.id, item.file);
    } finally {
      finishIntake();
    }
  };
  /** 失败 chip 的重试：回到占位，同一份 File 再走一遍管线 */
  const retry = async (id: string) => {
    const entry = attached.value.find((candidate) => candidate.id === id);
    if (!entry || entry.status !== "failed") return;
    attached.value = retryAttachment(attached.value, id);
    intakeBusy.value += 1;
    try {
      await runPrepare(id, entry.file);
    } finally {
      finishIntake();
    }
  };
  intakeRef.current = (files) => void intake(files);
  // 暂存编辑移回：文本追加（有草稿则空两行接在后）、图片回挂就绪附件、聚焦。
  // 图片已是归一化的 base64，直接成就绪 chip（尺寸事实缺失不影响渲染与再发）。
  const appendDraftRef = useRef<(text: string, images: RpcImageContent[]) => void>(() => {});
  appendDraftRef.current = (text, images) => {
    draft.value = draft.value.trim() ? `${draft.value}\n\n${text}` : text;
    if (images.length > 0) {
      const restored: AttachmentEntry[] = images.map((image) => {
        attachmentSeq.current += 1;
        const id = `image:${attachmentSeq.current}`;
        return {
          id,
          status: "ready",
          file: new File([], id),
          image: { id, mimeType: image.mimeType, data: image.data, byteLength: image.data.length, width: 0, height: 0 },
        };
      });
      attached.value = [...attached.value, ...restored];
    }
    slashDismissed.value = false;
    inputRef.current?.focus();
    inputRef.current?.setSelection(draft.value.length, draft.value.length);
  };
  useImperativeHandle(
    props.ref,
    () => ({
      addFiles: (files: File[]) => intakeRef.current(files),
      appendDraft: (text: string, images: RpcImageContent[]) => appendDraftRef.current(text, images),
    }),
    [],
  );
  // 粘贴走 clipboardData.items（用户手势自带授权，不碰 navigator.clipboard）。
  // 剪贴板常常同时有多个表示：Excel/Numbers 复制单元格 = 制表符文本 + 表格 HTML
  // + 合成 PNG。有表格文本证据时放行默认（文本落输入框），没证据的截图/图片
  // 复制才拦下来进附件管线。拖拽由 pane 的 drop 面接管，不在这里注册。
  useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const onPaste = (event: ClipboardEvent) => {
      const decision = arbitratePaste(event.clipboardData);
      if (decision.kind !== "attach") return;
      event.preventDefault();
      intakeRef.current(decision.files);
    };
    node.addEventListener("paste", onPaste);
    return () => node.removeEventListener("paste", onPaste);
  }, []);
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
  // 斜杠弹层：草稿是斜杠草稿时开着，按它过滤。IME 组合期间（compositionstart→
  // end）冻结在组合开始那一刻的名单——拼音/假名的过渡串不算数，候选不随它
  // 抖动，end 后恢复现算（草稿的受控回写不受影响）
  const composing = useSignal(false);
  const compositionCandidates = useRef<SlashCommand[]>([]);
  const slashDraft = () => {
    const text = draft.value.trimStart();
    return text.startsWith("/") ? text : "";
  };
  const candidates = () => {
    if (composing.value) return compositionCandidates.current;
    const text = slashDraft();
    return !slashDismissed.value && text ? slashCandidates(text, props.sessionId) : [];
  };
  // 开闭的布尔投影：点外收起的 document 监听器以它为依赖只挂一次（handler 里
  // peek 现取，见下），菜单开着期间打字不再拆挂重挂
  const slashShown = useComputed(() => candidates().length > 0);
  // 一次渲染只算一遍候选（listbox 的 aria 与行映射共用）；事件 handler 里另现取
  const slashList = candidates();
  // 键盘导航游标：候选名单内容级变化才归零——无关的 views patch（流式的
  // status/name……）不扰动游标
  const activeIndex = useSignal(0);
  const lastSlashKey = useRef("");
  useSignalEffect(() => {
    const key = candidates()
      .map((command) => command.name)
      .join("\n");
    if (key === lastSlashKey.current) return;
    lastSlashKey.current = key;
    activeIndex.value = 0;
  });
  // 高亮行跟手：游标动了就把那一行滚进可视区（已在可视区是无操作）
  useSignalEffect(() => {
    if (!slashShown.value) return;
    const row = rootRef.current?.querySelector(`[data-slash-index="${activeIndex.value}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  });
  const runDraft = () => {
    const text = slashDraft();
    if (!text) return false;
    void runSlash(props.sessionId, text);
    draft.value = "";
    return true;
  };
  /** 选中一条候选：与点行同一条路（runSlash + 清草稿） */
  const runCandidate = (index: number) => {
    const command = candidates()[index];
    if (!command) return false;
    void runSlash(props.sessionId, `/${command.name}`);
    draft.value = "";
    activeIndex.value = 0;
    return true;
  };
  /** 弹层开着时 Enter/Tab 的选中道（active 游标，越界防御到末位）；关着不动 */
  const runSelected = () => {
    if (composing.value) return false;
    const list = candidates();
    if (list.length === 0) return false;
    return runCandidate(Math.min(activeIndex.value, list.length - 1));
  };
  /** 有可发的内容（草稿或就绪附件）——split 按钮与停止的形态分界。 */
  const hasContent = () => draft.value.trim().length > 0 || readyAttachments(attached.value).length > 0;
  /** 取走草稿与就绪附件（失败的留下可重试）。 */
  const takePayload = () => {
    const text = take();
    const images = toRpcImagesFromEntries(attached.value);
    if (images.length > 0) attached.value = attached.value.filter((entry) => entry.status === "failed");
    return { text, images };
  };
  /** 按钮/菜单的直接发送道（取当前草稿）；空闲时各道都降级为普通发送。 */
  const sendVia = (lane: "queue" | "steer" | "interrupt") => {
    if (runDraft()) return;
    if (intakeBusy.value > 0) {
      pendingSubmit.current = true;
      pendingModifiers.current = lane === "interrupt" ? { mod: true, shift: true, alt: false } : lane === "steer" ? { mod: true, shift: false, alt: false } : undefined;
      return;
    }
    if (!hasContent() || !view() || modelsUnavailable()) return;
    const { text, images } = takePayload();
    if (lane === "interrupt") interruptMessage(text, images);
    else if (lane === "steer") steerMessage(text, images);
    else queueMessage(text, images);
  };
  const submit = (modifiers?: SubmitModifiers) => {
    if (runDraft()) return;
    // 图还在降采样：把这一下记下来，落地后自动发（草稿与附件原样留着）
    if (intakeBusy.value > 0) {
      pendingSubmit.current = true;
      pendingModifiers.current = modifiers;
      return;
    }
    // 运行中＋空草稿＋有暂存： plain Enter 立即发队首（fast-track）
    if (streaming() && !hasContent() && !modifiers?.mod && stagingFor(props.sessionId).entries.length > 0) {
      fastTrackFirst();
      return;
    }
    if (!canSubmit()) return;
    const { text, images } = takePayload();
    // 运行中三态：⇧⌘Enter 打断、⌘Enter 引导、Enter 排队；空闲直接发送。
    if (streaming()) {
      if (modifiers?.mod && modifiers.shift) interruptMessage(text, images);
      else if (modifiers?.mod) steerMessage(text, images);
      else queueMessage(text, images);
    } else send(text, images);
  };
  /**
   * 键盘 Enter 的提交道：无修饰的 Enter 在弹层开着时先选 active 候选（与点行
   * 同路；残缺斜杠不再原样进 prompt——有意的行为变更，Esc 收起后候选为空落回
   * 原样发送）。修饰 Enter（⌘/⇧⌘）绕过候选选中——IDE 补全语义里修饰 Enter
   * 是强制发送；落回既有提交纪律（斜杠草稿经 runSlash，其余走三发送道），
   * 弹层开着时也零变化。按钮不经这里：点「发送」始终是发送这个草稿（runDraft）。
   */
  const submitFromKey = (modifiers?: SubmitModifiers) => {
    if (!modifiers?.mod && runSelected()) return;
    submit(modifiers);
  };
  // intake 的 finally 在异步回调里调它：现写 ref，拿到的总是本次渲染的 submit
  submitRef.current = submit;
  // 弹层的键盘导航：↑/↓ 循环移动游标、Tab 同 Enter（选中 active）、Esc 收起
  // （走 slashDismissed）。只在弹层开着且不在 IME 组合中接管——组合中的方向
  // 键是选字板自己的。Enter 不在这里接管：它走 Input 的提交道进 submitFromKey
  // （组合拦截与修饰键分道都在 Input），无修饰且弹层开着时先选候选
  const handleSlashKeyDown = (event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    if (composing.value) return;
    const list = candidates();
    if (list.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      activeIndex.value = (activeIndex.value + delta + list.length) % list.length;
    } else if (event.key === "Tab") {
      event.preventDefault();
      runSelected();
    } else if (event.key === "Escape") {
      event.preventDefault();
      slashDismissed.value = true;
    }
  };
  // IME 组合门控：组合开始那一刻冻结候选（此刻 composing 还没置位，取的是现算
  // 名单），结束清掉快照恢复现算
  const handleCompositionChange = ({ composing: on }: { composing: boolean; text: string }) => {
    if (on && !composing.value) compositionCandidates.current = candidates();
    composing.value = on;
    if (!on) compositionCandidates.current = [];
  };
  // 斜杠弹层的点外面关闭：弹层与输入框之外的 pointerdown 收起候选；只收起
  // 不拦截——那一次点击照常落到它落的地方（开另一个菜单、点发送……）。
  // 监听器以「弹层开着」布尔为依赖只挂一次：菜单开着期间打字不再拆挂重挂，
  // handler 里 peek 现取开闭态（effect 拆除前到达的点击也不误收）
  useSignalEffect(() => {
    if (!slashShown.value) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!slashShown.peek()) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('[data-testid="session-slash"]')) return;
      if (target.closest('[data-testid="session-input"]')) return;
      slashDismissed.value = true;
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  });
  return (
    <View
      ref={rootRef}
      testID="session-composer"
      style={{
        width: "100%",
        maxWidth: 820,
        alignSelf: "center",
        gap: 6,
        position: "relative",
        // 分隔线是 composer 自己的，正好它自己宽
        borderTopWidth: 1,
        borderTopColor: token("line"),
        paddingTop: 8,
      }}
    >
      {/* 没有模型不是死 composer：输入还在，发送等着，一行点名原因带自己的重试 */}
      <If when={modelsUnavailable()}>
        <View testID="session-no-model" class="flex-row items-start gap-1.5">
          <View style={{ paddingTop: 2 }}>
            <Glyph name="alert" size={10} tint={token("faint")} />
          </View>
          <Text class="text-[11px] leading-[16px] text-faint" style={{ flex: 1 }}>
            {t(K.session.modelsEmpty)}
          </Text>
          <ComposerChip testID="session-no-model-retry" label={t(K.engine.retry)} onPress={() => void loadSessionModels(props.sessionId, true)} />
        </View>
      </If>
      <If when={waiting()}>
        <View testID="session-waiting" class="flex-row items-center gap-1.5">
          <Glyph name="alert" size={10} tint={token("warn")} />
          <Text class="text-[11px] text-warn">{t(K.session.waitingApproval)}</Text>
        </View>
      </If>
      {/* 图片的安静提示：模型不收、超过张数——faint 一行，4 秒自散 */}
      <If when={!!imageNotice.value}>
        <View testID="session-image-notice" class="flex-row items-center gap-1.5">
          <Glyph name="alert" size={10} tint={token("faint")} />
          <Text class="text-[11px] leading-[16px] text-faint">{imageNotice.value}</Text>
        </View>
      </If>
      {/* 扩展的旁路界面请求：状态行（多键「 · 」连接）与输入框上方的工作指示 */}
      <If when={statusText()}>
        <Text testID="session-status" class="text-[11px] leading-[16px] text-faint">
          {statusText()}
        </Text>
      </If>
      {widgetsAt("aboveEditor").map(([key, widget]) => (
        <WidgetBlock key={key} testID={widgetTestID(key)} lines={widget.lines ?? []} />
      ))}
      {/* 斜杠候选：映射自己的行，按草稿过滤。listbox 语义——焦点留在输入框，
          aria-activedescendant 指向高亮行（行不用 tabIndex，键盘路径全在输入框
          里）；行用裸 div：View 不透传 aria-selected/id/pointerEnter，选项行也
          不需要 View 的 role=button 按压机件。testID 沿用（harness 剧本依赖） */}
      <If when={slashShown.value}>
        <div
          data-testid="session-slash"
          role="listbox"
          aria-activedescendant={`slash-option-${Math.min(activeIndex.value, slashList.length - 1)}`}
          className="absolute left-0 right-0 z-10 rounded-xl border border-border bg-popover p-1"
          style={{ bottom: "100%", marginBottom: 4, boxShadow: shadowRaised() }}
        >
          {slashList.map((command, index) => {
            const active = index === Math.min(activeIndex.value, slashList.length - 1);
            return (
              <div
                key={command.name}
                id={`slash-option-${index}`}
                role="option"
                aria-selected={active ? "true" : "false"}
                data-slash-index={index}
                data-testid={`slash-${command.name}`}
                className={`flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 ${active ? "bg-accent" : "hover:bg-hover"}`}
                onPointerEnter={() => (activeIndex.value = index)}
                onClick={() => runCandidate(index)}
              >
                <Text class="text-[12px] font-medium text-foreground">{`/${command.name}`}</Text>
                <Text class="min-w-0 flex-1 text-[11px] text-faint" style={{ numberOfLines: 1 }}>
                  {command.description}
                </Text>
              </div>
            );
          })}
        </div>
      </If>
      <AttachmentStrip
        entries={attached.value}
        onRemove={(id) => (attached.value = removeAttachmentEntry(attached.value, id))}
        onRetry={(id) => void retry(id)}
      />
      <Input
        ref={inputRef}
        testID="session-input"
        value={draft.value}
        onChange={({ value }) => {
          slashDismissed.value = false;
          draft.value = value;
        }}
        multiline
        submitBehavior="submit"
        autoFocus={props.autofocus ?? false}
        placeholder={streaming() ? t(K.session.placeholderStreaming) : t(K.session.placeholder)}
        onKeyDown={handleSlashKeyDown}
        onCompositionChange={handleCompositionChange}
        onSubmit={(event) => submitFromKey(event.modifiers)}
        style={{
          minHeight: 48,
          paddingHorizontal: 2,
          paddingVertical: 4,
          fontSize: 14,
          lineHeight: 21,
          color: token("foreground"),
          placeholderColor: token("faint"),
          caretColor: token("primary"),
          selectionColor: token("brand"),
          backgroundColor: "transparent",
          borderWidth: 0,
        }}
      />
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
        {/* 上下文读数自己订阅 usage 专线：高频 token patch 只重渲染这一行 */}
        <ContextUsageLine sessionId={props.sessionId} />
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

/**
 * 用户的话是带 vivid 左竖条的
 * 整宽横幅，subagent 交付复用同一横幅、左竖条改绿（issue_7），回复是思考
 * 折叠在其上的 Markdown，工具调用是带底纹的文本块，通知是一行 faint。
 * 列表按条目 id 键控行；流式草稿是末行、带光标。
 *
 * 本线的增补（坑清单 docs/pi-harness-pitfalls.md §2「超大会话内容」，Pi 上游
 * #12416 的先例）：单条助手文本超过上限时只渲染开头、给「显示全部」的展开。
 */
import { useSignal } from "@preact/signals-react";
import { appendUserSelectTail } from "@steer/pi-contracts";
import { signal } from "@preact/signals-core";
import { useRef } from "react";
import { If, Text, View } from "../ui/nsh";
import { Glyph, reduceMotion } from "../ui/glyphs";
import { SHEET_FONT, SHEET_MONO } from "../ui/fonts";
import { K, t } from "../ui/i18n";
import { token } from "../ui/tokens";
import { Markdown, type MarkdownStyles } from "@steer/markdown";
import { entryText, type Entry } from "../store/transcript";
import { imageDataUri } from "./attachments";
import { ImageLightbox } from "./image-lightbox";
import { CopyButton } from "./copy-button";
import { BannerClamp } from "./banner-clamp";
import { ThinkingBlock } from "./thinking-block";
import { ToolBlock } from "./tool-block";
import { useReactive } from "../ui/reactive";
import { NumberBadge, annotationVariantOf } from "./selection-comments/number-badge";

/** 流式回复的光标，内联在末块之后 */
export function Caret() {
  const still = reduceMotion();
  return (
    <View
      testID="streaming-caret"
      style={{
        width: 7,
        height: 16,
        marginLeft: 2,
        borderRadius: "var(--radius-small)",
        backgroundColor: token("brand"),
        ...(still
          ? {}
          : {
              animationName: "pulse",
              animationDuration: 900,
              animationIterationCount: "infinite",
            }),
      }}
    />
  );
}

/**
 * 一条转录行（issue #20 §4）。`streaming` 标记本轮还在写的尾行；`isLast`
 * 标记它是转录的最后一行（ask 结果卡据此默认展开、之后自动折叠）。List 的行
 * 会在条目间回收（窗口化重挂），行的种类是响应式的 `If` 分支，绝不在组件体
 * 里对种类做一次性快照。
 */
export function EntryRow(props: { entry: () => Entry; streaming: () => boolean; isLast: () => boolean }) {
  useReactive();
  const entry = () => props.entry();
  return (
    <>
      <If when={entry().kind === "user" || entry().kind === "subagent"}>
        <UserBanner entry={entry as () => Entry & { kind: "user" | "subagent" }} />
      </If>
      <If when={entry().kind === "tool"}>
        <ToolBlock entry={entry as () => Entry & { kind: "tool" }} isLast={props.isLast} />
      </If>
      <If when={entry().kind === "note"}>
        <NoteRow entry={entry as () => Entry & { kind: "note" }} />
      </If>
      <If when={entry().kind === "assistant"}>
        <AssistantRow entry={entry as () => Entry & { kind: "assistant" }} streaming={props.streaming} />
      </If>
    </>
  );
}

// --- user -------------------------------------------------------------------

/** 正文块间距：Markdown root gap 与钳制态 margin（BannerClamp blockGap）共用一值防漂移 */
const BODY_GAP = 10;

/**
 * Markdown prose typography for the transcript reading register (user messages
 * and assistant replies share one set, issue #3). The reading register is the
 * shared 15px / regular-weight prose scale; headings stay tighter than document
 * typesetting and never drop below the body size. Host-side override only — the
 * markdown package defaults are untouched. Decoration compares by value, so the
 * shared constant does not invalidate the block cache.
 */
const BODY_STYLES: MarkdownStyles = {
  root: { gap: BODY_GAP, fontSize: "var(--text-reading-base)", lineHeight: "1.6", fontFamily: SHEET_FONT, fontWeight: "var(--font-weight-regular)", color: token("foreground") },
  heading1: { fontSize: "var(--text-reading-lg)", lineHeight: "20px", fontWeight: "var(--font-weight-semibold)" },
  heading2: { fontSize: "var(--text-reading-base)", lineHeight: "18px", fontWeight: "var(--font-weight-medium)" },
  heading3: { fontSize: "var(--text-reading-base)", lineHeight: "18px", fontWeight: "var(--font-weight-medium)" },
  code: { color: token("code"), fontFamily: SHEET_MONO },
  codeBlockCode: { color: token("code"), fontFamily: SHEET_MONO },
  link: { color: token("brand") },
};

/**
 * 用户自己的话：整宽横幅 + vivid 左竖条——对 Pi TUI 的 `❯` 前缀有意做的
 * GUI 偏离（§4.3）。文字与助手回复走同一条 Markdown 管线（原始 HTML 关闭、
 * DOMPurify 消毒不绕过），breaks 保留用户自己敲的单换行；复制按钮仍复制
 * 原始文本（issue #3）。随消息发出的图片在文字上方按原比例缩略排开；点一张
 * 打开看图面（image-lightbox.tsx：缩放、平移、多图切换）。图片只吃内存里
 * 的 base64 data URI（不出网），也不进 Markdown/DOMPurify 管线——它本来
 * 就是受信的本地字节。
 *
 * subagent 交付（issue_7）复用同一横幅：能力同款（Markdown/复制/图片），
 * 仅左缘竖条改绿（token("up")，与名册「已交付」同色）区分来源，并在正文
 * 上方带一行轻量来源签（子代理 · 运行 id）——仅绿边看不出是哪个 subagent。
 * 批注引用是用户发送道的事实，subagent 行没有 quotes。
 *
 * 正文默认 20 行钳制（1207 issue_4，banner-clamp.tsx）：溢出才画渐隐＋
 * 图标 chip 二次展开/收起；图片/引用行在钳制区外，复制钮始终全文。
 */
function UserBanner(props: { entry: () => Entry & { kind: "user" | "subagent" } }) {
  const entry = () => props.entry();
  const subagent = () => entry().kind === "subagent";
  const images = () => (entry().images ?? []).filter((image) => imageDataUri(image));
  const quotes = () => {
    const row = entry();
    return row.kind === "user" ? (row.quotes ?? []) : [];
  };
  // 来源签：单运行给运行 id（正文标题里有代理名），批交付给运行数；旧消息无 details 只落来源词
  const sourceLabel = () => {
    const row = entry();
    const runs = row.kind === "subagent" ? (row.runs ?? []) : [];
    if (runs.length === 1) return `${t(K.session.subagentSource)} · ${runs[0]}`;
    if (runs.length > 1) return t(K.session.subagentSourceRuns, { count: runs.length });
    return t(K.session.subagentSource);
  };
  // 复制口径：带批注的复制全文（可见正文＋userselect 尾块，与线上文本同构）；
  // quotes-only 亦有可复制内容，复制钮照画（纯图片才不画）
  const copyText = () => (quotes().length > 0 ? appendUserSelectTail(entry().text, quotes()) : entry().text);
  const enlarged = useSignal<number | null>(null);
  return (
    <View
      testID={subagent() ? "subagent-message" : "user-message"}
      class="rounded-(--radius-small) bg-muted"
      accessibilityLabel={entry().text || (images().length > 0 ? t(K.session.imageAttachment) : quotes().length > 0 ? t(K.selections.historyTitle) : "")}
      style={{
        borderRadius: "var(--radius-small)",
        borderLeftWidth: 3,
        borderLeftColor: token(subagent() ? "up" : "primary"),
        paddingVertical: "var(--space-4)",
        paddingHorizontal: "var(--space-6)",
        gap: "var(--space-3)",
      }}
    >
      <If when={subagent()}>
        <Text testID="subagent-source" class="text-ui-xs leading-[16px] text-faint" style={{ fontFamily: SHEET_FONT }}>
          {sourceLabel()}
        </Text>
      </If>
      <If when={images().length > 0}>
        <View testID="user-images" class="flex flex-row flex-wrap items-start gap-1.5">
          {images().map((image, index) => (
            <ImageThumb
              key={`${image.mimeType}:${index}`}
              testID={`user-image-${index}`}
              src={imageDataUri(image)}
              label={t(K.session.imageAttachment)}
              onOpen={() => (enlarged.value = index)}
            />
          ))}
        </View>
      </If>
      <UserQuotes entry={entry} />
      <If when={!!entry().text}>
        {/* 20 行钳制（1207 issue_4）：只钳正文——图片/引用行在钳制区外，复制钮始终全文 */}
        <BannerClamp blockGap={BODY_GAP}>
          <Markdown
            markdown={entry().text}
            // 用户的话保留自己敲的换行（breaks）：单换行即换行，不做 CommonMark 的软换行折叠
            options={{ breaks: true }}
            selectable
            codeBlockScrollbar={false}
            styles={BODY_STYLES}
          />
        </BannerClamp>
      </If>
      {/* 纯图片的消息没有可复制的文字：复制按钮不画 */}
      <If when={!!entry().text || quotes().length > 0}>
        <CopyButton
          testID={subagent() ? "subagent-copy" : "user-copy"}
          flashKey={() => `${entry().kind}:${entry().id}`}
          label={t(K.session.copy)}
          text={copyText}
          offset={-2}
        />
      </If>
      <If when={enlarged.value !== null}>
        {() => (
          <ImageLightbox
            images={images()}
            index={enlarged.value ?? 0}
            onIndexChange={(index) => (enlarged.value = index)}
            onClose={() => (enlarged.value = null)}
          />
        )}
      </If>
    </View>
  );
}

/**
 * 用户横幅里的批注引用块（历史渲染惯例与图片同款：附着物在正文上方）：
 * 编号（=发送时的作用域位置）+ 引用原文 + 评论（用户自己的话，加重）。
 * 历史只读：编辑只发生在发送前（composer chip 行），历史行不再提供编辑入口。
 */
function UserQuotes(props: { entry: () => Entry & { kind: "user" | "subagent" } }) {
  const quotes = () => {
    const row = props.entry();
    return row.kind === "user" ? (row.quotes ?? []) : [];
  };
  return (
    <If when={quotes().length > 0}>
      <View testID="user-quotes" class="flex flex-col" style={{ gap: "var(--space-1)" }}>
        <Text testID="user-quotes-title" class="text-ui-xs leading-[16px] text-faint" style={{ fontFamily: SHEET_FONT }}>
          {t(K.selections.historyTitle)}
        </Text>
        {quotes().map((quote, index) => (
          <View
            key={`${index}:${quote.text.slice(0, 16)}`}
            testID={`user-quote-${index + 1}`}
            class="flex flex-row items-start rounded-(--radius-small) bg-background"
            style={{ gap: "var(--space-3)", padding: "var(--space-2) var(--space-3)" }}
          >
            <NumberBadge value={index + 1} variant={annotationVariantOf(quote.comment)} />
            <View class="flex min-w-0 flex-1 flex-col" style={{ gap: "var(--space-1)" }}>
              <Text
                numberOfLines={3}
                class="break-words whitespace-pre-wrap text-ui-xs leading-[16px]"
                style={{ fontFamily: SHEET_FONT, color: quote.comment ? token("muted-foreground") : token("foreground") }}
                tooltip={quote.text}
              >
                {quote.text}
              </Text>
              {quote.comment ? (
                <Text
                  numberOfLines={4}
                  class="break-words whitespace-pre-wrap text-ui-xs leading-[16px] font-medium text-foreground"
                  style={{ fontFamily: SHEET_FONT }}
                >
                  {quote.comment}
                </Text>
              ) : null}
            </View>
          </View>
        ))}
      </View>
    </If>
  );
}

/**
 * 用户横幅里的一张缩略图。按下先聚焦自己：看图面关闭时 Dialog 把焦点还原到
 * 打开它的元素——就是这张缩略图（键盘用户不会掉到文档开头）。
 */
function ImageThumb(props: { testID: string; src: string; label: string; onOpen: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  return (
    <View
      ref={ref}
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.label}
      class="overflow-hidden rounded-(--radius-small) border border-line bg-background hover:opacity-80 active:opacity-70"
      style={{ maxWidth: 240, maxHeight: 180 }}
      onPress={() => {
        ref.current?.focus();
        props.onOpen();
      }}
    >
      <img
        src={props.src}
        alt={props.label}
        style={{ display: "block", maxWidth: 240, maxHeight: 180, objectFit: "contain" }}
      />
    </View>
  );
}

// --- assistant --------------------------------------------------------------

/**
 * 单条助手文本的渲染上限（字符数）。Pi 上游 #12416：一个超大段落把终端界面
 * 的内存吃到 2.4 GB——Markdown 管线再快也扛不住单条百万字的解析与布局，
 * 超限只渲染开头，「显示全部」按条目 id 展开。
 */
const ASSISTANT_TEXT_CAP = 100_000;

/** 「显示全部」的开合位，按条目 id（开合状态的约定：状态活在
 * 模块表里，不活在会被窗口化回收的行里） */
const expanded = signal<Record<string, boolean>>({});

function showAll(id: string): void {
  expanded.value = { ...expanded.value, [id]: true };
}

/** The reply: its folded thinking, then the Markdown answer. */
function AssistantRow(props: {
  entry: () => Entry & { kind: "assistant" };
  streaming: () => boolean;
}) {
  const entry = () => props.entry();
  const settled = () => !!entry().pi?.settled;
  const full = () => entryText(entry());
  const capped = () => !expanded.value[entry().id] && full().length > ASSISTANT_TEXT_CAP;
  const text = () => (capped() ? full().slice(0, ASSISTANT_TEXT_CAP) : full());
  return (
    <View testID="assistant-markdown" style={{ gap: "var(--space-4)", userSelect: "text" }}>
      <ThinkingBlock entry={entry} streaming={props.streaming} />
      <If when={!!text()}>
        <Markdown
          markdown={text()}
          options={{ streaming: props.streaming() && !settled() }}
          selectable
          codeBlockScrollbar={false}
          streamingCaret={props.streaming() && !settled() ? <Caret /> : undefined}
          styles={BODY_STYLES}
        />
      </If>
      <If when={capped()}>
        <View testID="entry-capped" class="items-start" style={{ gap: "var(--space-2)" }}>
          <Text class="text-ui-xs text-faint" style={{ fontFamily: SHEET_FONT }}>
            {t(K.session.entryClipNote, { count: full().length })}
          </Text>
          <View
            role="button"
            testID="entry-show-all"
            accessibilityLabel={t(K.session.entryShowAll)}
            class="h-6 items-center justify-center rounded-(--radius-control) border border-line px-3 hover:bg-hover active:opacity-70"
            onPress={() => showAll(entry().id)}
          >
            <Text class="text-ui-xs text-foreground" style={{ fontFamily: SHEET_FONT }}>
              {t(K.session.entryShowAll)}
            </Text>
          </View>
        </View>
      </If>
      {/* Error row shares the body reading register (reading-base/regular); only
          the color turns red. The icon centers in its 18px line box ((18-10)/2=4). */}
      <If when={!!entry().pi?.error}>
        {() => (
          <View testID="entry-error" class="flex-row items-start gap-1.5 self-start">
            <View style={{ paddingTop: "var(--space-2)" }}>
              <Glyph name="alert" size={10} tint={token("destructive")} />
            </View>
            <Text class="text-reading-base leading-[18px] text-destructive" style={{ fontFamily: SHEET_FONT, fontWeight: "var(--font-weight-regular)", flex: 1 }}>
              {entry().pi!.error}
            </Text>
          </View>
        )}
      </If>
      <If when={settled() && !!full()}>
        <CopyButton
          testID="entry-copy"
          flashKey={() => entry().id}
          label={t(K.session.copy)}
          text={() => full()}
          offset={-4}
        />
      </If>
    </View>
  );
}

// --- note -------------------------------------------------------------------

/** 转录活得比它久的状态的一行安静话（§4.6）。压缩摘要（source: "compaction"）
 * 在 note 泳道内带来源标识（issue_10）：archive 图标 + 「压缩摘要」标签，
 * 与通知一眼可分；普通通知的 branch 图标现状不变，不新造泳道 */
function NoteRow(props: { entry: () => Entry & { kind: "note" } }) {
  const compaction = () => props.entry().source === "compaction";
  return (
    <View testID="session-note" class="flex-row items-center gap-1.5 self-start px-0.5" style={{ userSelect: "text" }}>
      <Glyph name={compaction() ? "archive" : "branch"} size={10} tint={token("faint")} />
      <If when={compaction()}>
        <Text
          testID="note-compaction-label"
          class="text-ui-xs text-muted-foreground"
          style={{ fontFamily: SHEET_FONT, fontWeight: 500 }}
        >
          {t(K.session.compactionLabel)}
        </Text>
      </If>
      <Text class="text-ui-xs text-faint" style={{ fontFamily: SHEET_FONT }}>
        {props.entry().text}
      </Text>
    </View>
  );
}

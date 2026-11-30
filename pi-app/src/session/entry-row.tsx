/**
 *  entry-row.tsx 的移植（issue #20 §4）：用户的话是带 vivid 左竖条的
 * 整宽横幅，回复是思考折叠在其上的 Markdown，工具调用是带底纹的文本块，通知
 * 是一行 faint。列表按条目 id 键控行；流式草稿是末行、带光标。
 *
 * 本线的增补（坑清单 docs/pi-harness-pitfalls.md §2「超大会话内容」，Pi 上游
 * #12416 的先例）：单条助手文本超过上限时只渲染开头、给「显示全部」的展开。
 */
import { useSignal } from "@preact/signals-react";
import { signal } from "@preact/signals-core";
import { If, Text, View } from "../ui/nsh";
import { Glyph, reduceMotion, shadowDialog } from "../ui/glyphs";
import { SHEET_FONT, SHEET_MONO } from "../ui/fonts";
import { K, t } from "../ui/i18n";
import { token } from "../ui/tokens";
import { Dialog } from "../ui/dialog";
import { Markdown } from "../markdown";
import { entryText, type Entry } from "../store/transcript";
import { imageDataUri } from "./attachments";
import { CopyButton } from "./copy-button";
import { ThinkingBlock } from "./thinking-block";
import { ToolBlock } from "./tool-block";
import { useReactive } from "../ui/reactive";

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
        borderRadius: 2,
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
 * 一条转录行（issue #20 §4）。`streaming` 标记本轮还在写的尾行。List 的行
 * 会在条目间回收（窗口化重挂），行的种类是响应式的 `If` 分支，绝不在组件体
 * 里对种类做一次性快照。
 */
export function EntryRow(props: { entry: () => Entry; streaming: () => boolean }) {
  useReactive();
  const entry = () => props.entry();
  return (
    <>
      <If when={entry().kind === "user"}>
        <UserBanner entry={entry as () => Entry & { kind: "user" }} />
      </If>
      <If when={entry().kind === "tool"}>
        <ToolBlock entry={entry as () => Entry & { kind: "tool" }} />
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

/**
 * 用户自己的话：整宽横幅 + vivid 左竖条——对 Pi TUI 的 `❯` 前缀有意做的
 * GUI 偏离（§4.3）。随消息发出的图片在文字上方按原比例缩略排开；点一张
 * 用现有的 Dialog 原语放大。图片只吃内存里的 base64 data URI（不出网），
 * 也不进 Markdown/DOMPurify 管线——它本来就是受信的本地字节。
 */
function UserBanner(props: { entry: () => Entry & { kind: "user" } }) {
  const entry = () => props.entry();
  const images = () => (entry().images ?? []).filter((image) => imageDataUri(image));
  const enlarged = useSignal<number | null>(null);
  const enlargedImage = () => {
    const index = enlarged.value;
    return index === null ? undefined : images()[index];
  };
  return (
    <View
      testID="user-message"
      class="rounded-md bg-muted"
      accessibilityLabel={entry().text || (images().length > 0 ? t(K.session.imageAttachment) : "")}
      style={{
        borderRadius: 6,
        borderLeftWidth: 3,
        borderLeftColor: token("primary"),
        paddingVertical: 8,
        paddingHorizontal: 12,
        gap: 6,
      }}
    >
      <If when={images().length > 0}>
        <View testID="user-images" class="flex flex-row flex-wrap items-start gap-1.5">
          {images().map((image, index) => (
            <View
              key={`${image.mimeType}:${index}`}
              role="button"
              testID={`user-image-${index}`}
              accessibilityLabel={t(K.session.imageAttachment)}
              tooltip={t(K.session.imageAttachment)}
              class="overflow-hidden rounded-md border border-line bg-background"
              style={{ maxWidth: 240, maxHeight: 180 }}
              onPress={() => (enlarged.value = index)}
            >
              <img
                // 固定键：数据变了才换节点；行回收/重排不丢加载
                src={imageDataUri(image)}
                alt={t(K.session.imageAttachment)}
                style={{ display: "block", maxWidth: 240, maxHeight: 180, objectFit: "contain" }}
              />
            </View>
          ))}
        </View>
      </If>
      <If when={!!entry().text}>
        <Text
          class="text-[13px] leading-[18px] text-foreground"
          style={{ fontFamily: SHEET_FONT, fontWeight: 300, userSelect: "text" }}
        >
          {entry().text}
        </Text>
      </If>
      {/* 纯图片的消息没有可复制的文字：复制按钮不画 */}
      <If when={!!entry().text}>
        <CopyButton
          testID="user-copy"
          flashKey={() => `user:${entry().id}`}
          label={t(K.session.copy)}
          text={() => entryText(entry())}
          offset={-2}
        />
      </If>
      <If when={!!enlargedImage()}>
        {() => (
          <Dialog
            testID="image-lightbox"
            open
            animation="fade"
            class="relative m-auto rounded-xl border border-border bg-card p-2"
            style={{ boxShadow: shadowDialog() }}
            backdropClass="bg-scrim"
            accessibilityLabel={t(K.session.imageAttachment)}
            onCancel={() => (enlarged.value = null)}
          >
            <img
              src={imageDataUri(enlargedImage()!)}
              alt={t(K.session.imageAttachment)}
              style={{ display: "block", maxWidth: "calc(90vw - 16px)", maxHeight: "calc(90vh - 16px)", objectFit: "contain" }}
            />
            <View
              role="button"
              testID="image-lightbox-close"
              accessibilityLabel={t(K.session.imageClose)}
              class="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full border border-line bg-popover hover:bg-hover active:opacity-70"
              onPress={() => (enlarged.value = null)}
            >
              <Glyph name="close" size={10} tint={token("muted-foreground")} />
            </View>
          </Dialog>
        )}
      </If>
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

/** 「显示全部」的开合位，按条目 id（与  的开合状态同一约定：状态活在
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
    <View testID="assistant-markdown" style={{ gap: 8, userSelect: "text" }}>
      <ThinkingBlock entry={entry} streaming={props.streaming} />
      <If when={!!text()}>
        <Markdown
          markdown={text()}
          options={{ streaming: props.streaming() && !settled() }}
          selectable
          codeBlockScrollbar={false}
          streamingCaret={props.streaming() && !settled() ? <Caret /> : undefined}
          styles={{
            // Pi TUI 的终端字号：13/18，标题比文档排法更紧
            root: { gap: 10, fontSize: 13, lineHeight: "18px", fontFamily: SHEET_FONT, fontWeight: 300, color: token("foreground") },
            heading1: { fontSize: 17, lineHeight: "22px" },
            heading2: { fontSize: 15, lineHeight: "20px" },
            heading3: { fontSize: 13, lineHeight: "18px" },
            code: { color: token("code"), fontFamily: SHEET_MONO },
            codeBlockCode: { color: token("code"), fontFamily: SHEET_MONO },
            link: { color: token("brand") },
          }}
        />
      </If>
      <If when={capped()}>
        <View testID="entry-capped" class="items-start" style={{ gap: 4 }}>
          <Text class="text-[11px] text-faint" style={{ fontFamily: SHEET_FONT }}>
            {t(K.session.entryClipNote, { count: full().length })}
          </Text>
          <View
            role="button"
            testID="entry-show-all"
            accessibilityLabel={t(K.session.entryShowAll)}
            class="h-6 items-center justify-center rounded-lg border border-line px-3 hover:bg-hover active:opacity-70"
            onPress={() => showAll(entry().id)}
          >
            <Text class="text-[11.5px] text-foreground" style={{ fontFamily: SHEET_FONT }}>
              {t(K.session.entryShowAll)}
            </Text>
          </View>
        </View>
      </If>
      <If when={!!entry().pi?.error}>
        {() => (
          <View testID="entry-error" class="flex-row items-start gap-1.5 self-start">
            <View style={{ paddingTop: 2 }}>
              <Glyph name="alert" size={10} tint={token("destructive")} />
            </View>
            <Text class="text-[11px] leading-[16px] text-destructive" style={{ fontFamily: SHEET_FONT, flex: 1 }}>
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

/** 转录活得比它久的状态的一行安静话（§4.6） */
function NoteRow(props: { entry: () => Entry & { kind: "note" } }) {
  return (
    <View testID="session-note" class="flex-row items-center gap-1.5 self-start px-0.5" style={{ userSelect: "text" }}>
      <Glyph name="branch" size={10} tint={token("faint")} />
      <Text class="text-[11px] text-faint" style={{ fontFamily: SHEET_FONT }}>
        {props.entry().text}
      </Text>
    </View>
  );
}

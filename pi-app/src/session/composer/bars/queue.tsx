/**
 * 暂存停靠（运行中发送三态的客户端队列）：composer 上方的一摞暂存消息。
 * 统一折叠节（section.tsx 外壳）——排队消息的语法就是目标语法，这里只换壳。
 *
 * 摘要行「N 条暂存（引导 M）」+ 展开三角 + 清空；手动停止后带「已暂停」徽标
 * （条目保留、不自动投递）。展开后每条一行：队首圆点 accent、文本（单行省略、
 * hover 挂全文、点击移回主输入框编辑）、引导开关（排队↔引导双向转换）、编辑、
 * 立即发送、移除。
 *
 * 数据与动作都在 store/sessions 的暂存层：排队条目纯客户端、turn 落定自动投递；
 * 引导条目入队即进后端注入道，转换/删除/编辑经 zu:queue 扩展重建后端队列。
 * 开合走 store/composer 的 openSection 单值（风琴：开一个自然关其他）；
 * 入列回执由 sessions.ts 的 queue/steer 道同一笔写入置 queue。编辑移回是
 * store→store（appendComposerDraft），不再经组件 ref。
 */
import { useReactive } from "../../../ui/reactive";
import { If, Text, View } from "../../../ui/nsh";
import { Glyph, motionStyle, type GlyphName } from "../../../ui/glyphs";
import { token } from "../../../ui/tokens";
import { K, t } from "../../../ui/i18n";
import {
  clearStaging,
  removeEntry,
  sendEntryNow,
  stagingFor,
  takeEntryForEdit,
  toggleEntrySteer,
} from "../../../store/sessions";
import { appendComposerDraft, composerFor, setOpenSection } from "../../../store/composer";
import { imageDataUri } from "../../attachments";
import { Section } from "../section";

/** 停靠区条目的一枚图标动作（纯图标＋tooltip，引导开启时 accent 高亮）。 */
function DockButton(props: {
  testID: string;
  label: string;
  glyph: GlyphName;
  accent?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const disabled = props.disabled ?? false;
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.label}
      disabled={disabled}
      class={`h-5 w-5 items-center justify-center rounded-(--radius-small) focus-visible:bg-accent ${disabled ? "opacity-30" : props.accent ? "bg-accent hover:bg-accent/80 active:opacity-70" : "hover:bg-hover active:opacity-70"}`}
      style={{ ...motionStyle("fast") }}
      onPress={() => {
        if (!disabled) props.onPress();
      }}
    >
      <Glyph name={props.glyph} size={12} tint={props.accent ? token("brand") : token("muted-foreground")} />
    </View>
  );
}

export function QueueSection(props: { sessionId: string; bodyMax?: number }) {
  useReactive();
  const state = stagingFor(props.sessionId);
  if (state.entries.length === 0) return null;
  const open = composerFor(props.sessionId).openSection === "queue";
  const steerCount = state.entries.filter((entry) => entry.steer).length;
  const title =
    t(K.session.staging, { count: state.entries.length }) +
    (steerCount > 0 ? ` · ${t(K.session.steer)} ${steerCount}` : "");
  // 编辑移回：store→store（原 onEdit ref 链已删）——取走条目、追加草稿、回挂图片
  const edit = (entryId: string) => {
    const taken = takeEntryForEdit(entryId);
    if (taken) appendComposerDraft(props.sessionId, taken.text, taken.images);
  };
  return (
    <Section
      testID="session-staging"
      summaryTestID="session-staging-summary"
      summaryLabel={title}
      bodyMax={props.bodyMax}
      open={open}
      onToggle={() => setOpenSection(props.sessionId, open ? null : "queue")}
      title={
        <Text class="min-w-0 flex-1 text-ui-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
          {title}
        </Text>
      }
      actions={
        <>
          <If when={state.paused}>
            <Text testID="session-staging-paused" class="rounded-(--radius-full) border border-warn px-1.5 text-ui-2xs text-warn">
              {t(K.session.stagingPaused)}
            </Text>
          </If>
          <View
            role="button"
            testID="session-staging-clear"
            accessibilityLabel={t(K.session.stagingClear)}
            tooltip={t(K.session.stagingClear)}
            class="h-5 flex-row items-center rounded-(--radius-small) px-1.5 hover:bg-hover active:opacity-70"
            onPress={() => clearStaging()}
          >
            <Text class="text-ui-2xs text-muted-foreground">{t(K.session.stagingClear)}</Text>
          </View>
        </>
      }
      body={state.entries.map((entry, index) => (
        <View
          key={entry.id}
          testID={`session-staging-entry-${entry.id}`}
          class={`flex-row items-start gap-2 px-2.5 py-2 ${index > 0 ? "border-t border-line" : ""}`}
        >
          {/* 队首圆点 accent，其余 faint */}
          <View
            accessibilityLabel={index === 0 ? t(K.session.stagingNext) : t(K.session.stagingQueued)}
            tooltip={index === 0 ? t(K.session.stagingNext) : t(K.session.stagingQueued)}
            class="rounded-(--radius-full)"
            style={{ width: 7, height: 7, marginTop: 5, background: index === 0 ? token("brand") : token("faint"), flex: "none" }}
          />
          <View
            role="button"
            testID={`session-staging-text-${entry.id}`}
            tooltip={entry.text || undefined}
            accessibilityLabel={t(K.session.stagingEdit)}
            class="min-w-0 flex-1 hover:underline active:opacity-70"
            style={{ cursor: "text" }}
            onPress={() => edit(entry.id)}
          >
            {/* 单行省略（clamp=1）：换行折叠为空格观感、截断随容器宽度自适应，
                长消息不撑高停靠区；全文走 tooltip 与点击编辑道，不预处理文本 */}
            {entry.text ? (
              <Text numberOfLines={1} class="text-ui-sm text-foreground" style={{ wordBreak: "break-word" }}>
                {entry.text}
              </Text>
            ) : null}
            {/* 图片指示：纯图片条目不再是空白行；文本＋图片则缩略图接在文本下 */}
            {entry.images.length > 0 ? (
              <View
                testID={`session-staging-images-${entry.id}`}
                class="flex-row flex-wrap gap-1"
                style={{ marginTop: entry.text ? 4 : 0 }}
              >
                {entry.images.map((image, imageIndex) => (
                  <img
                    key={imageIndex}
                    src={imageDataUri(image)}
                    alt={t(K.session.imageAttachment)}
                    className="border border-line"
                    style={{ width: 32, height: 32, objectFit: "cover", borderRadius: "var(--radius-small)", display: "block" }}
                  />
                ))}
              </View>
            ) : null}
            {/* 批注指示：quotes-only 条目不再是空白行；冻结的批注随条目只读展示 */}
            {entry.quotes?.length ? (
              <View
                testID={`session-staging-quotes-${entry.id}`}
                class="flex flex-col"
                style={{ gap: "var(--space-1)", marginTop: entry.text || entry.images.length > 0 ? 4 : 0 }}
              >
                {entry.quotes.map((quote, quoteIndex) => (
                  <Text
                    key={quoteIndex}
                    numberOfLines={2}
                    class="break-words whitespace-pre-wrap text-ui-xs leading-[15px] text-muted-foreground"
                    tooltip={quote.comment ? `${quote.text}\n${quote.comment}` : quote.text}
                  >
                    {`「${quote.text}」${quote.comment ? ` ${quote.comment}` : ""}`}
                  </Text>
                ))}
              </View>
            ) : null}
          </View>
          <View class="flex-row items-center gap-1" style={{ flex: "none" }}>
            <DockButton
              testID={`session-staging-steer-${entry.id}`}
              label={t(K.session.steer)}
              glyph="steer"
              accent={entry.steer}
              disabled={!entry.text.trim() && !(entry.quotes?.length ?? 0)}
              onPress={() => toggleEntrySteer(entry.id)}
            />
            <DockButton testID={`session-staging-edit-${entry.id}`} label={t(K.session.stagingEdit)} glyph="pencil" onPress={() => edit(entry.id)} />
            <DockButton testID={`session-staging-now-${entry.id}`} label={t(K.session.stagingSendNow)} glyph="bolt" onPress={() => sendEntryNow(entry.id)} />
            <View
              role="button"
              testID={`session-staging-remove-${entry.id}`}
              accessibilityLabel={t(K.session.stagingRemove)}
              tooltip={t(K.session.stagingRemove)}
              class="h-5 w-5 items-center justify-center rounded-(--radius-small) hover:bg-hover active:opacity-70"
              onPress={() => removeEntry(entry.id)}
            >
              <Glyph name="close" size={9} tint={token("muted-foreground")} />
            </View>
          </View>
        </View>
      ))}
    />
  );
}

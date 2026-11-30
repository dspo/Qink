/**
 * 暂存停靠（运行中发送三态的客户端队列）：composer 上方的一摞暂存消息。
 *
 * 摘要行「N 条暂存（引导 M）」+ 展开三角 + 清空；手动停止后带「已暂停」徽标
 * （条目保留、不自动投递）。展开后每条一行：队首圆点 accent、文本（点击移回
 * 主输入框编辑）、引导开关（排队↔引导双向转换）、编辑、立即发送、移除。
 *
 * 数据与动作都在 store/sessions 的暂存层：排队条目纯客户端、turn 落定自动投递；
 * 引导条目入队即进后端注入道，转换/删除/编辑经 zu:queue 扩展重建后端队列。
 */
import { useReactive } from "../ui/reactive";
import { If, Text, View } from "../ui/nsh";
import { Glyph, motionStyle, type GlyphName } from "../ui/glyphs";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import {
  clearStaging,
  removeEntry,
  sendEntryNow,
  setStagingExpanded,
  stagingFor,
  takeEntryForEdit,
  toggleEntrySteer,
} from "../store/sessions";
import type { RpcImageContent } from "@steer/pi-contracts";
import { imageDataUri } from "./attachments";

/** 一枚停靠区的小动作按钮（chip 尺度，描边安静） */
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
      class={`h-5 w-5 items-center justify-center rounded focus-visible:bg-accent ${disabled ? "opacity-30" : props.accent ? "bg-accent" : "hover:bg-hover active:opacity-70"}`}
      style={{ ...motionStyle("fast") }}
      onPress={() => {
        if (!disabled) props.onPress();
      }}
    >
      <Glyph name={props.glyph} size={12} tint={props.accent ? token("brand") : token("muted-foreground")} />
    </View>
  );
}

export function QueueDock(props: {
  sessionId: string;
  /** 编辑移回：把取走的文本与图片交回 composer（chat-view 经 ref 转交） */
  onEdit: (text: string, images: RpcImageContent[]) => void;
}) {
  useReactive();
  const state = stagingFor(props.sessionId);
  if (state.entries.length === 0) return null;
  const steerCount = state.entries.filter((entry) => entry.steer).length;
  const title =
    t(K.session.staging, { count: state.entries.length }) +
    (steerCount > 0 ? ` · ${t(K.session.steer)} ${steerCount}` : "");
  const edit = (entryId: string) => {
    const taken = takeEntryForEdit(entryId);
    if (taken) props.onEdit(taken.text, taken.images);
  };
  return (
    <View
      testID="session-staging"
      class="overflow-hidden rounded-[10px] border border-line"
      style={{ background: token("raised"), width: "100%", maxWidth: 820, alignSelf: "center" }}
    >
      {/* 摘要行：展开三角 + 标题 + 暂停徽标 + 清空 */}
      <View
        role="button"
        testID="session-staging-summary"
        class="flex-row items-center gap-1.5 px-2.5 py-1.5 hover:bg-hover"
        style={{ ...motionStyle("fast") }}
        onPress={() => setStagingExpanded(!state.expanded)}
      >
        <View style={{ transform: state.expanded ? "rotate(90deg)" : "none", ...motionStyle("fast") }}>
          <Glyph name="caret-right" size={9} tint={token("faint")} />
        </View>
        <Text class="flex-1 text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {title}
        </Text>
        <If when={state.paused}>
          <Text testID="session-staging-paused" class="rounded-full border border-warn px-1.5 text-[10px] text-warn">
            {t(K.session.stagingPaused)}
          </Text>
        </If>
        <View
          role="button"
          testID="session-staging-clear"
          accessibilityLabel={t(K.session.stagingClear)}
          tooltip={t(K.session.stagingClear)}
          class="h-5 flex-row items-center rounded px-1.5 hover:bg-hover active:opacity-70"
          onPress={() => clearStaging()}
        >
          <Text class="text-[10px] text-muted-foreground">{t(K.session.stagingClear)}</Text>
        </View>
      </View>
      {/* 条目列表（展开时） */}
      <If when={state.expanded}>
        <View class="flex-col border-t border-line" style={{ maxHeight: 240, overflowY: "auto" }}>
          {state.entries.map((entry, index) => (
            <View
              key={entry.id}
              testID={`session-staging-entry-${entry.id}`}
              class={`flex-row items-start gap-2 px-2.5 py-2 ${index > 0 ? "border-t border-line" : ""}`}
            >
              {/* 队首圆点 accent，其余 faint */}
              <View
                accessibilityLabel={index === 0 ? t(K.session.stagingNext) : t(K.session.stagingQueued)}
                tooltip={index === 0 ? t(K.session.stagingNext) : t(K.session.stagingQueued)}
                class="rounded-full"
                style={{ width: 7, height: 7, marginTop: 5, background: index === 0 ? token("brand") : token("faint"), flex: "none" }}
              />
              <View
                role="button"
                testID={`session-staging-text-${entry.id}`}
                tooltip={t(K.session.stagingEdit)}
                class="min-w-0 flex-1 hover:underline"
                style={{ cursor: "text" }}
                onPress={() => edit(entry.id)}
              >
                {entry.text ? (
                  <Text class="text-[12px] text-foreground" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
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
                        style={{ width: 32, height: 32, objectFit: "cover", borderRadius: 4, display: "block" }}
                      />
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
                  disabled={!entry.text.trim()}
                  onPress={() => toggleEntrySteer(entry.id)}
                />
                <DockButton testID={`session-staging-edit-${entry.id}`} label={t(K.session.stagingEdit)} glyph="pencil" onPress={() => edit(entry.id)} />
                <DockButton testID={`session-staging-now-${entry.id}`} label={t(K.session.stagingSendNow)} glyph="bolt" onPress={() => sendEntryNow(entry.id)} />
                <View
                  role="button"
                  testID={`session-staging-remove-${entry.id}`}
                  accessibilityLabel={t(K.session.stagingRemove)}
                  tooltip={t(K.session.stagingRemove)}
                  class="h-5 w-5 items-center justify-center rounded hover:bg-hover active:opacity-70"
                  onPress={() => removeEntry(entry.id)}
                >
                  <Glyph name="close" size={9} tint={token("muted-foreground")} />
                </View>
              </View>
            </View>
          ))}
        </View>
      </If>
    </View>
  );
}

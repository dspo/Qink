/**
 * ask_user_question 的问题卡（ ask.tsx 的移植，issue 见 plan）。
 *
 * 归属输入道（composer/input.tsx 发丝线之下）：ask 阻塞模型等用户回答，
 * 不是 bar、不折叠。一条卡 =
 * 一次工具调用：1–4 道题按页显示一道（`1/n` 进度），单选画圆、多选画方框，
 * 再次点击取消选择。每题一个自定义输入框，带「先聊聊这个」开关：默认输入
 * 的文字是答案，开关打开后是讨论笔记。
 *
 * 每道题都可留空：Submit 发送已选/打字/空答案（后端把空答案渲染成
 * "(no answer)"）；所选与打字补充并存，discuss 会带上倾向的选项。答案经
 * store 的 answerAsk 走 `_zu/ask/answer`；卡片不在这里撤下——后端写收据
 * 条目，收据经 entry_appended 回来才退休（活答案与迟答案同一凭据）。
 * Skip 取消整张卡，后端告诉模型「没有答案，继续」。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { If, Text, View } from "../../ui/nsh";
import { Input } from "../../ui/input";
import { Glyph, motionStyle } from "../../ui/glyphs";
import { token } from "../../ui/tokens";
import { K, t } from "../../ui/i18n";
import { useReactive } from "../../ui/reactive";
import { answerAsk, viewFor, type PendingAsk } from "../../store/sessions";
import type { AskAnswer, AskQuestion, AskResponse } from "@steer/pi-contracts";

function pendingFor(sessionId: string): PendingAsk | undefined {
  return viewFor(sessionId)?.pendingAsks[0];
}

/** 每题的草稿：按题号索引，翻页回来不丢 */
type Drafts<T> = Record<number, T>;

export function AskCard(props: { sessionId: string }) {
  useReactive();
  const pending = () => pendingFor(props.sessionId);
  const questions = () => pending()?.questions ?? [];
  const total = () => questions().length;
  const page = useSignal(0);
  // 卡片换了提问就从第一页、空草稿开始：supersede / 收据让卡片原地换内容时，
  // 上一轮的打字与选择不能漏进下一张卡
  const index = () => Math.min(page.value, Math.max(0, total() - 1));
  const question = (): AskQuestion | undefined => questions()[index()];

  const picked = useSignal<Drafts<number[]>>({});
  const text = useSignal<Drafts<string>>({});
  const discuss = useSignal<Drafts<boolean>>({});
  const pickedFor = (qi: number) => picked.value[qi] ?? [];
  const typedFor = (qi: number) => text.value[qi] ?? "";
  const discussing = (qi: number) => discuss.value[qi] === true;

  const shownId = useSignal<string | null>(null);
  useSignalEffect(() => {
    const id = pending()?.toolCallId ?? null;
    if (shownId.value === id) return;
    shownId.value = id;
    page.value = 0;
    picked.value = {};
    text.value = {};
    discuss.value = {};
  });

  const setPicked = (qi: number, next: number[]) => {
    picked.value = { ...picked.value, [qi]: next };
  };

  const toggleOption = (optionIndex: number) => {
    const qi = index();
    const current = pickedFor(qi);
    const next = current.includes(optionIndex)
      ? current.filter((i) => i !== optionIndex)
      : question()?.multiSelect
        ? [...current, optionIndex]
        : [optionIndex];
    // 单选与多选都能再点取消：选中不是不可撤销的
    setPicked(qi, next);
  };

  const toggleDiscuss = () => {
    const qi = index();
    discuss.value = { ...discuss.value, [qi]: !discussing(qi) };
  };

  const setText = (qi: number, value: string) => {
    text.value = { ...text.value, [qi]: value };
  };

  const answerFor = (qi: number): AskAnswer => {
    const notes = typedFor(qi).trim();
    const options = questions()[qi]?.options ?? [];
    const labels = pickedFor(qi)
      .map((i) => options[i]?.label)
      .filter((label): label is string => !!label);
    // 开关是模式而非文本种类：开着就是 discuss，即使笔记还空着
    if (discussing(qi)) return labels.length > 0 ? { kind: "discuss", notes, labels } : { kind: "discuss", notes };
    if (notes.length === 0) return { kind: "option", labels };
    // 选择了选项又打了字：两者一起送，打字是补充而不是替换
    return labels.length > 0 ? { kind: "option", labels, text: notes } : { kind: "custom", text: notes };
  };

  const submit = () => {
    const entry = pending();
    if (!entry || total() === 0) return;
    const answers = questions().map((_, qi) => answerFor(qi));
    void answerAsk(props.sessionId, entry.toolCallId, { action: "accept", answers } satisfies AskResponse);
  };

  const skip = () => {
    const entry = pending();
    if (!entry) return;
    void answerAsk(props.sessionId, entry.toolCallId, { action: "cancel" } satisfies AskResponse);
  };

  const back = () => {
    if (index() > 0) page.value = index() - 1;
  };

  const next = () => {
    if (index() + 1 < total()) page.value = index() + 1;
  };

  return (
    <If when={!!pending()}>
      <View
        testID="ask-card"
        class="rounded-xl border border-line bg-card"
        style={{ gap: 8, paddingHorizontal: 12, paddingVertical: 10, ...motionStyle("fast") }}
      >
        <View class="flex-row items-center gap-2">
          <Glyph name="chat" size={12} tint={token("brand")} />
          <Text class="text-[11.5px] font-semibold text-foreground">{question()?.header}</Text>
          <View style={{ flex: 1 }} />
          <If when={total() > 1}>
            <Text testID="ask-progress" class="text-[10.5px] text-faint">
              {t(K.ask.progress, { current: index() + 1, total: total() })}
            </Text>
          </If>
        </View>
        <Text class="text-[12px] text-foreground" numberOfLines={3}>
          {question()?.question}
        </Text>
        <View style={{ gap: 4, maxHeight: 240, overflowY: "auto" }}>
          {(question()?.options ?? []).map((option, optionIndex) => {
            const selected = pickedFor(index()).includes(optionIndex);
            const multi = question()?.multiSelect === true;
            return (
              <View
                key={`${index()}:${optionIndex}`}
                role="button"
                testID={`ask-option-${optionIndex}`}
                accessibilityLabel={option.label}
                accessibilityState={{ checked: selected }}
                class={
                  selected
                    ? "flex-row items-start gap-2 rounded-lg border border-brand bg-hover px-2 py-1.5 focus-visible:bg-accent active:opacity-80"
                    : "flex-row items-start gap-2 rounded-lg border border-line px-2 py-1.5 hover:bg-hover focus-visible:bg-accent active:opacity-70"
                }
                onPress={() => toggleOption(optionIndex)}
              >
                <View
                  class={
                    (multi
                      ? "mt-0.5 h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm"
                      : "mt-0.5 h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full") +
                    (selected ? " bg-brand" : " border border-line")
                  }
                >
                  <If when={selected && multi}>
                    <Glyph name="check" size={10} tint={token("primary-foreground")} />
                  </If>
                  <If when={selected && !multi}>
                    <View class="h-1.5 w-1.5 rounded-full bg-primary-foreground" />
                  </If>
                </View>
                <View style={{ gap: 1, flex: 1 }}>
                  <Text class="text-[12px] font-medium text-foreground">{option.label}</Text>
                  <If when={option.description.length > 0}>
                    <Text class="text-[11px] text-muted-foreground" numberOfLines={2}>
                      {option.description}
                    </Text>
                  </If>
                  <If when={!!option.recommendedReason}>
                    <Text class="text-[10.5px] text-faint">
                      {t(K.ask.recommended, { reason: option.recommendedReason ?? "" })}
                    </Text>
                  </If>
                </View>
              </View>
            );
          })}
        </View>
        <View class="flex-row items-center gap-2">
          <View style={{ flex: 1, minWidth: 0 }}>
            <Input
              testID="ask-other"
              value={typedFor(index())}
              onChange={({ value }) => setText(index(), value)}
              placeholder={discussing(index()) ? t(K.ask.discussPlaceholder) : t(K.ask.other)}
              style={{
                minHeight: 28,
                paddingHorizontal: 8,
                paddingVertical: 4,
                fontSize: 12,
                color: token("foreground"),
                placeholderColor: token("faint"),
                caretColor: token("primary"),
                borderWidth: 1,
                borderColor: token("border"),
                borderRadius: 8,
                backgroundColor: token("background"),
              }}
            />
          </View>
          <View
            role="button"
            testID="ask-discuss-toggle"
            accessibilityLabel={t(K.ask.discuss)}
            accessibilityState={{ checked: discussing(index()) }}
            class={
              discussing(index())
                ? "h-7 items-center justify-center rounded-lg border border-brand bg-hover px-2.5 focus-visible:bg-accent active:opacity-80"
                : "h-7 items-center justify-center rounded-lg border border-line px-2.5 hover:bg-hover focus-visible:bg-accent active:opacity-70"
            }
            onPress={toggleDiscuss}
          >
            <Text class={discussing(index()) ? "text-[11px] font-medium text-brand" : "text-[11px] font-medium text-muted-foreground"}>
              {t(K.ask.discuss)}
            </Text>
          </View>
        </View>
        <View class="flex-row items-center gap-2">
          <If when={total() > 1}>
            <View class="flex-row items-center gap-2">
              <CardButton testID="ask-back" label={t(K.ask.back)} disabled={index() === 0} onPress={back} />
              <CardButton testID="ask-next" label={t(K.ask.next)} disabled={index() + 1 >= total()} onPress={next} />
            </View>
          </If>
          <View style={{ flex: 1 }} />
          <CardButton testID="ask-cancel" label={t(K.ask.cancel)} onPress={skip} />
          <CardButton testID="ask-submit" label={t(K.ask.submit)} primary onPress={submit} />
        </View>
      </View>
    </If>
  );
}

function CardButton(props: { testID: string; label: string; primary?: boolean; disabled?: boolean; onPress: () => void }) {
  // View 的 disabled 落在 aria-disabled（不写 DOM 的 disabled 属性），所以
  // 灰化按 prop 拼类名，别指望 `disabled:` 变体命中
  const dim = props.disabled ? " opacity-40" : "";
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      class={
        (props.primary
          ? "h-7 items-center justify-center rounded-lg bg-primary px-3 focus-visible:bg-primary/90 active:opacity-80"
          : "h-7 items-center justify-center rounded-lg border border-line px-3 hover:bg-hover focus-visible:bg-accent active:opacity-70") + dim
      }
      onPress={props.onPress}
    >
      <Text
        class={
          props.primary ? "text-[11.5px] font-medium text-primary-foreground" : "text-[11.5px] font-medium text-foreground"
        }
      >
        {props.label}
      </Text>
    </View>
  );
}

/**
 * ask_user_question 的问题卡（交互语法定案于可交互原型
 * .zu/artifacts/ask-card-prototype.html，逐条照搬，不重新设计）。
 *
 * 归属输入道（composer/input.tsx 发丝线之下）：ask 阻塞模型等用户回答，
 * 不是 bar、不折叠。一次工具调用一张卡，题按页一次一道（header badge +
 * chevron + `n / total`），翻页草稿不丢。交互语法：
 * - 单选点击＝选中并自动跳下一题（末题直接提交）；多选点击＝切换勾选不推进，
 *   Enter/「继续」推进；
 * - Other 自由输入是选项列表的最后一行：序号接续、同款行外壳、自动增高
 *   （约 5 行封顶）、有 trim 文字即选中态；单选时与选项互斥，多选时是附加答案；
 * - 全键盘：↑↓/Tab/Shift+Tab 循环导航（含 Other 行）、Space 选中/勾选、
 *   Enter 推进/提交（高亮 Other 行时 Enter 进入输入）、Esc 回上一题、首题
 *   Esc＝忽略；IME 组合保护；初始不预选高亮；
 * - 焦点即意图：键盘导航过但本题无草稿时点「继续」自动补选聚焦项；从未
 *   导航则空答案＝明确跳过该题；
 * - 底栏＝键盘提示 + 「忽略」+ 主按钮（继续 → 末题变提交）。「先聊聊这个」
 *   discuss 开关已砍（定案）：composer 打字即讨论——用户敲下一条消息时
 *   store 的 retireAsksForUserTurn 已用 supersede 哨兵结算待答，卡片不再提供
 *   discuss 入口，也不产 discuss 答案（契约保留该形状给后端与收据卡）。
 *
 * 草稿按 requestId（toolCallId）住 store/ask-drafts（独立信号根）：切会话
 * 不丢，请求结束（收据退休 / supersede）清理。答案经 store 的 answerAsk 走
 * `_zu/ask/answer`；卡片不在这里撤下——后端写收据条目，收据经
 * entry_appended 回来才退休（活答案与迟答案同一凭据）。「忽略」发 cancel，
 * 后端告诉模型「没有答案，继续」。
 */
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useSignal, useSignalEffect, untracked } from "@preact/signals-react";
import { If, Text, View } from "../../ui/nsh";
import { Input, type InputHandle } from "../../ui/input";
import { Glyph, motionStyle, reduceMotion } from "../../ui/glyphs";
import { token } from "../../ui/tokens";
import { K, t } from "../../ui/i18n";
import { useReactive } from "../../ui/reactive";
import { answerAsk, viewFor, type PendingAsk } from "../../store/sessions";
import { patchAskCard, patchAskQuestion, askCardFor, askQuestionFor, askJumpSeq, type AskQuestionDraft } from "../../store/ask-drafts";
import type { AskAnswer, AskQuestion, AskResponse } from "@steer/pi-contracts";

function pendingFor(sessionId: string): PendingAsk | undefined {
  return viewFor(sessionId)?.pendingAsks[0];
}

/** 一题的草稿是否为空（没选、没勾、Other 未选中） */
function draftEmpty(draft: AskQuestionDraft): boolean {
  return draft.picked === null && draft.checked.length === 0 && !draft.otherOn;
}

export function AskCard(props: { sessionId: string }) {
  useReactive();
  const pending = () => pendingFor(props.sessionId);
  const questions = () => pending()?.questions ?? [];
  const total = () => questions().length;
  const requestId = () => pending()?.toolCallId ?? "";
  const card = () => askCardFor(requestId());
  // 页号钳到有效区间：收据间隙 total 归零时按第一页读，不越界
  const page = () => Math.min(Math.max(0, card().page), Math.max(0, total() - 1));
  const question = (): AskQuestion | undefined => questions()[page()];
  const multi = () => question()?.multiSelect === true;
  /** Other 行的下标＝选项数（列表最后一行，序号接续） */
  const otherIdx = () => question()?.options.length ?? 0;
  const draft = () => askQuestionFor(requestId(), page());

  const cardRef = useRef<HTMLDivElement | null>(null);
  const otherRef = useRef<InputHandle | null>(null);

  // 跳转 flash（issue_14）：composer 等待条的「去回答」/宿主跨 sheet 跳转
  // 递增 askJumpSeq → 滚到卡（block nearest，不强制 auto-scroll 转录）+ 聚焦
  // + warn 描边闪亮一次。reduceMotion 时不平滑滚动，描边静态驻留同时长
  const flash = useSignal(false);
  const flashTimer = useRef<number | null>(null);
  useSignalEffect(() => {
    if (askJumpSeq.value === 0) return;
    const node = cardRef.current;
    if (!node) return;
    // reduceMotion 取非反应式快照：只订阅 askJumpSeq，系统动效偏好切换不重跑
    // 上一次跳转（否则再次 scroll+flash+重置计时）；每次执行现取现值
    node.scrollIntoView?.({ block: "nearest", behavior: untracked(() => reduceMotion()) ? "auto" : "smooth" });
    node.focus({ preventScroll: true });
    flash.value = true;
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => {
      flash.value = false;
      flashTimer.current = null;
    }, 1200);
  });
  useEffect(() => () => {
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
  }, []);

  const setCard = (patch: { page?: number; active?: number; navigated?: boolean }) => {
    patchAskCard(requestId(), patch);
  };
  const setDraft = (patch: Partial<AskQuestionDraft>) => {
    patchAskQuestion(requestId(), page(), patch);
  };

  const focusCard = () => cardRef.current?.focus({ preventScroll: true });
  const focusOther = () => {
    otherRef.current?.focus();
    setCard({ active: otherIdx() });
  };

  /** 单选＝选中即推进；多选＝切换勾选不动页 */
  const pickOption = (optionIndex: number) => {
    setCard({ active: optionIndex });
    if (multi()) {
      const current = draft().checked;
      setDraft({
        checked: current.includes(optionIndex) ? current.filter((i) => i !== optionIndex) : [...current, optionIndex],
      });
      return;
    }
    // 单选与 Other 互斥：点选项即离开 Other 选中态（文字保留，翻回来还在）
    setDraft({ picked: optionIndex, otherOn: false });
    advance();
  };

  const advance = () => {
    if (page() + 1 < total()) {
      setCard({ page: page() + 1, active: -1 });
      focusCard();
      return;
    }
    submit();
  };

  /** Esc / 「忽略」：末题之前的 Esc 回上一题；首题（或忽略钮）＝取消整张卡 */
  const back = () => {
    if (page() > 0) {
      setCard({ page: page() - 1, active: -1 });
      focusCard();
      return;
    }
    skip();
  };

  const skip = () => {
    const entry = pending();
    if (!entry) return;
    void answerAsk(props.sessionId, entry.toolCallId, { action: "cancel" } satisfies AskResponse);
  };

  /**
   * 焦点即意图：键盘导航过（navigated）但本题没留任何草稿时，继续＝补选
   * 当前高亮的选项。从未导航过的空答案是明确的「跳过该题」。
   */
  const focusAsIntent = () => {
    const state = card();
    const current = draft();
    if (!state.navigated || !draftEmpty(current)) return;
    if (state.active >= 0 && state.active < otherIdx()) {
      if (multi()) setDraft({ checked: [...current.checked, state.active] });
      else setDraft({ picked: state.active });
    }
  };

  /** 主按钮 / 无高亮单选时的 Enter。高亮停在 Other 行且没选中时＝进入输入 */
  const continueCard = () => {
    if (card().active === otherIdx() && !draft().otherOn) {
      focusOther();
      return;
    }
    focusAsIntent();
    advance();
  };

  const submit = () => {
    const entry = pending();
    if (!entry || total() === 0) return;
    const answers = questions().map((_, qi) => answerFor(qi));
    void answerAsk(props.sessionId, entry.toolCallId, { action: "accept", answers } satisfies AskResponse);
  };

  /** 一题的答案：所选标签（Other 选中时的文字按单选互斥/多选附加参与） */
  const answerFor = (qi: number): AskAnswer => {
    const q = questions()[qi];
    const options = q?.options ?? [];
    const state = askQuestionFor(requestId(), qi);
    const isMulti = q?.multiSelect === true;
    const indices = isMulti ? state.checked : state.picked !== null ? [state.picked] : [];
    const labels = indices
      .map((i) => options[i]?.label)
      .filter((label): label is string => !!label);
    // Other 文字只在选中态参与答案：被选项挤掉的残文不算（原型语义）
    const notes = state.otherOn ? state.otherText.trim() : "";
    if (labels.length === 0) return notes.length > 0 ? { kind: "custom", text: notes } : { kind: "option", labels: [] };
    return notes.length > 0 ? { kind: "option", labels, text: notes } : { kind: "option", labels };
  };

  /** 循环导航（含 Other 行）：从 -1 起步按方向落到首/尾 */
  const moveActive = (delta: number) => {
    const rows = otherIdx() + 1;
    const current = card().active;
    const next = current < 0 ? (delta > 0 ? 0 : rows - 1) : (current + delta + rows) % rows;
    setCard({ active: next, navigated: true });
  };

  // 卡级键道（Other 的 textarea 有自己的键道；React 事件冒泡到这里要避开）
  const onCardKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if ((event.target as HTMLElement).tagName === "TEXTAREA") return;
    if (event.key === "Tab") {
      event.preventDefault();
      moveActive(event.shiftKey ? -1 : 1);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === " ") {
      event.preventDefault();
      if (card().active === otherIdx()) focusOther();
      else if (card().active >= 0) pickOption(card().active);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (card().active === otherIdx()) focusOther();
      else if (card().active >= 0 && card().active < otherIdx() && !multi()) pickOption(card().active);
      else continueCard();
    } else if (event.key === "Escape") {
      event.preventDefault();
      back();
    }
  };

  // Other 行的键道：Enter 走 Input 的提交道（自带 IME 门与修饰键归一）
  const onOtherKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      back();
    } else if (event.key === "ArrowUp" && event.currentTarget.selectionStart === 0) {
      event.preventDefault();
      moveActive(-1);
      focusCard();
    }
  };

  const onOtherChange = (value: string) => {
    const on = value.trim().length > 0;
    const patch: Partial<AskQuestionDraft> = { otherText: value, otherOn: on };
    // 单选互斥：Other 有字即离开选项；多选共存：Other 是附加答案
    if (on && !multi()) patch.picked = null;
    setDraft(patch);
  };

  const renderOptionRow = (option: AskQuestion["options"][number], optionIndex: number) => {
    const selected = multi() ? draft().checked.includes(optionIndex) : draft().picked === optionIndex;
    const keyboardFocused = card().active === optionIndex;
    return (
      <View
        key={`${page()}:${optionIndex}`}
        role={multi() ? "checkbox" : "option"}
        testID={`ask-option-${optionIndex}`}
        accessibilityLabel={option.label}
        accessibilityState={{ checked: selected }}
        class={`flex-row cursor-pointer items-start gap-2 rounded-(--radius-control) px-2.5 py-[7px] hover:bg-hover active:opacity-80 select-none ${selected ? "bg-brand-tint" : ""}`}
        style={{ ...motionStyle("fast"), ...(keyboardFocused ? { boxShadow: `inset 0 0 0 2px ${token("ring")}` } : {}) }}
        onPress={() => pickOption(optionIndex)}
      >
        <If
          when={multi()}
          else={
            <Text
              class={`w-[18px] shrink-0 pt-px text-right text-ui-sm tabular-nums ${selected ? "font-semibold text-brand" : "text-faint"}`}
            >
              {optionIndex + 1}.
            </Text>
          }
        >
          <View
            class={`mt-0.5 h-4 w-4 shrink-0 items-center justify-center rounded-(--radius-small) ${selected ? "bg-brand" : "border border-line"}`}
            style={selected ? undefined : { borderWidth: 1.5 }}
          >
            <If when={selected}>
              <Glyph name="check" size={11} tint={token("primary-foreground")} />
            </If>
          </View>
        </If>
        <View class="min-w-0 flex-1">
          <Text class="text-ui-sm-half font-medium text-foreground">{option.label}</Text>
          <If when={!!option.recommendedReason}>
            <Text
              testID={`ask-recommended-${optionIndex}`}
              tooltip={option.recommendedReason}
              class="text-ui-xs text-brand"
              style={{ marginLeft: 5 }}
            >
              {t(K.ask.recommendedBadge)}
            </Text>
          </If>
          <If when={option.description.length > 0}>
            <Text class="text-ui-xs-half text-muted-foreground" style={{ marginLeft: 6 }}>
              {option.description}
            </Text>
          </If>
        </View>
      </View>
    );
  };

  const renderOtherRow = () => {
    const selected = draft().otherOn;
    const keyboardFocused = card().active === otherIdx();
    return (
      <View
        role={multi() ? "checkbox" : "option"}
        testID="ask-other-row"
        accessibilityState={{ checked: selected }}
        class={`flex-row cursor-text items-start gap-2 rounded-(--radius-control) px-2.5 py-[7px] ${selected ? "bg-brand-tint" : ""}`}
        style={keyboardFocused ? { boxShadow: `inset 0 0 0 2px ${token("ring")}` } : undefined}
        onPress={focusOther}
      >
        <If
          when={multi()}
          else={
            <Text
              class={`w-[18px] shrink-0 pt-px text-right text-ui-sm tabular-nums ${selected ? "font-semibold text-brand" : "text-faint"}`}
            >
              {otherIdx() + 1}.
            </Text>
          }
        >
          <View
            class={`mt-0.5 h-4 w-4 shrink-0 items-center justify-center rounded-(--radius-small) ${selected ? "bg-brand" : "border border-line"}`}
            style={selected ? undefined : { borderWidth: 1.5 }}
          >
            <If when={selected}>
              <Glyph name="check" size={11} tint={token("primary-foreground")} />
            </If>
          </View>
        </If>
        <View class="min-w-0 flex-1">
          <Input
            ref={otherRef}
            testID="ask-other"
            accessibilityLabel={t(K.ask.otherPlaceholder)}
            multiline
            submitBehavior="submit"
            value={draft().otherText}
            onChange={({ value }) => onOtherChange(value)}
            onSubmit={({ modifiers }) => {
              // ⌘/Ctrl+Enter 直接送整卡；普通 Enter＝继续（末题提交）
              if (modifiers?.mod) submit();
              else {
                focusAsIntent();
                advance();
              }
            }}
            onKeyDown={onOtherKeyDown}
            placeholder={t(K.ask.otherPlaceholder)}
            class="w-full overflow-y-auto!"
            style={{
              paddingHorizontal: 0,
              paddingVertical: 0,
              fontSize: "var(--text-ui-sm)",
              maxHeight: 92,
              color: token("foreground"),
              placeholderColor: token("faint"),
              caretColor: token("primary"),
              backgroundColor: "transparent",
            }}
          />
        </View>
      </View>
    );
  };

  return (
    <If when={!!pending()}>
      {/* 卡根是原生 div：View 不暴露 tabIndex/键道，而原型的全键盘导航要求
          卡容器可聚焦、可接键（焦点即意图的前提） */}
      <div
        ref={cardRef}
        data-testid="ask-card"
        role="group"
        aria-label={t(K.ask.title)}
        tabIndex={0}
        className="rounded-(--radius-card) border border-line bg-card outline-none focus-visible:ring-2 focus-visible:ring-ring"
        style={{
          gap: "var(--space-4)",
          display: "flex",
          flexDirection: "column",
          padding: "var(--space-5) var(--space-6)",
          maxHeight: "52vh",
          overflowY: "auto",
          // 注意力描边（issue_14）：pending 期间常显 warn 轮廓（卡只在待答时
          // 存在）；跳转时叠一圈 warn 光环 flash，到点自散
          borderColor: token("warn"),
          ...(flash.value ? { boxShadow: `0 0 0 2px ${token("warn")}` } : {}),
          ...motionStyle("fast"),
        }}
        onKeyDown={onCardKeyDown}
      >
        <View class="flex-row items-center gap-2">
          <Text
            testID="ask-header"
            class="max-w-[180px] rounded-(--radius-full) border border-line py-px text-ui-xs text-muted-foreground"
            style={{ paddingHorizontal: "var(--space-4)" }}
            numberOfLines={1}
          >
            {question()?.header}
          </Text>
          <If when={total() > 1}>
            <View class="ml-auto flex-row items-center gap-0.5">
              <Chevron
                testID="ask-prev"
                label={t(K.ask.prev)}
                glyph="chevron-left"
                disabled={page() === 0}
                onPress={() => {
                  setCard({ page: page() - 1, active: -1 });
                  focusCard();
                }}
              />
              <Text testID="ask-progress" class="mx-1 text-ui-xs text-faint tabular-nums">
                {t(K.ask.page, { current: page() + 1, total: total() })}
              </Text>
              <Chevron
                testID="ask-next"
                label={t(K.ask.next)}
                glyph="chevron-right"
                disabled={page() + 1 >= total()}
                onPress={() => {
                  setCard({ page: page() + 1, active: -1 });
                  focusCard();
                }}
              />
            </View>
          </If>
        </View>
        <Text class="text-ui-sm-half text-foreground">{question()?.question}</Text>
        <View role={multi() ? "group" : "listbox"} class="flex-col gap-1">
          {(question()?.options ?? []).map((option, optionIndex) => renderOptionRow(option, optionIndex))}
          {renderOtherRow()}
        </View>
        <View class="flex-row items-center gap-2">
          <Text class="min-w-0 flex-1 text-ui-xs text-faint">{t(K.ask.hint)}</Text>
          <CardButton testID="ask-ignore" label={t(K.ask.ignore)} onPress={skip} />
          <CardButton
            testID="ask-submit"
            label={page() + 1 >= total() ? t(K.ask.submit) : t(K.ask.continue)}
            primary
            onPress={continueCard}
          />
        </View>
      </div>
    </If>
  );
}

/** 分页 chevron：24px 方钮，边界灰化（View 的 disabled 落 aria-disabled，灰化按 prop 拼类名） */
function Chevron(props: { testID: string; label: string; glyph: "chevron-left" | "chevron-right"; disabled?: boolean; onPress: () => void }) {
  const dim = props.disabled ? " opacity-30" : "";
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.label}
      disabled={props.disabled}
      class={`h-6 w-6 items-center justify-center rounded-(--radius-small) hover:bg-hover active:opacity-60 focus-visible:bg-accent ${dim}`}
      style={{ ...motionStyle("fast") }}
      onPress={props.onPress}
    >
      <Glyph name={props.glyph} size={13} tint={token("muted-foreground")} />
    </View>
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
          ? "h-7 items-center justify-center rounded-(--radius-control) bg-primary px-3.5 hover:bg-primary/90 focus-visible:bg-primary/90 active:opacity-80"
          : "h-7 items-center justify-center rounded-(--radius-control) border border-line px-3 hover:bg-hover focus-visible:bg-accent active:opacity-70") + dim
      }
      style={{ ...motionStyle("fast") }}
      onPress={props.onPress}
    >
      <Text
        class={
          props.primary ? "text-ui-xs-half font-medium text-primary-foreground" : "text-ui-xs-half font-medium text-muted-foreground"
        }
      >
        {props.label}
      </Text>
    </View>
  );
}

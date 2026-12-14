/**
 * ask_user_question 的问题卡。v1 的 session/composer/ask-card.tsx 是行为规格
 * （交互语法定案于 .zu/artifacts/ask-card-prototype.html），外观用对话原语
 * prompt-card（components/ui/prompt-card）——与扩展的确认 / 选择 / 输入 / 编辑
 * 请求卡（同目录 elicitation-card）是同一组零件，排版与对话正文同刻度。卡挂在
 * 转录末尾（session-page 的 List footer）：它是本轮对话的最后一句，排在计划
 * 面板与输入区之上。键盘语法逐条保留：
 * - 单选点击＝选中并自动跳下一题（末题直接提交）；多选点击＝切换勾选不推进，
 *   Enter/「继续」推进；
 * - Other 自由输入是选项列表的最后一行：与选项行同款外壳与标记、自动增高、
 *   有 trim 文字即选中态；单选时与选项互斥，多选时是附加答案；
 * - 全键盘：↑↓/Tab/Shift+Tab 循环导航（含 Other 行）、Space 选中/勾选、
 *   Enter 推进/提交（高亮 Other 行时 Enter 进入输入）、Esc 回上一题，首题
 *   Esc＝忽略；IME 组合保护；初始不预选高亮；
 * - 焦点即意图：键盘导航过但本题无草稿时点「继续」自动补选聚焦项；从未
 *   导航则空答案＝明确跳过该题；
 * - 「忽略」发 cancel；卡不在这里撤下——后端写收据条目，经 entry_appended
 *   回来才退休（store 的 retireAsk）。
 *
 * 与原语的分工：prompt-card 只供视觉与受控勾选（checked 从 store 草稿单向
 * 投影，onPick 写回草稿并推进）；分页、页号、高亮、导航旗标都在 store/
 * ask-drafts。答案经 store 的 answerAsk 走 `_zu/ask/answer`。
 *
 * 注意力跳转（issue_14）：待答期间警示色左条常显；等待行「去回答」与宿主的
 * 跨 sheet 跳转见 use-prompt-jump（滚到卡 + 聚焦 + 光环闪一次）。
 */
import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";

import { useReactive } from "@/ui/reactive";
import { K, t } from "@/ui/i18n";
import { answerAsk, viewFor, type PendingAsk } from "@/store/sessions";
import {
  askCardFor,
  askQuestionFor,
  patchAskCard,
  patchAskQuestion,
  type AskQuestionDraft,
} from "@/store/ask-drafts";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  PromptCard,
  PromptCardFooter,
  PromptCardHeader,
  PromptCardTitle,
  PromptChoice,
  PromptChoices,
  PromptTextRow,
} from "@/components/ui/prompt-card";
import type { AskAnswer, AskOption, AskResponse } from "@steer/pi-contracts";
import { usePromptJump } from "./use-prompt-jump";

function pendingFor(sessionId: string): PendingAsk | undefined {
  return viewFor(sessionId)?.pendingAsks[0];
}

/** 一题的草稿是否为空（没选、没勾、Other 未选中） */
function draftEmpty(draft: AskQuestionDraft): boolean {
  return draft.picked === null && draft.checked.length === 0 && !draft.otherOn;
}

/** Root.items 里唯一一题的名字：一次只挂当前题，页号不在 primitive 里 */
const ITEM_NAME = "question";

export function AskCard(props: { sessionId: string }) {
  useReactive();
  const pending = () => pendingFor(props.sessionId);
  const questions = () => pending()?.questions ?? [];
  const total = () => questions().length;
  const requestId = () => pending()?.toolCallId ?? "";
  const card = () => askCardFor(requestId());
  // 页号钳到有效区间：收据间隙 total 归零时按第一页读，不越界
  const page = () => Math.min(Math.max(0, card().page), Math.max(0, total() - 1));
  const question = () => questions()[page()];
  const multi = () => question()?.multiSelect === true;
  /** Other 行的下标＝选项数（列表最后一行，序号接续） */
  const otherIdx = () => question()?.options.length ?? 0;
  const draft = () => askQuestionFor(requestId(), page());

  // 卡根可聚焦、接键（焦点即意图的前提）；ref 类型随 form
  const cardRef = useRef<HTMLFormElement | null>(null);
  const otherRef = useRef<HTMLTextAreaElement | null>(null);
  // 注意力跳转的闪烁位（issue_14）：等待行「去回答」/宿主跳转时光环闪一次
  const flash = usePromptJump(cardRef);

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

  // 卡级键道（Other 的 textarea 有自己的键道；React 事件冒泡到这里要避开）。
  // 处理过的键一律 preventDefault——primitive 的键道挂在同一个元素上，按
  // merge 规则见到 defaultPrevented 就不跑，v1 语法不会被方向键选中、Enter
  // 推进那套 primitive 行为盖掉。
  const onCardKeyDown = (event: ReactKeyboardEvent<HTMLFormElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if ((event.target as HTMLElement).tagName === "TEXTAREA") return;
    // 行级激活（v1 的行 View 自带 Enter/Space 激活道）：事件落在某个选项行
    // 上时激活那一行，而不是按卡级高亮走
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-ask-row]");
    if ((event.key === "Enter" || event.key === " ") && row) {
      const index = Number(row.dataset.askRow);
      if (row.dataset.askRow === "other") {
        event.preventDefault();
        focusOther();
        return;
      }
      if (Number.isInteger(index)) {
        event.preventDefault();
        pickOption(index);
        return;
      }
    }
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

  // Other 行的键道：Enter＝继续（末题提交）、⌘/Ctrl+Enter 直接送整卡、
  // Esc 回退；行首的 ArrowUp 离开输入回到行导航
  const onOtherKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) submit();
      else {
        focusAsIntent();
        advance();
      }
    } else if (event.key === "Escape") {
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

  const entry = pending();
  const q = question();
  if (!entry || !q) return null;

  const renderOptionRow = (option: AskOption, optionIndex: number) => {
    const selected = multi() ? draft().checked.includes(optionIndex) : draft().picked === optionIndex;
    return (
      <PromptChoice
        key={`${page()}:${optionIndex}`}
        multiple={multi()}
        checked={selected}
        onPick={() => pickOption(optionIndex)}
        data-testid={`ask-option-${optionIndex}`}
        data-ask-row={optionIndex}
        data-kbd={card().active === optionIndex || undefined}
        aria-label={option.label}
      >
        {option.label}
        {option.recommendedReason ? (
          <span
            data-testid={`ask-recommended-${optionIndex}`}
            title={option.recommendedReason}
            className="ms-1.5 text-xs text-primary"
          >
            {t(K.ask.recommendedBadge)}
          </span>
        ) : null}
        {option.description.length > 0 ? <span className="ms-1.5 text-muted-foreground">{option.description}</span> : null}
      </PromptChoice>
    );
  };

  const renderOtherRow = () => (
    <PromptTextRow
      data-testid="ask-other-row"
      data-ask-row="other"
      data-kbd={card().active === otherIdx() || undefined}
      multiple={multi()}
      checked={draft().otherOn}
      onActivate={(event) => {
        // 点行＝进输入（点输入框本身时浏览器已聚焦，重复 focus 无害）
        if ((event.target as HTMLElement).tagName !== "TEXTAREA") focusOther();
      }}
    >
      <Textarea
        ref={otherRef}
        data-testid="ask-other"
        aria-label={t(K.ask.otherPlaceholder)}
        rows={1}
        value={draft().otherText}
        placeholder={t(K.ask.otherPlaceholder)}
        onChange={(event) => onOtherChange(event.target.value)}
        onKeyDown={onOtherKeyDown}
        className="max-h-[92px] min-h-6 field-sizing-content resize-none overflow-y-auto border-0 bg-transparent px-0 py-0 shadow-none focus-visible:border-transparent focus-visible:ring-0"
      />
    </PromptTextRow>
  );

  return (
    <PromptCard
      ref={cardRef}
      data-testid="ask-card"
      role="group"
      aria-label={t(K.ask.title)}
      tabIndex={0}
      onKeyDown={onCardKeyDown}
      flash={flash.value}
    >
      <PromptCardHeader
        testID="ask-header"
        label={q.header}
        labelTitle={q.header}
        right={
          total() > 1 ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="ask-prev"
                aria-label={t(K.ask.prev)}
                title={t(K.ask.prev)}
                aria-disabled={page() === 0 || undefined}
                className={page() === 0 ? "opacity-30" : undefined}
                onClick={() => {
                  if (page() === 0) return;
                  setCard({ page: page() - 1, active: -1 });
                  focusCard();
                }}
              >
                <ChevronLeftIcon />
              </Button>
              <span data-testid="ask-progress" className="mx-1 text-xs text-faint tabular-nums">
                {t(K.ask.page, { current: page() + 1, total: total() })}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="ask-next"
                aria-label={t(K.ask.next)}
                title={t(K.ask.next)}
                aria-disabled={page() + 1 >= total() || undefined}
                className={page() + 1 >= total() ? "opacity-30" : undefined}
                onClick={() => {
                  if (page() + 1 >= total()) return;
                  setCard({ page: page() + 1, active: -1 });
                  focusCard();
                }}
              >
                <ChevronRightIcon />
              </Button>
            </>
          ) : undefined
        }
      />
      <PromptCardTitle>{q.question}</PromptCardTitle>
      <PromptChoices>{q.options.map((option, optionIndex) => renderOptionRow(option, optionIndex))}</PromptChoices>
      {renderOtherRow()}
      <PromptCardFooter hint={t(K.ask.hint)}>
        <Button type="button" variant="outline" size="sm" data-testid="ask-ignore" onClick={skip}>
          {t(K.ask.ignore)}
        </Button>
        <Button type="button" size="sm" data-testid="ask-submit" onClick={continueCard}>
          {page() + 1 >= total() ? t(K.ask.submit) : t(K.ask.continue)}
        </Button>
      </PromptCardFooter>
    </PromptCard>
  );
}

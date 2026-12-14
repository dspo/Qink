/**
 * 扩展的界面请求卡：Pi 的 extension_ui_request（confirm / select / input /
 * editor）的应答面。pi-app 不设对话框——这些请求与 ask_user_question 的提问卡
 * 一样是对话的一部分：同一组零件（components/ui/prompt-card）、同一套键盘
 * 语法，挂在转录末尾（session-page 的 List footer），排在计划面板与输入区之上。
 *
 * - confirm：题干是请求的 title，message 作说明；「取消」「确认」两键，取消在
 *   DOM 首位；Esc＝取消；
 * - select：选项行，单击即应答——与提问卡的单选同一个语法（选中即推进；这里
 *   只有一题，推进就是提交）。↑↓/Tab 移高亮，Space/Enter 选高亮项，Esc＝取消；
 * - input / editor：单行 / 多行输入（editor 带预填）。input 的 Enter 提交；
 *   editor 的 Enter 换行、⌘/Ctrl+Enter 提交；Esc＝取消。
 *
 * 应答经 store 的 respondUi / answerSelect / cancelUi（计时器随应答清掉，
 * timeout 到点的撤下在 store）；换一条请求就重置草稿。sessionReadOnly 时
 * 页面不挂本组件。卡不在这里留档：应答即撤下，之后的事实由扩展自己决定
 * 要不要落进对话。
 */
import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useSignal, useSignalEffect } from "@preact/signals-react";

import { useReactive } from "@/ui/reactive";
import { K, t } from "@/ui/i18n";
import { answerSelect, cancelUi, pendingUi, respondUi, type PendingUiRequest } from "@/store/sessions";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  PromptCard,
  PromptCardDescription,
  PromptCardFooter,
  PromptCardHeader,
  PromptCardTitle,
  PromptChoice,
  PromptChoices,
  PromptTextInput,
  PromptTextRow,
} from "@/components/ui/prompt-card";
import type { RpcExtensionUIRequest } from "@steer/pi-contracts";
import { usePromptJump } from "./use-prompt-jump";

type ElicitationMethod = "confirm" | "input" | "editor" | "select";
type ElicitationRequest = Extract<RpcExtensionUIRequest, { method: ElicitationMethod }>;

const METHODS: ReadonlySet<string> = new Set<ElicitationMethod>(["confirm", "input", "editor", "select"]);

function firstFor(sessionId: string): ElicitationRequest | null {
  const entry = Object.values(pendingUi.value).find(
    (candidate) => candidate.sessionId === sessionId && METHODS.has(candidate.request.method),
  );
  return entry ? (entry.request as ElicitationRequest) : null;
}

/** 请求种类的标签（卡头的小字）：谁在问、问的是哪一类 */
function labelOf(method: ElicitationMethod): string {
  switch (method) {
    case "confirm":
      return t(K.session.elicitationConfirm);
    case "editor":
      return t(K.session.elicitationEditor);
    case "select":
      return t(K.session.elicitationSelect);
    default:
      return t(K.session.elicitationInput);
  }
}

export function ElicitationCard(props: { sessionId: string }) {
  useReactive();
  const request = () => firstFor(props.sessionId);
  const draft = useSignal("");
  /** select 的键盘高亮（-1 = 未导航） */
  const active = useSignal(-1);
  // 换一条请求就重置草稿与高亮（editor 带预填）
  const shownId = useSignal<string | null>(null);
  useSignalEffect(() => {
    const current = request();
    if (!current) return;
    if (shownId.value === current.id) return;
    shownId.value = current.id;
    draft.value = current.method === "editor" ? (current.prefill ?? "") : "";
    active.value = -1;
  });

  const cardRef = useRef<HTMLFormElement | null>(null);
  const fieldRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  // 单行与多行两种输入件共用一个引用槽
  const setFieldRef = (node: HTMLInputElement | HTMLTextAreaElement | null) => {
    fieldRef.current = node;
  };
  const flash = usePromptJump(cardRef);

  const cancel = () => {
    const current = request();
    if (current) cancelUi(current.id);
  };
  const confirmWith = (confirmed: boolean) => {
    const current = request();
    if (current) respondUi(current.id, () => ({ type: "extension_ui_response", id: current.id, confirmed }));
  };
  const submitText = () => {
    const current = request();
    if (current && (current.method === "input" || current.method === "editor")) {
      respondUi(current.id, () => ({ type: "extension_ui_response", id: current.id, value: draft.value }));
    }
  };
  const pick = (index: number) => {
    const current = request();
    if (!current || current.method !== "select") return;
    const option = current.options[index];
    if (option !== undefined) answerSelect(current.id, option);
  };
  /** 循环移高亮：从 -1 起步按方向落到首/尾 */
  const moveActive = (delta: number) => {
    const current = request();
    const rows = current?.method === "select" ? current.options.length : 0;
    if (rows === 0) return;
    const next = active.value < 0 ? (delta > 0 ? 0 : rows - 1) : (active.value + delta + rows) % rows;
    active.value = next;
  };
  const focusField = () => fieldRef.current?.focus();

  // 卡级键道（input/editor 的按键从输入件冒泡上来）。IME 组合期的按键不动
  const onKeyDown = (event: ReactKeyboardEvent<HTMLFormElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const method = request()?.method;
    if (event.key === "Escape") {
      event.preventDefault();
      cancel();
      return;
    }
    if (method === "select") {
      if (event.key === "Tab") {
        event.preventDefault();
        moveActive(event.shiftKey ? -1 : 1);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        moveActive(1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        moveActive(-1);
      } else if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        if (active.value >= 0) pick(active.value);
      }
      return;
    }
    if (method === "input" && event.key === "Enter") {
      event.preventDefault();
      submitText();
    } else if (method === "editor" && event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submitText();
    }
  };

  const req = request();
  if (!req) return null;

  const hint =
    req.method === "select"
      ? t(K.elicit.selectHint)
      : req.method === "input"
        ? t(K.elicit.inputHint)
        : req.method === "editor"
          ? t(K.elicit.editorHint)
          : undefined;

  return (
    <PromptCard
      ref={cardRef}
      data-testid="session-elicitation"
      data-method={req.method}
      role="group"
      aria-label={labelOf(req.method)}
      tabIndex={0}
      onKeyDown={onKeyDown}
      flash={flash.value}
    >
      <PromptCardHeader testID="elicit-kind" label={labelOf(req.method)} />
      {req.method === "confirm" ? (
        <>
          <PromptCardTitle>{req.title || req.message}</PromptCardTitle>
          {req.title && req.message ? <PromptCardDescription>{req.message}</PromptCardDescription> : null}
        </>
      ) : (
        <PromptCardTitle>{req.title}</PromptCardTitle>
      )}
      {req.method === "select" ? (
        <PromptChoices>
          {req.options.map((option, index) => (
            <PromptChoice
              key={option}
              multiple={false}
              checked={false}
              onPick={() => pick(index)}
              data-testid={`elicit-option-${option}`}
              data-kbd={active.value === index || undefined}
              aria-label={option}
            >
              {option}
            </PromptChoice>
          ))}
        </PromptChoices>
      ) : null}
      {req.method === "input" ? (
        <PromptTextRow
          multiple={false}
          checked={draft.value.trim().length > 0}
          onActivate={focusField}
          data-testid="elicit-input-row"
        >
          <PromptTextInput
            ref={setFieldRef}
            data-testid="elicit-input"
            aria-label={req.title}
            value={draft.value}
            placeholder={req.placeholder ?? ""}
            onChange={(event) => (draft.value = event.target.value)}
          />
        </PromptTextRow>
      ) : null}
      {req.method === "editor" ? (
        <PromptTextRow
          multiple={false}
          checked={draft.value.trim().length > 0}
          onActivate={focusField}
          data-testid="elicit-input-row"
        >
          <Textarea
            ref={setFieldRef}
            data-testid="elicit-input"
            aria-label={req.title}
            value={draft.value}
            onChange={(event) => (draft.value = event.target.value)}
            className="min-h-24 field-sizing-content resize-none overflow-y-auto border-0 bg-transparent px-0 py-0 text-sm leading-[22px] shadow-none focus-visible:border-transparent focus-visible:ring-0"
          />
        </PromptTextRow>
      ) : null}
      <PromptCardFooter hint={hint}>
        {req.method === "confirm" ? (
          <>
            {/* 取消钮在 DOM 首位 */}
            <Button type="button" variant="outline" size="sm" data-testid="elicit-no" onClick={() => confirmWith(false)}>
              {t(K.dialog.cancel)}
            </Button>
            <Button type="button" size="sm" data-testid="elicit-yes" onClick={() => confirmWith(true)}>
              {t(K.dialog.confirm)}
            </Button>
          </>
        ) : null}
        {req.method === "select" ? (
          <Button type="button" variant="outline" size="sm" data-testid="elicit-decline" onClick={cancel}>
            {t(K.ask.ignore)}
          </Button>
        ) : null}
        {req.method === "input" || req.method === "editor" ? (
          <>
            <Button type="button" variant="outline" size="sm" data-testid="elicit-decline" onClick={cancel}>
              {t(K.dialog.cancel)}
            </Button>
            <Button type="button" size="sm" data-testid="elicit-accept" onClick={submitText}>
              {t(K.ask.submit)}
            </Button>
          </>
        ) : null}
      </PromptCardFooter>
    </PromptCard>
  );
}

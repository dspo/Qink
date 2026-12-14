/**
 * ask_user_question 的结果卡（v1 session/ask-result-card.tsx 的 v2 重写，行为逐条照旧）：
 * 工具调用结束后，转录里的通用工具块换成一张可折叠的问答回执——header 是触发器
 * （图标 + 工具名 + 问题数；右侧不放尖角，折叠暗示是颜色过渡：静默次要色，hover /
 * 键盘聚焦提亮到前景色），折叠态多一行首题摘要；展开态逐题渲染答案
 * （选项 chip、打字补充、自由文本、讨论标记、未回答）与四种非答案的安静话
 * （跳过/会话关闭/让位/失败）。
 *
 * 数据面照实（不改后端）：
 * - `rawInput.questions` 是 pi 交给工具的 1–4 道题（question/header/multiSelect/options）；
 * - `details.kind` 是五种结果之一——`answers` 带逐题答案（option/custom/discuss 三态）、
 *   `cancelled` 用户跳过、`disposed` 会话关闭时提问作废、`ack` 用户直接输入新消息
 *   让这轮提问让位、`error` 提问失败（保留标签、无 UI 等）。
 * 两者都是模型可控/外部数据：先验形状再采信，畸形一律落回「提问没有完成」
 * 的安静态，绝不把裸 JSON 或 envelope 文本画进转录。
 *
 * 开合协议（v1 定案，照旧）：
 * - 刚出现时它通常是最后一行，默认展开；
 * - 后续任何新转录行（流式草稿、工具行、下一条用户消息）让它不再是最后
 *   一行时自动折叠；
 * - 用户点过 header 后，手动态优先，之后不再跟随 isLast；
 * - 手动态按 toolCallId 存在模块 signal 里——虚拟化列表会回收行，状态不活在
 *   组件里。
 *
 * 视觉：shadcn/ui 的 Collapsible + Badge + lucide 图标，Tailwind 类直接落在
 * v2 令牌上；无 CSS 文件。
 */
import type { ReactNode } from "react";
import { CircleOffIcon, CircleSlashIcon, CheckIcon, FastForwardIcon, MessageCircleQuestionIcon, MessagesSquareIcon, TriangleAlertIcon } from "lucide-react";
import { signal } from "@preact/signals-core";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "cn";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { registerToolCard, type ToolCardProps } from "@/session/tool-cards";

// ── 数据形状 ────────────────────────────────────────────────────────────────

/** 一道题的展示视图：options/multiSelect 原样收下，回执只需要题干与标题 */
export interface AskResultQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: string[];
}

/** 一道题的答案；缺省（undefined）就是用户没答 */
export type AskResultAnswer =
  | { kind: "option"; labels: string[]; text?: string }
  | { kind: "custom"; text: string }
  | { kind: "discuss"; notes: string; labels: string[] };

interface AskResultBase {
  questions: AskResultQuestion[];
}

export type AskResult =
  | (AskResultBase & { kind: "answers"; answers: Array<AskResultAnswer | undefined> })
  | (AskResultBase & { kind: "cancelled" })
  | (AskResultBase & { kind: "disposed" })
  | (AskResultBase & { kind: "ack" })
  | (AskResultBase & { kind: "error" });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function labelsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(textOf).filter((label) => label.length > 0);
}

/** 题目列表：非数组/空题一律跳过；题干缺失时退到 header */
export function questionsOf(rawInput: unknown): AskResultQuestion[] {
  const raw = isRecord(rawInput) ? rawInput.questions : undefined;
  if (!Array.isArray(raw)) return [];
  const questions: AskResultQuestion[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const question = textOf(item.question);
    const header = textOf(item.header);
    if (!question && !header) continue;
    const options = Array.isArray(item.options)
      ? item.options.map((option) => (isRecord(option) ? textOf(option.label) : "")).filter((label) => label.length > 0)
      : [];
    questions.push({ question: question || header, header, multiSelect: item.multiSelect === true, options });
  }
  return questions;
}

/**
 * 一道答案的形状校验。空选项表且无打字的 option 与空 custom 一样视为未回答；
 * option 只有打字（后端允许空选项表 + 补充文字）按 custom 呈现。
 */
export function answerOf(value: unknown): AskResultAnswer | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === "option") {
    const labels = labelsOf(value.labels);
    const text = textOf(value.text);
    if (labels.length === 0) return text ? { kind: "custom", text } : undefined;
    return text ? { kind: "option", labels, text } : { kind: "option", labels };
  }
  if (value.kind === "custom") {
    const text = textOf(value.text);
    return text ? { kind: "custom", text } : undefined;
  }
  if (value.kind === "discuss") {
    // discuss 是模式而非文本：笔记空着也是有效答案（用户点了「先聊聊」）
    return { kind: "discuss", notes: textOf(value.notes), labels: labelsOf(value.labels) };
  }
  return undefined;
}

/** details 的形状；不认识的 details 落回 error（不让畸形数据变成裸 JSON） */
export function parseAskResult(rawInput: unknown, details: unknown): AskResult {
  const questions = questionsOf(rawInput);
  if (!isRecord(details)) return { kind: "error", questions };
  if (details.kind === "answers") {
    const raw = Array.isArray(details.answers) ? details.answers : [];
    return { kind: "answers", questions, answers: questions.map((_, index) => answerOf(raw[index])) };
  }
  if (details.kind === "cancelled") return { kind: "cancelled", questions };
  if (details.kind === "disposed") return { kind: "disposed", questions };
  if (details.kind === "ack") return { kind: "ack", questions };
  return { kind: "error", questions };
}

// ── 开合状态（模块级，按 toolCallId；窗口化回收行不丢状态） ─────────────────

/** 用户显式点过的开合位；没有条目就跟随 isLast */
const explicitOpen = signal<Record<string, boolean>>({});

/** 当前开合：手动态优先，否则跟随「是不是最后一行」 */
export function askResultOpen(toolCallId: string, isLast: boolean): boolean {
  const explicit = explicitOpen.value[toolCallId];
  return explicit === undefined ? isLast : explicit;
}

/** header 的点击：写入显式状态（此后 isLast 再变也不折回） */
export function toggleAskResult(toolCallId: string, isLast: boolean): void {
  explicitOpen.value = { ...explicitOpen.value, [toolCallId]: !askResultOpen(toolCallId, isLast) };
}

/** 测试复位：模块表跨用例共享 */
export function resetAskResultExpansion(): void {
  explicitOpen.value = {};
}

// ── 摘要文案 ────────────────────────────────────────────────────────────────

/** 一道答案的一行摘要（折叠态 header 用） */
export function answerSummary(answer: AskResultAnswer | undefined): string {
  if (!answer) return t(K.ask.resultUnanswered);
  if (answer.kind === "option") return [answer.labels.join(" + "), answer.text].filter(Boolean).join(" · ");
  if (answer.kind === "custom") return answer.text;
  return [t(K.ask.resultDiscuss), answer.labels.join(" + "), answer.notes].filter(Boolean).join(" · ");
}

type NonAnswerKind = "cancelled" | "disposed" | "ack" | "error";

function stateText(kind: NonAnswerKind): string {
  if (kind === "cancelled") return t(K.ask.resultSkipped);
  if (kind === "disposed") return t(K.ask.resultDisposed);
  if (kind === "ack") return t(K.ask.resultSuperseded);
  return t(K.ask.resultFailed);
}

/** 折叠态的一行：首题答案摘要，非答案结果用状态文案 */
export function summaryOf(result: AskResult): string {
  if (result.kind !== "answers") return stateText(result.kind);
  const first = result.questions[0];
  if (!first) return t(K.ask.resultNoQuestions);
  return t(K.ask.resultSummary, { question: first.header || first.question, answer: answerSummary(result.answers[0]) });
}

// ── 卡体 ────────────────────────────────────────────────────────────────────

/** 答案 chip：勾 + 选项文字（shadcn Badge 的 outline 变体） */
function LabelChips(props: { labels: string[]; testID: string; prefix: string }) {
  return (
    <div data-testid={props.testID} className="flex flex-wrap items-center gap-1.5">
      {props.labels.map((label, index) => (
        <Badge key={`${index}:${label}`} data-testid={`${props.prefix}-${index}`} variant="outline">
          <CheckIcon className="text-success" />
          {label}
        </Badge>
      ))}
    </div>
  );
}

/** 一道题的答案：选项 chip、打字补充、自由文本、讨论标记、未回答 */
function AnswerBody(props: { answer: () => AskResultAnswer | undefined; index: number }) {
  const answer = props.answer();
  if (!answer) {
    return (
      <p data-testid={`ask-result-unanswered-${props.index}`} className="text-sm leading-5 text-faint">
        {t(K.ask.resultUnanswered)}
      </p>
    );
  }
  if (answer.kind === "option") {
    return (
      <>
        <LabelChips labels={answer.labels} testID={`ask-result-chips-${props.index}`} prefix={`ask-result-chip-${props.index}`} />
        {answer.text ? (
          <p data-testid={`ask-result-supplement-${props.index}`} className="text-xs leading-4 text-faint">
            {answer.text}
          </p>
        ) : null}
      </>
    );
  }
  if (answer.kind === "custom") {
    return (
      <p data-testid={`ask-result-custom-${props.index}`} className="text-sm leading-5 text-muted-foreground">
        {answer.text}
      </p>
    );
  }
  return (
    <>
      <div data-testid={`ask-result-discuss-${props.index}`} className="flex items-center gap-1">
        <MessagesSquareIcon className="size-3 text-warning" aria-hidden="true" />
        <span className="text-xs leading-4 font-medium text-warning">{t(K.ask.resultDiscuss)}</span>
      </div>
      {answer.labels.length > 0 ? (
        <LabelChips labels={answer.labels} testID={`ask-result-lean-${props.index}`} prefix={`ask-result-lean-chip-${props.index}`} />
      ) : null}
      {answer.notes ? (
        <p data-testid={`ask-result-notes-${props.index}`} className="text-sm leading-5 text-muted-foreground">
          {answer.notes}
        </p>
      ) : null}
    </>
  );
}

/** 逐题一问一答 */
function QuestionRow(props: { question: AskResultQuestion; answer: () => AskResultAnswer | undefined; index: number }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-start gap-1.5">
        {/* 序号泡：等宽数字，纯视觉 */}
        <span aria-hidden="true" className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-3xs text-faint tabular-nums">
          {props.index + 1}
        </span>
        <span className="min-w-0 flex-1 text-sm leading-5 font-medium text-foreground">{props.question.question}</span>
      </div>
      <div data-testid={`ask-result-answer-${props.index}`} className="flex flex-col items-start gap-1.5 ps-5.5">
        <AnswerBody answer={props.answer} index={props.index} />
      </div>
    </div>
  );
}

/** 非答案结果的一行安静话（跳过/会话关闭/让位/失败） */
function StateRow(props: { kind: NonAnswerKind }) {
  const tone = props.kind === "error" ? "text-destructive" : "text-faint";
  return (
    <div data-testid={`ask-result-state-${props.kind}`} className="flex items-center gap-2 py-0.5">
      {props.kind === "cancelled" ? (
        <CircleSlashIcon className={cn("size-3 shrink-0", tone)} aria-hidden="true" />
      ) : props.kind === "disposed" ? (
        <CircleOffIcon className={cn("size-3 shrink-0", tone)} aria-hidden="true" />
      ) : props.kind === "ack" ? (
        <FastForwardIcon className={cn("size-3 shrink-0", tone)} aria-hidden="true" />
      ) : (
        <TriangleAlertIcon className={cn("size-3 shrink-0", tone)} aria-hidden="true" />
      )}
      <span className={cn("min-w-0 flex-1 text-xs leading-4", tone)}>{stateText(props.kind)}</span>
    </div>
  );
}

function Body(props: { result: () => AskResult }) {
  const result = props.result();
  return (
    <div data-testid="ask-result-body" className="flex flex-col gap-3 border-t border-line px-3.5 py-3">
      {result.kind === "answers" ? (
        <>
          {result.questions.length === 0 ? (
            <p data-testid="ask-result-empty" className="text-xs leading-4 text-faint">
              {t(K.ask.resultNoQuestions)}
            </p>
          ) : null}
          {result.questions.map((question, index) => (
            <QuestionRow
              key={index}
              question={question}
              answer={() => (result.kind === "answers" ? result.answers[index] : undefined)}
              index={index}
            />
          ))}
        </>
      ) : (
        <StateRow kind={result.kind} />
      )}
    </div>
  );
}

/**
 * 一张 ask 结果卡（注册到 tool-cards 的 ask_user_question 渲染器）：
 * Collapsible 受控于模块级开合位；折叠态在触发器下多一行首题摘要。
 */
export function AskResultCard(props: ToolCardProps): ReactNode {
  useReactive();
  const result = () => parseAskResult(props.rawInput, props.details);
  const key = () => props.entryId ?? "ask_user_question";
  const open = () => askResultOpen(key(), props.isLast);
  const count = () => t(K.ask.resultCount, { count: result().questions.length });
  const summary = () => summaryOf(result());
  // 折叠态的摘要色：正常答案 muted；跳过/让位 faint；失败 destructive
  const summaryTone = () =>
    result().kind === "error" ? "text-destructive" : result().kind === "answers" ? "text-muted-foreground" : "text-faint";
  const headline = () => `${count()} · ${summary()}`;
  return (
    <div data-testid="ask-result-card" className="overflow-hidden rounded-lg border border-border bg-card">
      <Collapsible
        data-testid="ask-result-collapsible"
        open={open()}
        // Base UI 受控开合：点击只写显式位（此后 isLast 再变也不折回）
        onOpenChange={() => toggleAskResult(key(), props.isLast)}
      >
        <CollapsibleTrigger
          data-testid="ask-result-toggle"
          title={headline()}
          aria-label={headline()}
          // 折叠暗示走颜色过渡（行右侧不放尖角）：标题平时随行的次要色，hover /
          // 键盘聚焦提亮到前景色；图标与徽标有自己的语义色，不随行变色
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 motion-reduce:transition-none"
        >
          <MessageCircleQuestionIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span data-testid="ask-result-title" className="min-w-0 truncate font-mono text-[13px] leading-5 font-medium">
            ask_user_question
          </span>
          <Badge data-testid="ask-result-count" variant="secondary" className="font-mono text-2xs tabular-nums">
            {count()}
          </Badge>
        </CollapsibleTrigger>
        {!open() ? (
          <p data-testid="ask-result-summary" className={cn("truncate px-3 pb-2 text-xs leading-4", summaryTone())}>
            {summary()}
          </p>
        ) : null}
        <CollapsibleContent className="h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-200 ease-out data-ending-style:h-0 data-starting-style:h-0 motion-reduce:transition-none">
          <Body result={result} />
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

// 装配期注册（tool-row.tsx 引本模块）：同名再注册是替换，重载安全
registerToolCard("ask_user_question", AskResultCard);

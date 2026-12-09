/**
 * ask_user_question 的结果卡（效果稿 .pi/artifacts/ask-result-mockup.html 的
 * 方案一「紧凑卡」）：工具调用结束后，转录里的通用工具块换成一张可折叠的
 * 问答回执。
 *
 * 数据面照实（不改后端）：
 * - `rawInput.questions` 是 pi 交给工具的 1–4 道题（question/header/
 *   multiSelect/options）；
 * - `details.kind` 是五种结果之一——`answers` 带逐题答案（option/custom/
 *   discuss 三态）、`cancelled` 用户跳过、`disposed` 会话关闭时提问作废、
 *   `ack` 用户直接输入新消息让这轮提问让位、`error` 提问失败（保留标签、
 *   无 UI 等）。
 * 两者都是模型可控/外部数据：先验形状再采信，畸形一律落回「提问没有完成」
 * 的安静态，绝不把裸 JSON 或 envelope 文本画进转录。
 *
 * 开合协议（User 定案）：
 * - 刚出现时它通常是最后一行，默认展开；
 * - 后续任何新转录行（流式草稿、工具行、下一条用户消息）让它不再是最后
 *   一行时自动折叠；
 * - 用户点过 header 后，手动态优先，之后不再跟随 isLast；
 * - 手动态与状态一样按 toolCallId 存在模块 signal 里——虚拟化列表会回收行，
 *   状态不活在组件里。
 */
import type { ReactNode } from "react";
import { signal } from "@preact/signals-core";
import { If, Text, View } from "../ui/nsh";
import { Collapsible } from "../ui/collapsible";
import { Glyph, reduceMotion } from "../ui/glyphs";
import { SHEET_FONT } from "../ui/fonts";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { useReactive } from "../ui/reactive";
import { registerToolCard, type ToolCardProps } from "./tool-cards";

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

/** details 的四种形状；不认识的 details 落回 error（不让畸形数据变成裸 JSON） */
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

const BODY = { fontFamily: SHEET_FONT, fontWeight: "var(--font-weight-regular)" } as const;
/** 题干、卡名与 discuss 标记：比正文重一档 */
const MEDIUM = { fontFamily: SHEET_FONT, fontWeight: 500 } as const;

/** 答案 chip：勾 + 选项文字，描边小chip（效果稿的 .chip） */
function LabelChips(props: { labels: string[]; testID: string; prefix: string }) {
  return (
    <View testID={props.testID} class="flex flex-row flex-wrap items-center" style={{ gap: "var(--space-2)" }}>
      {props.labels.map((label, index) => (
        <View
          key={`${index}:${label}`}
          testID={`${props.prefix}-${index}`}
          class="flex-row items-center gap-1 rounded-(--radius-small) border border-line bg-card"
          style={{ paddingVertical: "var(--space-1)", paddingHorizontal: "var(--space-3)" }}
        >
          <Glyph name="check" size={9} tint={token("up")} />
          <Text class="text-ui-sm leading-[18px] text-foreground" style={BODY}>
            {label}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** 一道题的答案：选项 chip、打字补充、自由文本、讨论标记、未回答 */
function AnswerBody(props: { answer: () => AskResultAnswer | undefined; index: number }) {
  const answer = () => props.answer();
  const kind = () => answer()?.kind;
  return (
    <>
      <If when={!answer()}>
        <Text testID={`ask-result-unanswered-${props.index}`} class="text-ui-base leading-[18px] text-faint" style={BODY}>
          {t(K.ask.resultUnanswered)}
        </Text>
      </If>
      <If when={kind() === "option"}>
        {() => {
          const picked = answer() as Extract<AskResultAnswer, { kind: "option" }>;
          return (
            <>
              <LabelChips labels={picked.labels} testID={`ask-result-chips-${props.index}`} prefix={`ask-result-chip-${props.index}`} />
              <If when={!!picked.text}>
                <Text testID={`ask-result-supplement-${props.index}`} class="text-ui-sm leading-[18px] text-faint" style={BODY}>
                  {picked.text ?? ""}
                </Text>
              </If>
            </>
          );
        }}
      </If>
      <If when={kind() === "custom"}>
        {() => (
          <Text testID={`ask-result-custom-${props.index}`} class="text-ui-base leading-[18px] text-muted-foreground" style={BODY}>
            {(answer() as Extract<AskResultAnswer, { kind: "custom" }>).text}
          </Text>
        )}
      </If>
      <If when={kind() === "discuss"}>
        {() => {
          const discussed = answer() as Extract<AskResultAnswer, { kind: "discuss" }>;
          return (
            <>
              <View testID={`ask-result-discuss-${props.index}`} class="flex-row items-center gap-1">
                <Glyph name="chat" size={10} tint={token("warn")} />
                <Text class="text-ui-sm leading-[18px]" style={{ ...MEDIUM, color: token("warn") }}>
                  {t(K.ask.resultDiscuss)}
                </Text>
              </View>
              <If when={discussed.labels.length > 0}>
                <LabelChips
                  labels={discussed.labels}
                  testID={`ask-result-lean-${props.index}`}
                  prefix={`ask-result-lean-chip-${props.index}`}
                />
              </If>
              <If when={!!discussed.notes}>
                <Text testID={`ask-result-notes-${props.index}`} class="text-ui-base leading-[18px] text-muted-foreground" style={BODY}>
                  {discussed.notes}
                </Text>
              </If>
            </>
          );
        }}
      </If>
    </>
  );
}

/** 逐题一问一答 */
function QuestionRow(props: { question: AskResultQuestion; answer: () => AskResultAnswer | undefined; index: number }) {
  return (
    <View style={{ gap: "var(--space-2)" }}>
      <View class="flex-row items-baseline gap-1.5">
        <View class="h-4 w-4 items-center justify-center rounded-(--radius-full) bg-muted" style={{ marginTop: 1 }}>
          <Text class="text-ui-2xs leading-[16px] text-faint" style={BODY}>
            {props.index + 1}
          </Text>
        </View>
        <Text class="text-ui-base leading-[18px] text-foreground" style={{ ...MEDIUM, flex: 1 }}>
          {props.question.question}
        </Text>
      </View>
      <View testID={`ask-result-answer-${props.index}`} style={{ paddingLeft: "var(--space-8)", gap: "var(--space-2)" }}>
        <AnswerBody answer={props.answer} index={props.index} />
      </View>
    </View>
  );
}

/** 非答案结果的一行安静话（跳过/会话关闭/让位/失败） */
function StateRow(props: { kind: NonAnswerKind }) {
  const color = () => (props.kind === "error" ? token("destructive") : token("faint"));
  const glyph = props.kind === "ack" ? "steer" : props.kind === "error" ? "alert" : "close";
  return (
    <View testID={`ask-result-state-${props.kind}`} class="flex-row items-center gap-2" style={{ paddingVertical: "var(--space-1)" }}>
      <Glyph name={glyph} size={11} tint={color()} />
      <Text class="text-ui-sm leading-[18px]" style={{ ...BODY, color: color(), flex: 1 }}>
        {stateText(props.kind)}
      </Text>
    </View>
  );
}

function Body(props: { result: () => AskResult }) {
  const questions = () => props.result().questions;
  return (
    <View testID="ask-result-body" class="border-t border-line" style={{ paddingVertical: "var(--space-6)", paddingHorizontal: "var(--space-6)", gap: "var(--space-6)" }}>
      <If when={props.result().kind === "answers"}>
        {() => {
          const answerAt = (index: number): AskResultAnswer | undefined => {
            const result = props.result();
            return result.kind === "answers" ? result.answers[index] : undefined;
          };
          return (
            <>
              <If when={questions().length === 0}>
                <Text testID="ask-result-empty" class="text-ui-sm leading-[18px] text-faint" style={BODY}>
                  {t(K.ask.resultNoQuestions)}
                </Text>
              </If>
              {questions().map((question, index) => (
                <QuestionRow key={index} question={question} answer={() => answerAt(index)} index={index} />
              ))}
            </>
          );
        }}
      </If>
      <If when={props.result().kind !== "answers"}>
        {() => <StateRow kind={props.result().kind as NonAnswerKind} />}
      </If>
    </View>
  );
}

/**
 * 一张 ask 结果卡：header 是触发器（图标 + 工具名 + 问题数 + chevron），
 * 折叠态多一行首题摘要；展开态在 header 下逐题渲染答案。
 */
export function AskResultCard(props: ToolCardProps): ReactNode {
  useReactive();
  const result = () => parseAskResult(props.rawInput, props.details);
  const key = () => props.entryId ?? "ask_user_question";
  const open = () => askResultOpen(key(), props.isLast);
  const count = () => t(K.ask.resultCount, { count: result().questions.length });
  const summary = () => summaryOf(result());
  // 折叠态的摘要色：正常答案 muted；跳过/让位 faint；失败 destructive
  const summaryTint = () =>
    result().kind === "error"
      ? token("destructive")
      : result().kind === "answers"
        ? token("muted-foreground")
        : token("faint");
  const toggle = () => toggleAskResult(key(), props.isLast);
  return (
    <View testID="ask-result-card" class="rounded-(--radius-control) border border-line bg-inset">
      <Collapsible
        testID="ask-result-collapsible"
        open={open()}
        reveal
        content={<Body result={result} />}
      >
        <View
          role="button"
          testID="ask-result-toggle"
          tooltip={`${count()} · ${summary()}`}
          accessibilityLabel={`${count()} · ${summary()}`}
          accessibilityState={{ expanded: open() }}
          class="flex-row items-center gap-2 hover:bg-hover active:opacity-70 focus-visible:bg-hover"
          style={{ paddingVertical: "var(--space-4)", paddingHorizontal: "var(--space-5)" }}
          onPress={toggle}
        >
          <Glyph name="chat" size={13} tint={token("brand")} />
          <Text testID="ask-result-title" class="text-ui-sm text-foreground" style={MEDIUM}>
            ask_user_question
          </Text>
          <Text testID="ask-result-count" class="text-ui-xs leading-[14px] text-faint" style={{ ...BODY, fontVariantNumeric: "tabular-nums" }}>
            {count()}
          </Text>
          <View style={{ flex: 1 }} />
          <View
            style={{
              transform: open() ? "rotate(90deg)" : "none",
              ...(reduceMotion()
                ? {}
                : { transitionProperty: "transform", transitionDuration: "160ms", transitionTimingFunction: "ease" }),
            }}
          >
            <Glyph name="caret-right" size={10} tint={token("faint")} />
          </View>
        </View>
        <If when={!open()}>
          <Text
            testID="ask-result-summary"
            class="text-ui-sm leading-[18px]"
            style={{
              ...BODY,
              color: summaryTint(),
              paddingHorizontal: "var(--space-5)",
              paddingBottom: "var(--space-4)",
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {summary()}
          </Text>
        </If>
      </Collapsible>
    </View>
  );
}

// 装配期注册（tool-block.tsx 引本模块）：同名再注册是替换，重载安全
registerToolCard("ask_user_question", AskResultCard);

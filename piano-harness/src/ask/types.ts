/**
 * `ask_user_question` 的线上类型、schema 与纯函数（docs/piano-protocol.md §13）。
 *
 * 模型发起的结构化提问：1–4 道题、每题 1–4 个选项。答案以 durable signal 送回
 * 工具任务（`AskAnswerSignal`），工具把它渲染成模型可读的 envelope。UI 只读
 * `PianoAskDoc.pending` 与工具结果 `details`，不解析 envelope 文本。
 */

import { arr, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { defineSignal, type SignalToken } from "@earendil-works/pi-durable";

/** 工具注册名；也是宿主 ToolCard / 结果卡的识别键。 */
export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";

export type AskOption = {
  label: string;
  description: string;
  recommendedReason?: string;
};

export type AskQuestion = {
  question: string;
  header: string;
  multiSelect: boolean;
  options: AskOption[];
};

/** 一道题的用户答案（与旧 pi-harness / 契约同形）。 */
export type AskAnswer =
  | { kind: "option"; labels: string[]; text?: string }
  | { kind: "custom"; text: string }
  | { kind: "discuss"; notes: string; labels?: string[] };

/** 页面 → 后端的应答；supersede 由 sidecar 在用户直接输入消息时发起。 */
export type AskResponse =
  | { action: "accept"; answers: AskAnswer[] }
  | { action: "cancel" }
  | { action: "supersede" };

/** 工具结果 details（宿主结果卡消费）。 */
export type AskResultDetails =
  | { kind: "answers"; answers: AskAnswer[] }
  | { kind: "cancelled" }
  | { kind: "ack" }
  | { kind: "error" };

/** 文档里的待答提问（`piano.ask.pending`）。 */
export type PendingAsk = {
  callId: string;
  taskId: number;
  questions: AskQuestion[];
  createdAt: number;
};

/** `piano.ask` 文档值（type alias 让隐式 index signature 满足 durable JsonObject）。 */
export type PianoAskState = {
  pending: PendingAsk | null;
};

// ── 模型可读 envelope（与旧 pi-harness 措辞一致）──────────────────────────

export const ASK_CANCELLED_TEXT = "The user dismissed the question. Continue without an answer.";
export const ASK_SUPERSEDED_TEXT =
  "The user did not answer the question; they sent a new message instead. Continue from that message.";
const CONTINUE_CODA = "\nYou can now continue with the user's answers in mind.";
const NO_ANSWER_TEXT = "(no answer)";

function renderAnswer(answer: AskAnswer | undefined): string {
  if (answer === undefined) return NO_ANSWER_TEXT;
  if (answer.kind === "option") {
    if (answer.labels.length === 0) return answer.text?.trim() ? answer.text : NO_ANSWER_TEXT;
    const picked = answer.labels.join(", ");
    return answer.text?.trim() ? `${picked} — additionally: ${answer.text}` : picked;
  }
  if (answer.kind === "custom") return answer.text;
  const notes = answer.notes.trim();
  const leaning = answer.labels && answer.labels.length > 0 ? ` Leaning toward: ${answer.labels.join(", ")}.` : "";
  return `wants to discuss${notes ? `: ${notes}` : ""}.${leaning} Do not guess; ask again in a later round.`;
}

export function askEnvelopeText(questions: readonly AskQuestion[], answers: readonly AskAnswer[]): string {
  const lines = questions.map((q, i) => `- ${q.question}: ${renderAnswer(answers[i])}`);
  return `User has answered your questions:\n${lines.join("\n")}${CONTINUE_CODA}`;
}

// ── 保留标签（卡片拥有：Other / Chat about this 等）──────────────────────

const RESERVED_LABELS = new Set([
  "other",
  "type something.",
  "chat about this",
  "discuss this...", // “…” 与 "..." 归一后一样
  "none of these",
  "next →",
]);

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase().replace(/…/g, "...");
}

// ── 参数规范化 / 守卫 ─────────────────────────────────────────────────────

const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 4;
const MAX_QUESTION_CHARS = 500;
const MAX_HEADER_CHARS = 16;
const MAX_LABEL_CHARS = 60;
const MAX_DESCRIPTION_CHARS = 400;
const MAX_RECOMMENDED_CHARS = 160;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type QuestionsParseResult =
  | { ok: true; questions: AskQuestion[] }
  | { ok: false; message: string };

/** 把模型实参窄化为 AskQuestion[]；越界/保留标签一律 fail-closed。 */
export function parseAskQuestions(raw: unknown): QuestionsParseResult {
  if (!isRecord(raw) || !Array.isArray(raw.questions)) {
    return { ok: false, message: 'ask_user_question requires { "questions": [...] }.' };
  }
  if (raw.questions.length < 1 || raw.questions.length > MAX_QUESTIONS) {
    return { ok: false, message: `ask_user_question needs 1–${MAX_QUESTIONS} questions.` };
  }
  const questions: AskQuestion[] = [];
  for (let qi = 0; qi < raw.questions.length; qi += 1) {
    const item: unknown = raw.questions[qi];
    if (!isRecord(item)) return { ok: false, message: `Question ${qi + 1} must be an object.` };
    if (typeof item.question !== "string" || item.question.trim() === "") {
      return { ok: false, message: `Question ${qi + 1} needs a non-empty "question" string.` };
    }
    if (item.question.length > MAX_QUESTION_CHARS) {
      return { ok: false, message: `Question ${qi + 1} exceeds ${MAX_QUESTION_CHARS} characters.` };
    }
    if (typeof item.header !== "string" || item.header.trim() === "") {
      return { ok: false, message: `Question ${qi + 1} needs a non-empty "header" string.` };
    }
    if (item.header.length > MAX_HEADER_CHARS) {
      return { ok: false, message: `Question ${qi + 1} header exceeds ${MAX_HEADER_CHARS} characters.` };
    }
    if (item.multiSelect !== undefined && typeof item.multiSelect !== "boolean") {
      return { ok: false, message: `Question ${qi + 1} "multiSelect" must be a boolean.` };
    }
    if (!Array.isArray(item.options) || item.options.length < 1 || item.options.length > MAX_OPTIONS) {
      return { ok: false, message: `Question ${qi + 1} needs 1–${MAX_OPTIONS} options.` };
    }
    const options: AskOption[] = [];
    for (let oi = 0; oi < item.options.length; oi += 1) {
      const rawOption: unknown = item.options[oi];
      if (!isRecord(rawOption)) {
        return { ok: false, message: `Question ${qi + 1}, option ${oi + 1} must be an object.` };
      }
      if (typeof rawOption.label !== "string" || rawOption.label.trim() === "") {
        return { ok: false, message: `Question ${qi + 1}, option ${oi + 1} needs a non-empty "label" string.` };
      }
      if (rawOption.label.length > MAX_LABEL_CHARS) {
        return { ok: false, message: `Question ${qi + 1}, option ${oi + 1} label exceeds ${MAX_LABEL_CHARS} characters.` };
      }
      if (RESERVED_LABELS.has(normalizeLabel(rawOption.label))) {
        return {
          ok: false,
          message: `"${rawOption.label.trim()}" (question ${qi + 1}, option ${oi + 1}) is reserved for the question card; pick another label.`,
        };
      }
      if (rawOption.description !== undefined && typeof rawOption.description !== "string") {
        return { ok: false, message: `Question ${qi + 1}, option ${oi + 1} "description" must be a string.` };
      }
      const description = typeof rawOption.description === "string" ? rawOption.description : "";
      if (description.length > MAX_DESCRIPTION_CHARS) {
        return { ok: false, message: `Question ${qi + 1}, option ${oi + 1} description exceeds ${MAX_DESCRIPTION_CHARS} characters.` };
      }
      if (rawOption.recommendedReason !== undefined && typeof rawOption.recommendedReason !== "string") {
        return { ok: false, message: `Question ${qi + 1}, option ${oi + 1} "recommendedReason" must be a string.` };
      }
      const recommendedReason =
        typeof rawOption.recommendedReason === "string" ? rawOption.recommendedReason : undefined;
      if (recommendedReason !== undefined && recommendedReason.length > MAX_RECOMMENDED_CHARS) {
        return {
          ok: false,
          message: `Question ${qi + 1}, option ${oi + 1} recommendedReason exceeds ${MAX_RECOMMENDED_CHARS} characters.`,
        };
      }
      options.push({
        label: rawOption.label,
        description,
        ...(recommendedReason !== undefined ? { recommendedReason } : {}),
      });
    }
    questions.push({
      question: item.question,
      header: item.header,
      multiSelect: item.multiSelect === true,
      options,
    });
  }
  return { ok: true, questions };
}

// ── 文档读取守卫 ──────────────────────────────────────────────────────────

/** 从 `piano.ask` 文档值里取待答提问；形状不对/缺席一律返回 null（宿主安全面）。 */
export function pendingAskOf(value: unknown): PendingAsk | null {
  if (!isRecord(value) || !isRecord(value.pending)) return null;
  const pending = value.pending;
  if (typeof pending.callId !== "string" || pending.callId === "") return null;
  if (typeof pending.taskId !== "number" || !Number.isSafeInteger(pending.taskId) || pending.taskId <= 0) return null;
  const parsed = parseAskQuestions({ questions: pending.questions });
  if (!parsed.ok) return null;
  return {
    callId: pending.callId,
    taskId: pending.taskId,
    questions: parsed.questions,
    createdAt: typeof pending.createdAt === "number" ? pending.createdAt : 0,
  };
}

// ── 应答形状守卫 ──────────────────────────────────────────────────────────

function parseLabels(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const labels: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") return null;
    labels.push(item);
  }
  return labels;
}

export function parseAskAnswer(value: unknown): AskAnswer | null {
  if (!isRecord(value)) return null;
  if (value.kind === "option") {
    const labels = parseLabels(value.labels);
    if (labels === null) return null;
    if (value.text !== undefined && typeof value.text !== "string") return null;
    return {
      kind: "option",
      labels,
      ...(typeof value.text === "string" && value.text !== "" ? { text: value.text } : {}),
    };
  }
  if (value.kind === "custom") {
    if (typeof value.text !== "string" || value.text.trim() === "") return null;
    return { kind: "custom", text: value.text };
  }
  if (value.kind === "discuss") {
    if (typeof value.notes !== "string") return null;
    const labels = value.labels === undefined ? undefined : parseLabels(value.labels);
    if (labels === null) return null;
    return {
      kind: "discuss",
      notes: value.notes,
      ...(labels !== undefined && labels.length > 0 ? { labels } : {}),
    };
  }
  return null;
}

/** 校验并规范化页面/频道提交的 AskResponse；畸形返回 null。 */
export function parseAskResponse(value: unknown): AskResponse | null {
  if (!isRecord(value)) return null;
  if (value.action === "cancel") return { action: "cancel" };
  if (value.action === "supersede") return { action: "supersede" };
  if (value.action !== "accept" || !Array.isArray(value.answers)) return null;
  const answers: AskAnswer[] = [];
  for (const raw of value.answers) {
    const answer = parseAskAnswer(raw);
    if (answer === null) return null;
    answers.push(answer);
  }
  return { action: "accept", answers };
}

// ── durable signal ────────────────────────────────────────────────────────

const answerSchema = union([
  obj({ kind: lit("option"), labels: arr(str()), text: opt(str()) }),
  obj({ kind: lit("custom"), text: str() }),
  obj({ kind: lit("discuss"), notes: str(), labels: opt(arr(str())) }),
]);

const responseSchema = union([
  obj({ action: lit("accept"), answers: arr(answerSchema) }),
  obj({ action: lit("cancel") }),
  obj({ action: lit("supersede") }),
]);

/** 用户答案信号：值 = AskResponse，key = askSignalKey(callId)。 */
export const AskAnswerSignal: SignalToken<AskResponse> = defineSignal({
  name: "piano.ask.answer",
  version: 1,
  schema: responseSchema,
}) as unknown as SignalToken<AskResponse>;

/** 信号键：按 callId 命名空间隔离（与子代理同法）。 */
export function askSignalKey(callId: string): string {
  return `ask:${callId}`;
}

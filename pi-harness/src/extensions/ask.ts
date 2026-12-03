/**
 * `ask_user_question`：模型发起的结构化提问。
 *
 * 一次调用就是一轮：工具带 1–4 个问题，每题 1–4 个选项（label + description，
 * 可选推荐理由）。页面把它们渲染成 composer 上方的问题卡；答案以结构化
 * envelope 回传，本文件把它渲染成模型可读文本。
 *
 * 信箱（src/interactions.ts）承担难的部分——等待、迟答案、崩溃修复、
 * supersede——工具只负责提问和等待：
 *
 * - `execute` 经 ask 桥向会话的 `AnswerRegistry` 公告（announce），再等答案。
 *   公告条目落会话文件；推送不另造命令：它作为 `zu.ask` 自定义条目经原生
 *   `entry_appended` 事件到达页面（Q35）。用户打字取代等待时，
 *   `AnswerRegistry` 的活等待者照样能被 supersede 结算。
 * - 每条落定路径都走 `AnswerRegistry.answer`，所以收据（`zu.ask.answer`）
 *   总会写，重新种卡保持幂等。
 * - 无墙钟超时：用户可以走开。会话关闭 / 进程死亡由信箱的悬空调用修复兜底。
 *   abort signal 被故意忽略：被取消的一轮让提问保持待答，之后的答案仍经
 *   迟答案注入落地。例外是 dispose（主动关闭/退出）：信箱把待答提问以
 *   「已取消」结算（interactions.ts 的 cancelAll），工具据此立即返回——
 *   否则这轮永远落不定，gracefulDispose 只能等满宽限。单纯 abort 不走
 *   cancelAll，提问保持待答。
 *
 * 保留标签（`Other`、`Chat about this` 等）由卡片作者负责，模型永不代笔：
 * `execute` 对它们 fail-closed，回一条短错误。
 */

import { Type, type Static } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { INTERACTIVE_TOOLS, isDisposedResponse, isSupersedeResponse, PENDING_ACK_TEXT } from "../interactions";
import type { ZuExtension } from "../registry";

/** 工具注册名；也是信箱交互注册表的键。 */
export const ASK_TOOL_NAME = "ask_user_question";

// ── 线上形状（工具 ↔ 页面） ─────────────────────────────────────────

export interface AskOption {
  label: string;
  description: string;
  recommendedReason?: string;
}

export interface AskQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: AskOption[];
}

/** 工具交给装配层的提问；`toolCallId` 由 Pi 在调用时给。 */
export interface AskRequest {
  toolCallId: string;
  questions: AskQuestion[];
}

export type AskAnswer =
  | { kind: "option"; labels: string[]; /** 打字的补充说明，与所选并存。 */ text?: string }
  | { kind: "custom"; text: string }
  | { kind: "discuss"; notes: string; /** 用户倾向的选项。 */ labels?: string[] };

/** 页面 → 后端：`_zu/ask/answer` 的 response 值。 */
export type AskResponse =
  | { action: "accept"; answers: AskAnswer[] }
  | { action: "cancel" }
  | { action: "supersede" };

/** 运行中的会话提供给扩展的提问通道。 */
export interface AskBridge {
  ask(request: AskRequest): Promise<unknown>;
}

/** 扩展交给装配层的东西：按会话桥，装配完成后换成本会话的实现。 */
export interface AskExtensionHost {
  current: AskBridge | null;
  /**
   * 扩展装载时由本工厂填入：经 `pi.appendEntry` 写条目才会发原生
   * `entry_appended` 事件，页面据此挂卡。装配层先建这个引用再装载扩展，
   * 信箱写公告/收据时读它；缺省时直写会话文件（无推送，只适合测试）。
   */
  appendEntry?: ((customType: string, data?: unknown) => void) | null;
}

// ── envelope（模型可读文本；措辞属于 SPEC） ─────────────────────────

export const ASK_CANCELLED_TEXT = "The user dismissed the question. Continue without an answer.";

/** dispose 取消的 envelope：措辞与用户关卡区分——责任在会话关闭，不在用户。 */
export const ASK_DISPOSED_TEXT =
  "The session was closed while this question was pending; the question was cancelled. Continue without an answer.";

const CONTINUE_CODA = "\nYou can now continue with the user's answers in mind.";
const NO_ANSWER_TEXT = "(no answer)";

function renderAnswer(answer: AskAnswer | undefined): string {
  if (!answer) return NO_ANSWER_TEXT;
  if (answer.kind === "option") {
    // 用户没答的问题提交空选项表；一个选择也可以带打字补充，补充与所选并存。
    if (answer.labels.length === 0) return answer.text?.trim() ? answer.text : NO_ANSWER_TEXT;
    const picked = answer.labels.join(", ");
    return answer.text?.trim() ? `${picked} — additionally: ${answer.text}` : picked;
  }
  if (answer.kind === "custom") return answer.text;
  const notes = answer.notes.trim();
  const leaning = answer.labels && answer.labels.length > 0 ? ` Leaning toward: ${answer.labels.join(", ")}.` : "";
  return `wants to discuss${notes ? `: ${notes}` : ""}.${leaning} Do not guess; ask again in a later round.`;
}

/** 活答案与迟答案共用的那一个 envelope。 */
export function askEnvelopeText(questions: AskQuestion[], answers: AskAnswer[]): string {
  const lines = questions.map((q, i) => `- ${q.question}: ${renderAnswer(answers[i])}`);
  return `User has answered your questions:\n${lines.join("\n")}${CONTINUE_CODA}`;
}

// ── 结果构造 ────────────────────────────────────────────────────────

function errorResult(text: string): { content: { type: "text"; text: string }[]; details: { kind: "error" }; isError: true } {
  return { content: [{ type: "text", text }], details: { kind: "error" }, isError: true };
}

function cancelledResult(): { content: { type: "text"; text: string }[]; details: { kind: "cancelled" } } {
  return { content: [{ type: "text", text: ASK_CANCELLED_TEXT }], details: { kind: "cancelled" } };
}

/** dispose 取消的结果：details 单独一态，页面据此渲染「会话关闭」而非「已跳过」。 */
function disposedResult(): { content: { type: "text"; text: string }[]; details: { kind: "disposed" } } {
  return { content: [{ type: "text", text: ASK_DISPOSED_TEXT }], details: { kind: "disposed" } };
}

function acceptAnswers(response: unknown): AskAnswer[] | null {
  if (!isRecord(response)) return null;
  if (response.action !== "accept") return null;
  const answers = response.answers;
  return Array.isArray(answers) ? (answers as AskAnswer[]) : null;
}

/**
 * 一条落定提问的 `AgentToolResult`。畸形 accept 按「被驳回」处理：一轮必须
 * 继续，绝不因协议 bug 卡死。
 */
export function buildAskResult(
  questions: AskQuestion[],
  response: unknown,
): { content: { type: "text"; text: string }[]; details: Record<string, unknown>; terminate?: boolean } {
  if (isSupersedeResponse(response)) {
    // 信箱的哨兵：用户打字了。回 ack 让 pi 能把会话文件写完整，并结束本轮——
    // 那条打进来的消息接管。
    return { content: [{ type: "text", text: PENDING_ACK_TEXT }], details: { kind: "ack" }, terminate: true };
  }
  if (isDisposedResponse(response)) {
    // 信箱的哨兵：会话被主动关闭。回一条终局 toolResult 让本轮立即落定——
    // 不是 ack（不会重种卡，收据已写），也绝不 terminate 唤醒下一轮。
    return disposedResult();
  }
  const answers = acceptAnswers(response);
  if (!answers || answers.length !== questions.length) return cancelledResult();
  return {
    content: [{ type: "text", text: askEnvelopeText(questions, answers) }],
    details: { kind: "answers", answers },
  };
}

/** 迟答案注入用的文本（信箱注册表的 `describeResponse`）。 */
export function describeAskResponse(args: unknown, response: unknown): string {
  // supersede / disposed 经注册表到不了这里（都在进程内结算等待者）；仍兜
  // 一层，且绝不回显 PENDING_ACK_TEXT。
  if (isSupersedeResponse(response)) return ASK_CANCELLED_TEXT;
  if (isDisposedResponse(response)) return ASK_DISPOSED_TEXT;
  const questions = questionsFromArgs(args);
  const answers = acceptAnswers(response);
  if (questions && answers && answers.length === questions.length) return askEnvelopeText(questions, answers);
  return ASK_CANCELLED_TEXT;
}

function questionsFromArgs(args: unknown): AskQuestion[] | null {
  if (!isRecord(args)) return null;
  const raw = args.questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions: AskQuestion[] = [];
  for (const q of raw) {
    if (!isRecord(q)) return null;
    const text = q.question;
    if (typeof text !== "string" || text.length === 0) return null;
    questions.push({ question: text, header: "", multiSelect: false, options: [] });
  }
  return questions;
}

// ── 保留标签（卡片拥有它们） ────────────────────────────────────────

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

export function findReservedLabel(
  questions: AskQuestion[],
): { question: number; option: number; label: string } | null {
  for (const [qi, q] of questions.entries()) {
    for (const [oi, option] of q.options.entries()) {
      if (RESERVED_LABELS.has(normalizeLabel(option.label))) {
        return { question: qi, option: oi, label: option.label.trim() };
      }
    }
  }
  return null;
}

// ── schema 与工具 ───────────────────────────────────────────────────

const AskOptionSchema = Type.Object({
  label: Type.String({ description: "Button text, e.g. \"Yes, run the tests\".", minLength: 1, maxLength: 60 }),
  description: Type.String({ description: "What choosing this option means or does.", maxLength: 400 }),
  recommendedReason: Type.Optional(
    Type.String({ description: "When this option is recommended: why.", maxLength: 160 }),
  ),
});

const AskQuestionSchema = Type.Object({
  question: Type.String({
    description: "The question itself, e.g. \"Which database should we use?\".",
    minLength: 1,
    maxLength: 500,
  }),
  header: Type.String({ description: "Very short card title, e.g. \"Database\".", minLength: 1, maxLength: 16 }),
  multiSelect: Type.Optional(Type.Boolean({ description: "Allow choosing several options. Default false." })),
  options: Type.Array(AskOptionSchema, {
    description: "1–4 options; aim for 2–4. Do not author reserved labels like Other.",
    minItems: 1,
    maxItems: 4,
  }),
});

const AskParams = Type.Object({
  questions: Type.Array(AskQuestionSchema, {
    description: "1–4 questions, asked together on one card.",
    minItems: 1,
    maxItems: 4,
  }),
});

type AskParamsValue = Static<typeof AskParams>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeQuestions(raw: unknown): AskQuestion[] {
  const list = Array.isArray(raw) ? raw : [];
  return list.map((item) => {
    const question = isRecord(item) ? item : {};
    const options = Array.isArray(question.options) ? question.options : [];
    return {
      question: String(question.question ?? ""),
      header: String(question.header ?? ""),
      multiSelect: question.multiSelect === true,
      options: options.map((option) => {
        const value = isRecord(option) ? option : {};
        return {
          label: String(value.label ?? ""),
          description: String(value.description ?? ""),
          ...(value.recommendedReason === undefined ? {} : { recommendedReason: String(value.recommendedReason) }),
        };
      }),
    };
  });
}

/** 扩展主体；`bridge` 是装配层为每个会话安装的引用。 */
export function askExtension(bridge: AskExtensionHost) {
  return (_piSettings: unknown): ((pi: ExtensionAPI) => void) => {
    return (pi: ExtensionAPI): void => {
      // 公告条目要经扩展的 appendEntry 写，才会发 entry_appended 给页面。
      // 扩展工厂在资源装配时就执行（早于语义桥就位），所以这里只装写入口。
      bridge.appendEntry = (customType, data) => pi.appendEntry(customType, data);
      pi.registerTool({
        name: ASK_TOOL_NAME,
        label: "Ask the user",
        description:
          "Ask the user 1–4 structured questions and wait for the answers. Each question has a short header and 2–4 options, each with a one-line description and optionally why it is recommended. Prefer this over free-text questions whenever the choice is enumerable: which fix to apply, whether to add a dependency, how to scope a refactor. One call is one round — ask follow-ups in a later call. The user may pick option(s), type a free-form answer, ask to discuss instead, or dismiss the card; the result text tells you which happened. Never author the card's reserved labels (Other, Chat about this, and similar). This tool blocks until the user answers.",
        promptSnippet: "ask the user structured questions with options",
        parameters: AskParams,
        executionMode: "sequential",
        async execute(toolCallId: string, params: AskParamsValue) {
          if (bridge.current === null) {
            return errorResult("No UI is attached to this session; ask the question as plain text instead.");
          }
          const questions = normalizeQuestions(params.questions);
          const reserved = findReservedLabel(questions);
          if (reserved) {
            return errorResult(
              `"${reserved.label}" (question ${reserved.question + 1}, option ${reserved.option + 1}) is reserved for the question card; pick another label.`,
            );
          }
          const response = await bridge.current.ask({ toolCallId, questions });
          return buildAskResult(questions, response);
        },
      });
    };
  };
}

/** 装配层的注册表条目；桥引用按会话建立。 */
export function askExtensionEntry(bridge: AskExtensionHost): ZuExtension {
  return { name: "ask", factory: askExtension(bridge) };
}

// ask 落地第一个交互工具：从这一刻起，信箱的悬空调用修复与待答扫描认识
// `ask_user_question`。
INTERACTIVE_TOOLS[ASK_TOOL_NAME] = { name: ASK_TOOL_NAME, describeResponse: describeAskResponse };

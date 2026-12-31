/**
 * ask_user_question 扩展（基于 pi-durable 的 park + signal）：
 *
 * - 模型调用 → 写入 `piano.ask.pending`（含 taskId/callId/questions）→ 工具 park 在
 *   `AskAnswerSignal` 上（不占进程、无墙钟超时；重启后可续）。
 * - 宿主经频道 `ask.answer` 投递答案 / 忽略；用户直接输入新消息时 sidecar 投
 *   supersede（工具回 ack + terminate，让新输入接管）。
 * - park 中被 abort：`cancel` 钩子清 pending（幂等）。
 * - 子会话只读且无此工具：`subagents` 创建子会话时按名移除，execute 内再加守卫。
 */

import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { clearPendingAsk, PianoAskDoc, setPendingAsk } from "../ask/doc";
import {
  ASK_CANCELLED_TEXT,
  ASK_SUPERSEDED_TEXT,
  ASK_USER_QUESTION_TOOL_NAME,
  AskAnswerSignal,
  askEnvelopeText,
  askSignalKey,
  parseAskQuestions,
  pendingAskOf,
  type AskQuestion,
  type AskResponse,
  type AskResultDetails,
  type PendingAsk,
} from "../ask/types";

export { ASK_USER_QUESTION_TOOL_NAME };

/** 工具实参（parseAskQuestions 校验后以 AskQuestion[] 传入 execute）。 */
interface AskParams {
  questions: AskQuestion[];
}

type AskCheckpoint = {
  createdAt: number;
};

/** 普通 JSON Schema 字面量（durable 校验模型实参；execute 内再做保留标签/边界守卫）。 */
const ASK_PARAMETERS = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      description: "1–4 questions, asked together on one card.",
      minItems: 1,
      maxItems: 4,
      items: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: 'The question itself, e.g. "Which database should we use?".',
            minLength: 1,
          },
          header: {
            type: "string",
            description: 'Very short card title, e.g. "Database".',
            minLength: 1,
          },
          multiSelect: {
            type: "boolean",
            description: "Allow choosing several options. Default false.",
          },
          options: {
            type: "array",
            description: "1–4 options; aim for 2–4. Do not author reserved labels like Other.",
            minItems: 1,
            maxItems: 4,
            items: {
              type: "object",
              properties: {
                label: {
                  type: "string",
                  description: 'Button text, e.g. "Yes, run the tests".',
                  minLength: 1,
                },
                description: {
                  type: "string",
                  description: "What choosing this option means or does.",
                },
                recommendedReason: {
                  type: "string",
                  description: "When this option is recommended: why.",
                },
              },
              required: ["label"],
            },
          },
        },
        required: ["question", "header", "options"],
      },
    },
  },
  required: ["questions"],
} as const;

function parseParams(args: unknown): { ok: true; questions: AskQuestion[] } | { ok: false; message: string } {
  const parsed = parseAskQuestions(args);
  return parsed;
}

function errorResult(message: string): { isError: true; output: [{ type: "text"; text: string }]; details: AskResultDetails } {
  return { isError: true, output: [{ type: "text", text: message }], details: { kind: "error" } };
}

function cancelledResult(): { output: [{ type: "text"; text: string }]; details: AskResultDetails } {
  return { output: [{ type: "text", text: ASK_CANCELLED_TEXT }], details: { kind: "cancelled" } };
}

function supersededResult(): {
  output: [{ type: "text"; text: string }];
  details: AskResultDetails;
  control: { terminate: true };
} {
  return {
    output: [{ type: "text", text: ASK_SUPERSEDED_TEXT }],
    details: { kind: "ack" },
    control: { terminate: true },
  };
}

function answerResult(
  questions: readonly AskQuestion[],
  response: Extract<AskResponse, { action: "accept" }>,
): { output: [{ type: "text"; text: string }]; details: AskResultDetails } {
  if (response.answers.length !== questions.length) {
    // 畸形 accept 按取消处理：一轮必须继续，绝不因协议 bug 卡死
    return cancelledResult();
  }
  return {
    output: [{ type: "text", text: askEnvelopeText(questions, response.answers) }],
    details: { kind: "answers", answers: response.answers },
  };
}

async function clearPendingIfMine(
  api: ToolExecutionApi<AskResultDetails, AskCheckpoint>,
  context: Context,
): Promise<void> {
  const current = await api.snapshot(PianoAskDoc, api.conversationId, context);
  if (pendingAskOf(current)?.callId !== api.callId) return;
  await api.commit(async (tx) => {
    await clearPendingAsk(tx, api.conversationId, api.callId);
  }, context);
}

export function createAskTool(): ToolRegistration {
  return defineTool<AskParams, AskResultDetails, AskCheckpoint>({
    name: ASK_USER_QUESTION_TOOL_NAME,
    description:
      "Ask the user 1–4 structured questions and wait for the answers. Each question has a short header and 1–4 " +
      "options, each with a one-line description and optionally why it is recommended. Prefer this over free-text " +
      "questions whenever the choice is enumerable: which fix to apply, whether to add a dependency, how to scope a " +
      "refactor. One call is one round — ask follow-ups in a later call. The user may pick option(s), type a " +
      "free-form answer, or dismiss the card; the result text tells you which happened. Never author the card's " +
      "reserved labels (Other, Chat about this, and similar). This tool blocks until the user answers.",
    parameters: ASK_PARAMETERS as unknown as AskParams,
    executionMode: "sequential",
    callers: ["model"],
    replay: "safe",
    async execute(args, api, context) {
      const parsed = parseParams(args);
      if (!parsed.ok) return errorResult(parsed.message);
      const questions = parsed.questions;

      // 子会话守卫：子代理不能向用户提问（tools 里也已被移除；这里是兜底）
      if (api.wake === undefined) {
        const parent = await api.commit((tx) => tx.conversation(api.conversationId), context);
        if (parent?.owner !== undefined) {
          return errorResult("Subagents cannot ask the user questions.");
        }
      }

      const key = askSignalKey(api.callId);
      if (api.wake === undefined) {
        const createdAt = await api.commit(async (tx) => {
          const doc = await tx.doc(PianoAskDoc, api.conversationId);
          const existing = pendingAskOf({ pending: doc.pending });
          if (doc.pending !== null && existing?.callId !== api.callId) {
            return { conflict: doc.pending.callId, createdAt: 0 };
          }
          const at = existing?.callId === api.callId ? existing.createdAt : api.now();
          const pending: PendingAsk = {
            callId: api.callId,
            taskId: api.taskId as unknown as number,
            questions,
            createdAt: at,
          };
          await setPendingAsk(tx, api.conversationId, pending);
          return { conflict: undefined, createdAt: at };
        }, context);
        if (createdAt.conflict !== undefined) {
          return errorResult(`Another question is already pending (${createdAt.conflict}).`);
        }
      }

      const state = await api.readSignal(AskAnswerSignal, key, context);
      if (state === undefined) {
        // fresh（或 park 前崩溃重跑）：park 在答案信号上，无墙钟超时
        return {
          kind: "sleep",
          checkpoint: { createdAt: api.checkpoint?.createdAt ?? api.now() },
          signals: [AskAnswerSignal.key(key)],
        };
      }

      await clearPendingIfMine(api, context);
      if (state.kind === "expired") return cancelledResult();
      if (state.value.action === "supersede") return supersededResult();
      if (state.value.action === "cancel") return cancelledResult();
      return answerResult(questions, state.value);
    },
    // park 中被 abort（Stop / 会话中止）：清 pending（幂等；多处路径都调）
    async cancel(_args, api, context) {
      try {
        await clearPendingIfMine(api, context);
      } catch {
        // 清理失败不得升级为任务故障；宿主可经 ask.answer 判 stale 兜底
      }
    },
  });
}

export function createAskExtension(): Extension {
  return defineExtension({
    name: "piano-ask",
    tools: [createAskTool()],
  });
}

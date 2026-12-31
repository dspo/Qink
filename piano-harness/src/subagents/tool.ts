/**
 * `subagent` 工具（二期 #2）：为每次调用建一个任务持有的独立子会话，提交 prompt
 * 并 park 等待其收束（durable：信号 SubmissionSettled + memo 记子会话 id，重启后
 * 可续）。隔离：子会话的 tools 去掉 subagent（一层隔离）；工具内另有守卫，父会话
 * 已是子会话（ConversationRecord.owner 在场）时直接拒绝。
 *
 * 建成后先 api.details({ status: "running" })，宿主边跑边开只读页签；醒来读子会话
 * 最终回答与 usage 组结果（details 见 types.ts，契约勿改）。cancel() 把子会话一并
 * abort——调度器的级联也会兜底，这里只是提前收手。
 */

import {
  SubmissionSettled,
  configure,
  defineTool,
  type ConversationId,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { ASK_USER_QUESTION_TOOL_NAME } from "../ask/types";
import { truncateTitle, writeTitle } from "../server/meta";
import { readChildAnswer, readChildUsage } from "./read";
import {
  SUBAGENT_MEMO_CHILD,
  subagentSignalKey,
  subagentTitle,
  settleStatus,
  type SubagentCheckpoint,
  type SubagentDetails,
  type SubagentParams,
} from "./types";

export const SUBAGENT_TOOL_NAME = "subagent";

/** durable 的 AgentChange.tools.remove 运行时只读 `.name`；类型收口在这一个 helper。 */
function removeToolByName(name: string): ToolRegistration {
  return { name } as unknown as ToolRegistration;
}

/** pi-schema 未直依（不在 piano-harness 声明里），parameters 用普通 JSON Schema；durable 校验后 execute 里断言 SubagentParams。 */
const SUBAGENT_PARAMETERS = {
  type: "object",
  properties: {
    prompt: { type: "string", description: "交给子代理的完整任务描述（子会话独立上下文，看不到父会话内容）" },
    title: { type: "string", description: "子会话标题（宿主侧页签显示）；缺省用 prompt 截断" },
    model: {
      type: "object",
      properties: { provider: { type: "string" }, modelId: { type: "string" } },
      required: ["provider", "modelId"],
      description: "覆盖子代理模型；缺省继承当前会话的模型",
    },
  },
  required: ["prompt"],
} as const;

/** 组最终结果：读子会话回答/usage，按 settled 状态落 details 四态。 */
async function settle(
  api: ToolExecutionApi<SubagentDetails, SubagentCheckpoint>,
  context: Context,
  parts: { conversationId: number; title: string; startedAt: number },
): Promise<{
  isError?: boolean;
  output?: [{ type: "text"; text: string }];
  details?: SubagentDetails;
}> {
  const { conversationId, title, startedAt } = parts;
  const child = conversationId as ConversationId; // branded id 线上就是数字（memo/checkpoint 存的是 number）
  // 信号值 = 子会话提交的 settled 记录（建提交时 notify 铸成，唤醒时消费）
  const state = await api.readSignal(SubmissionSettled, subagentSignalKey(api.callId), context);
  if (state === undefined || state.kind !== "value") {
    return {
      isError: true,
      output: [{ type: "text", text: "子会话落定信号缺失（未 park 在该键上或已被消费）。" }],
      details: { kind: "subagent", conversationId, title, status: "error" },
    };
  }
  const settled = state.value;
  const status = settleStatus(settled.status, settled.reason);
  const read = await api.commit(async (tx) => ({
    text: await readChildAnswer(tx, child),
    usage: await readChildUsage(tx, child),
  }), context);
  const durationMs = api.now() - startedAt;
  const details: SubagentDetails = {
    kind: "subagent",
    conversationId,
    title,
    status,
    durationMs,
    ...(read.usage !== undefined ? { usage: read.usage } : {}),
  };
  if (status === "done") {
    return {
      output: [{ type: "text", text: read.text !== "" ? read.text : "子会话已完成，但没有文本回答。" }],
      details,
    };
  }
  return {
    isError: true,
    output: [{ type: "text", text: `子会话未回答${settled.reason !== undefined ? `（${settled.reason}）` : ""}。` }],
    details,
  };
}

export function createSubagentTool(): ToolRegistration {
  const tool = defineTool<SubagentParams, SubagentDetails, SubagentCheckpoint>({
    name: SUBAGENT_TOOL_NAME,
    description:
      "Dispatch a subagent: runs the prompt in an independent child conversation (fresh context, same model and tools minus this one) and returns its final answer. Use for self-contained subtasks whose exploration should not pollute this conversation.",
    // 普通 JSON Schema（durable 按它校验模型实参）；类型收口在 SubagentParams 断言
    parameters: SUBAGENT_PARAMETERS as unknown as SubagentParams,
    async execute(args, api, context) {
      const params = args as SubagentParams;
      const title = subagentTitle(params, truncateTitle);
      const key = subagentSignalKey(api.callId);
      const childId = await api.memo<number>(SUBAGENT_MEMO_CHILD, context);
      const checkpoint = api.checkpoint as SubagentCheckpoint | undefined;
      const conversationId = childId ?? checkpoint?.conversationId;

      // 醒来（park 后重启/信号到达的重入）：子会话 id 从 memo/checkpoint 恢复，直接结算
      if (api.wake !== undefined && conversationId !== undefined) {
        return await settle(api, context, { conversationId, title, startedAt: checkpoint?.startedAt ?? api.now() });
      }

      // 一层隔离守卫：调用方已是子会话（owner 在场）→ 拒绝（此时尚无子会话，details 省略）
      const parent = await api.commit((tx) => tx.conversation(api.conversationId), context);
      if (parent?.owner !== undefined) {
        return {
          isError: true,
          output: [{ type: "text", text: "子代理不能再派生子代理：只有一层隔离。" }],
        };
      }

      const startedAt = api.now();
      // 创建提交：ownership 落在本工具任务上（abort 级联随之收子会话）；与
      // Harness.createConversation 同序——创建钩子（含 owner agent 拷贝、piano.meta）
      // 之后 configure（model 覆盖 + tools 去掉 subagent），最后写标题。
      let created: number | undefined;
      try {
        created = (await api.commit(async (tx) => {
          const record = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
          await configure(tx, record.id, {
            ...(params.model !== undefined ? { model: { ...params.model } } : {}),
            // 一层隔离 + 交互隔离：子会话不可再派生子代理，也不能向用户提问
            tools: {
              remove: [tool, removeToolByName(ASK_USER_QUESTION_TOOL_NAME)],
            },
          });
          await writeTitle(tx, record.id, title);
          return record.id;
        }, context)) as number;
        await api.memo<number>(SUBAGENT_MEMO_CHILD, created, context);
        await api.details({ kind: "subagent", conversationId: created, title, status: "running" }, context);
        const handle = await api.conversation(created as ConversationId, context);
        if (handle === undefined) throw new Error(`子会话句柄缺失：${created}`);
        // notify：子会话提交落定时把 settled 记录投给本工具任务，唤醒下面的 park
        await handle.submit({ type: "input", content: params.prompt, notify: { taskId: api.taskId, key } }, context);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          output: [{ type: "text", text: `子会话派发失败：${message}` }],
          ...(created !== undefined
            ? { details: { kind: "subagent", conversationId: created, title, status: "error" } satisfies SubagentDetails }
            : {}),
        };
      }
      // park：不占 invocation，宿主会话可继续排队/落定推送；重启后凭 memo+checkpoint 续
      return { kind: "sleep", checkpoint: { conversationId: created, startedAt }, signals: [SubmissionSettled.key(key)] };
    },
    // park 中被 abort：子会话一并收手（调度器级联兜底，这里只求及时）
    async cancel(_args, api, context) {
      const childId = await api.memo<number>(SUBAGENT_MEMO_CHILD, context).catch(() => undefined);
      if (childId === undefined) return;
      const handle = await api.conversation(childId as ConversationId, context).catch(() => undefined);
      if (handle === undefined) return;
      await handle.abort(context).catch(() => undefined);
    },
  });
  return tool;
}

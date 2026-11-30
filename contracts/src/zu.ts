/**
 * 扩展层 `_zu/*` 的线上类型（docs/pi-harness-protocol.md §4.3）。
 *
 * 目前只有模型发起的结构化提问：`_zu/ask/pending` 拉取待答、`_zu/ask/answer`
 * 投递答案。推送不造命令——问题以 `zu.ask` 自定义条目经原生
 * `entry_appended` 到达页面（Q35），所以这里没有「创建提问」。
 *
 * 形状与 pi-harness/src/extensions/ask.ts 逐字段对齐；本包只看不依赖
 * harness，照 Pi 信纸的转出风格手写镜像。
 */

/** 一个选项：按钮文字、一行说明、可选的推荐理由 */
export interface AskOption {
  label: string;
  description: string;
  recommendedReason?: string;
}

/** 一道题：题干、很短的卡标题、能否多选、1–4 个选项 */
export interface AskQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: AskOption[];
}

/** 页面 → 后端的一道答案 */
export type AskAnswer =
  | { kind: "option"; labels: string[]; /** 打字的补充说明，与所选并存。 */ text?: string }
  | { kind: "custom"; text: string }
  | { kind: "discuss"; notes: string; /** 用户倾向的选项。 */ labels?: string[] };

/** `_zu/ask/answer` 的 response 值 */
export type AskResponse =
  | { action: "accept"; answers: AskAnswer[] }
  | { action: "cancel" }
  | { action: "supersede" };

/** 待答记录：信箱扫描出的一个停车调用（`args.questions` 供画卡） */
export interface PendingAskRecord {
  toolCallId: string;
  args: { questions: AskQuestion[] };
}

/** `_zu/ask/pending` 命令；`id` 由 RpcClient 补 */
export interface AskPendingCommand {
  type: "_zu/ask/pending";
  id?: string;
}

/** `_zu/ask/answer` 命令；`id` 由 RpcClient 补 */
export interface AskAnswerCommand {
  type: "_zu/ask/answer";
  id?: string;
  toolCallId: string;
  response: AskResponse;
}

/** 前端可能发出的 `_zu/*` 命令 */
export type ZuCommand = AskPendingCommand | AskAnswerCommand;

/** `_zu/ask/pending` 应答的 data */
export interface AskPendingData {
  asks: PendingAskRecord[];
}

/** 一条落定答案的去向：活等待、迟答案/收据、或没有对应的停车提问 */
export type AskDelivery = "live" | "late" | "none";

/** `_zu/ask/answer` 应答的 data */
export interface AskAnswerData {
  delivered: AskDelivery;
}

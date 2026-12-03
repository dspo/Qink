/**
 * 对话批注尾块在宿主侧的取用。契约本体（形状、限额、解析）在
 * `@steer/pi-contracts` 的 userselect——这里只是 runtime 的取用面：
 * prompt 消息里的尾块原样进 session（模型上下文保留结构化可读形式），
 * 只有标题生成要剥掉（titleFromInput 吃的是可见正文，不吃 JSON）。
 */
import { parseUserSelectTail } from "@steer/pi-contracts";

/** 标题等「拿可见正文」的消费方用的消息：剥掉 userselect 尾块后的正文 */
export function visiblePromptOf(message: string): string {
  return parseUserSelectTail(message).visible;
}

/** prompt 消息里的批注引用（形状校验过）；没有尾块就是空数组 */
export function quotesOfPrompt(message: string) {
  return parseUserSelectTail(message).quotes;
}

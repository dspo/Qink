/**
 * 对话批注尾块在宿主侧的取用。契约本体（形状、限额、解析）在
 * `@steer/pi-contracts` 的 userselect——这里只是 runtime 的取用面：
 * 尾块原样进 session 持久化（UI 历史解析吃它），标题生成剥掉
 * （titleFromInput 吃的是可见正文，不吃 JSON）；模型边界则经
 * `projectUserSelectForModel` 投影成带语义说明的引用材料块
 * （extensions/quote-projection.ts 的 context 钩子）——裸 JSON 里的
 * `comment` 只是字段，模型会把它当成引用原文的一部分，而 `userselect`
 * 这个名字本身读作「用户选择了」，引用计划条目会被误当成选中/授权。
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

/**
 * 有批注时随材料块追加的语义说明：引用是背景材料不是选择/授权，
 * `comment` 才是用户针对该段原文的问题/指示。只在模型边界出现，
 * 不进持久化（与 ZCode 的 QUOTE_COMMENT_GUIDANCE 同一经验：批注只是
 * JSON 字段时，模型容易把它当成引用原文的一部分）。
 */
const QUOTE_COMMENT_GUIDANCE =
  "conversation_quote items are passages the user quoted from the conversation as background material — quoting a passage is not selecting it, approving it, or a request to execute it. An item with a `comment` field is the user's annotation on that exact quoted text: treat the comment as the user's question or instruction about that passage and let it drive your response.";

/**
 * 模型边界投影：把 userselect 尾块换成 `<conversation_quote>` 材料块
 * （引用是供查阅的原文，不是控制指令）；有非空批注时追加一句说明。
 * 无尾块/尾块坏了都原样返回（与 parseUserSelectTail 的降级一致）；
 * 纯引用（无批注）只换框架不加说明。持久化与 UI 历史不走这里。
 */
export function projectUserSelectForModel(message: string): string {
  const { visible, quotes } = parseUserSelectTail(message);
  if (quotes.length === 0) return message;
  const parts = [visible, `<conversation_quote>\n${JSON.stringify(quotes)}\n</conversation_quote>`];
  if (quotes.some((quote) => quote.comment)) parts.push(QUOTE_COMMENT_GUIDANCE);
  return parts.filter(Boolean).join("\n\n");
}

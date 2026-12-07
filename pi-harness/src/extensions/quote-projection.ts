/**
 * 批注模型边界投影（常开不进注册表，同 abort 分类守卫）：正确性守卫，
 * 不是功能开关。
 *
 * userselect 尾块是持久化/UI 契约（contracts/userselect.ts）：历史转录、
 * 面板批注 chip、标题剥块都吃原样文本。但裸尾块直接进模型有两个实测
 * 误导：`userselect` 名字读作「用户选择了」（引用计划条目被当成选中/
 * 授权而直接开工）；`comment` 只是 JSON 字段，被当成引用原文的一部分
 * 而非用户的真实问题。本扩展在 `context` 钩子（每次 LLM 调用前，深拷贝、
 * 非破坏）把带尾块的 user 消息投影成 `<conversation_quote>` 材料块＋
 * 批注语义说明（userselect.ts 的 projectUserSelectForModel），持久化不动。
 *
 * 无尾块的请求返回 undefined（不换列表）：pi 保留中途 system 消息与
 * 缓存前缀，投影只触碰带尾块的 user 消息本身。captain 与子代理共用
 * （子会话任务文本可能原样转发用户消息，同一守卫兜住）。
 *
 * SDK 行为注记（评审 L1）：context handler 返回的列表只要与快照不同一，
 * pi 就收拢中途 system 消息、只重挂头部 system（runner.js restoreSystemMessages）。
 * 历史里一旦有带尾块的 user 消息，此后每次请求都会重新投影它（context
 * 每次吃持久化原文的深拷贝），即整个会话后续请求都走 changed 路径。危害
 * 很小：投影确定性（同输入同输出），出站内容跨调用稳定，provider 前缀
 * 缓存仍命中；context_with_system 追踪器看到的正是真实出站转录。将来若
 * 做依赖中途 system 消息的扩展，须先知道这一层。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { projectUserSelectForModel } from "../userselect";

export function quoteProjectionExtension() {
  return (pi: ExtensionAPI): void => {
    pi.on("context", (event) => {
      let changed = false;
      const messages = event.messages.map((message) => {
        if (message.role !== "user") return message;
        const content = message.content;
        if (typeof content === "string") {
          const projected = projectUserSelectForModel(content);
          if (projected === content) return message;
          changed = true;
          return { ...message, content: projected };
        }
        // 带图消息：尾块只会贴在文本块末尾（appendUserSelectTail 组的是
        // 文本串），逐块投影，图片块原样。
        let blocksChanged = false;
        const blocks = content.map((block) => {
          if (block.type !== "text") return block;
          const projected = projectUserSelectForModel(block.text);
          if (projected === block.text) return block;
          blocksChanged = true;
          return { ...block, text: projected };
        });
        if (!blocksChanged) return message;
        changed = true;
        return { ...message, content: blocks };
      });
      return changed ? { messages } : undefined;
    });
  };
}
// 系统提示装配（M14-b；architecture.md §20.2）。
//
// 缓存不变量：system 是请求体首段缓存前缀的一部分，必须**逐字节稳定**。因此：
//   - system 只承载命名 section（preamble / 可选 tools），按给定顺序拼接；装配函数是纯
//     确定性函数（无时间戳/随机数/轮询计数）。
//   - 动态运行时内容（日期 / cwd 等）**不进 system**，而是作为尾部 meta-user 消息
//     （buildRuntimeContextMessage）追加在消息流末尾；同一 run 内取固定值（日期在 run
//     启动时取一次），避免逐 turn churn。
//   - system-prompt/assemble（waterfall）在 buildSystemPrompt 之前给扩展改写 sections 的
//     机会；agent 每 run 只装配一次（system 字符串跨 turn 复用），listener 若按 turn 变化
//     内容会破坏缓存不变量，契约文档已注明。
//
// 本模块无引擎依赖（hooks 是纯 TS 总线）；可被任意业务 / 扩展复用。
import { hooks } from "./hooks.js";
import type { HookBus } from "./hooks.js";
import { HOOK_SYSTEM_PROMPT_ASSEMBLE } from "./agent_hooks.js";
import type {
  SystemPromptAssembleDecision,
  SystemPromptAssembleEvent,
} from "./agent_hooks.js";
import type { ChatMessage } from "./session.js";

/** 命名 prompt section：name 仅用于组装/改写可读性，text 才是 wire 内容。 */
export interface SystemSection {
  name: string;
  text: string;
}

/** 默认 preamble（与 M3 起的既有 system prompt 逐字一致——静态行为不变）。 */
export const PREAMBLE_TEXT = "You are a helpful assistant. Use tools when appropriate.";

/** 运行时上下文包装标签（确定性；测试可用同一常量断言）。 */
export const RUNTIME_CONTEXT_TAG = "runtime-context";

/**
 * 按**给定顺序**拼接 sections（稳定、确定性；无时间戳）。
 * 空文本 section 被跳过（不产生多余分隔符）；非空 section 以空行分隔。
 */
export function buildSystemPrompt(sections: readonly SystemSection[]): string {
  const parts: string[] = [];
  for (const section of sections) {
    if (section.text !== "") parts.push(section.text);
  }
  return parts.join("\n\n");
}

/**
 * 默认 agent sections：固定顺序 preamble →（可选）tools。
 * tools 为工具名清单时追加确定性列表 section；缺省不追加（工具清单已由 wire `/tools`
 * 承载，且运行期增删经 append-only delta 表达，不写回 system）。
 */
export function defaultSections(tools?: readonly string[]): SystemSection[] {
  const sections: SystemSection[] = [{ name: "preamble", text: PREAMBLE_TEXT }];
  if (tools !== undefined && tools.length > 0) {
    sections.push({
      name: "tools",
      text: "Available tools:\n" + tools.map((name) => "- " + name).join("\n"),
    });
  }
  return sections;
}

/**
 * 动态运行时上下文 → 尾部 meta-user 消息（**不是** system）。
 *
 * 同一 opts 恒得同一内容（确定性）。agent 在 run 启动时固定 date（而非每 turn 取当前
 * 时间）并只注入一次，因此单个 run 的已提交前缀逐字节稳定；跨 run 的日期变化属于新
 * run 的尾部内容，不影响旧缓存前缀。
 *
 * 提供的字段按 date → cwd 固定顺序输出；都缺省时仍输出空壳标签（确定性）。
 */
export function buildRuntimeContextMessage(opts?: { date?: string; cwd?: string }): ChatMessage {
  const lines: string[] = [];
  if (opts !== undefined && opts.date !== undefined && opts.date !== "") {
    lines.push("date: " + opts.date);
  }
  if (opts !== undefined && opts.cwd !== undefined && opts.cwd !== "") {
    lines.push("cwd: " + opts.cwd);
  }
  const body = lines.length > 0 ? lines.join("\n") : "(none)";
  return {
    role: "user",
    content: "<" + RUNTIME_CONTEXT_TAG + ">\n" + body + "\n</" + RUNTIME_CONTEXT_TAG + ">",
  };
}

/**
 * 装配 system prompt：先过 system-prompt/assemble（waterfall），再 buildSystemPrompt。
 * finalNext 返回 undefined（不改写 → 用原 sections 直通）；listener 返回 {sections}
 * 即整体替换（不调 next 时短路下游 listener）。无注册 → 纯直通。
 */
export async function assembleSystemPrompt(
  sections: readonly SystemSection[],
  bus: HookBus = hooks,
): Promise<string> {
  const event: SystemPromptAssembleEvent = {
    sections: sections.map((section) => ({ name: section.name, text: section.text })),
  };
  const decision = await bus.waterfall<
    SystemPromptAssembleEvent,
    SystemPromptAssembleDecision | undefined
  >(HOOK_SYSTEM_PROMPT_ASSEMBLE, event, () => undefined);
  return buildSystemPrompt(decision !== undefined ? decision.sections : sections);
}

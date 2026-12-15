/**
 * 给会话的命名 prompt 节，字节稳定。
 *
 * 机制：pi 在每次 provider 请求前触发 `before_agent_start`，把可变的
 * `event.systemPromptOptions.sections` 交给每个处理器。pi 逐个命名节与
 * 转录里的 system 消息做 diff，所以只写一节就等于只发一节的补丁——prompt
 * 的其余部分（以及 provider 的前缀缓存）原样不动。
 *
 * 这个工厂守两条铁律，原因如下：
 * 1. `text` 在调用点是 module-level `const`。它随每次请求上行；任何动态内容
 *    （cwd、时间、会话状态、活列表）都会逐轮悄悄击穿 provider 缓存。
 * 2. 处理器故意不 return。`BeforeAgentStartEventResult` 允许用
 *    `systemPrompt` 替换整份 prompt；那样会丢掉全部命名节（包括我们的），
 *    并强制整份 prompt 重渲染。
 *
 * 节名全局唯一，跟随 `zu-<concern>`（这里是 `zu-dispatch`；后续消费者
 * 预留 `zu-artifacts`、`zu-todos`）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** 可选日志；同名覆盖时一行一条。 */
type SectionLog = (line: string) => void;

/**
 * 子代理 run 的缺省 wall-clock 上限（分钟）：看门狗（subagents.ts）与
 * 模型可见文案同源，数字只在这里改；测试钉住它与 AGENTS.md 的一致性。
 */
export const DEFAULT_TIMEOUT_MINUTES = 60;

/**
 * 派发规则——命名节机制的第一个消费者。故意用 module-level const：它随
 * 每次请求上行，任何修改（或插值）都会让这一节的 provider 前缀缓存失效。
 * 插值只允许模块级常量（如 DEFAULT_TIMEOUT_MINUTES），不得引入运行期状态。
 */
export const DISPATCH_RULE =
  "A question one `read` can answer is not a delegation. When you do dispatch, give the subagent the full task context, not a pointer to it. " +
  "Waiting is a harness primitive, not a shell command: never occupy a foreground tool call just to pass time or watch for an external event (sleep, watch, poll loops — the test is intent, not the command name); a busy turn cannot receive completions. " +
  "To wait on a dispatched run, pass `wait: true` on that dispatch; otherwise finish your turn — a run that ends on its own (settled, failed, timed out, or turn cap exceeded) is delivered as a message that wakes you, while a run stopped by the user from the UI is recorded but does not wake you (check `list_agents` next turn). " +
  `Every dispatched run has a wall-clock cap (\`timeout_minutes\` in the agent definition frontmatter, ${DEFAULT_TIMEOUT_MINUTES} minutes by default) and a max_turns budget; hitting them ends the run with verdict \`timeout\` (a timeout reply names its transcript path) or \`turn cap exceeded\`. ` +
  "Wait for the subagent's reply before inspecting its worktree, branch or commits: the workspace is a work in progress while the run is live.";

/**
 * 注册一个常开的 prompt 节。工厂不做任何插值，处理器只写
 * `event.systemPromptOptions.sections[section]`；事件上别的字段既不读也不写。
 */
export function promptSectionExtension(section: string, text: string, log?: SectionLog) {
  return (pi: ExtensionAPI): void => {
    pi.on("before_agent_start", (event) => {
      const sections = event.systemPromptOptions?.sections;
      if (!sections || typeof sections !== "object") return;
      const previous = sections[section];
      sections[section] = text;
      if (previous !== undefined && previous !== text) {
        // 同名重注册：后写者赢。记日志而不抛——资源重载可能合法地再跑一次
        // 这个工厂。
        log?.(`prompt section "${section}" overwritten by a later registration`);
      }
      // 故意不 return：返回的 systemPrompt 会替换本轮整份 prompt，丢掉
      // 全部命名节（包括我们的）。
    });
  };
}

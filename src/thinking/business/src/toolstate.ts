// 工具装载态跟踪（M14-b；architecture.md §20.2/§20.3「工具增删」）。
//
// 缓存不变量：wire `/tools` 数组是**固定缓存前缀**，断点打在末位 tool。运行期工具增删
// 绝不改写该数组，而是以 append-only 内容块（tool_removal / tool_addition）追加到消息流
// 尾部——前缀缓存因此在每次装载变更后仍然存活。
//
// 本模块是纯 TS 子strate（只依赖 ./tools 与 ./session 的类型），无引擎依赖、可单测：
//   - ToolStateTracker：持有 INITIAL 工具清单（缓存前缀）与「上次已持久化」快照，
//     update(current) 计算相对上次的增量；同名定义变更按「移除旧声明 + 追加新声明」表达
//     （append-only 语义下唯一可表达的重定义方式）。
//   - toolDeltaBlocks / buildToolDeltaMessage：把增量还原为尾部 user 消息内容块
//     （顺序恒为：先 removals，后 additions——重定义因此先删旧名再添新声明）。
import type { ChatMessage, ToolAdditionBlock, ToolRemovalBlock } from "./session.js";
import type { AnthropicTool } from "./tools.js";

/** 一次装载变更（相对上次已持久化状态）。 */
export interface ToolDelta {
  /** 新增（或同名重定义后的新声明）工具。 */
  added: AnthropicTool[];
  /** 被移除的工具名（同名重定义也会出现在这里，先删后加）。 */
  removed: string[];
  /** added/removed 任一非空。 */
  changed: boolean;
}

/** 内容块顺序：removals 先于 additions（同一次 update 里的重定义先删旧名）。 */
export type ToolDeltaBlock = ToolRemovalBlock | ToolAdditionBlock;

// 工具声明指纹：name + description + input_schema 的确定性 JSON。
// 同一对象形状的输入恒得同一字符串；仅用于「是否变化」判定，不参与 wire 输出。
function toolSignature(tool: AnthropicTool): string {
  return JSON.stringify([tool.name, tool.description, tool.input_schema]);
}

// 浅拷贝工具声明数组（共享 input_schema 引用；注册表侧约定声明只读）。
function cloneTools(tools: readonly AnthropicTool[]): AnthropicTool[] {
  return tools.map((tool) => ({ ...tool }));
}

/**
 * 工具装载态跟踪器（每个 run 一个）。
 *
 * 不变量：
 * - `initialTools` 是本次 run 首个请求的 tools 数组，**永不改变**（缓存前缀）。
 * - `update(currentTools)` 只与「上次已持久化」比较；同一输入重复调用第二次起 changed=false
 *   （已沉淀的增量不会重复表达）。
 * - `diverged` 一旦为 true 即保持 true：调用方此后必须继续用 initialTools 构造 wire
 *   tools 数组（即使当前集合又回到初始——回到初始同样以 delta 表达，绝不重写数组）。
 */
export class ToolStateTracker {
  private readonly initial: AnthropicTool[];
  private last = new Map<string, string>();
  private current: AnthropicTool[];
  private divergedFlag = false;

  constructor(initialTools: readonly AnthropicTool[]) {
    this.initial = cloneTools(initialTools);
    this.current = cloneTools(initialTools);
    for (const tool of this.initial) this.last.set(tool.name, toolSignature(tool));
  }

  /** 缓存前缀（首个请求的 tools 数组；固定不变）。 */
  get initialTools(): readonly AnthropicTool[] {
    return this.initial;
  }

  /** 最近一次 update 看到的工具集合（无变更时即 initial 的拷贝）。 */
  get currentTools(): readonly AnthropicTool[] {
    return this.current;
  }

  /** 是否已发生过任何装载变更（true 后 wire tools 恒用 initialTools）。 */
  get diverged(): boolean {
    return this.divergedFlag;
  }

  /**
   * 计算相对上次已持久化状态的增量，并推进快照。
   * 同名但定义（description/input_schema）不同 → removed + added 同时携带该名。
   */
  update(currentTools: readonly AnthropicTool[]): ToolDelta {
    const next = new Map<string, string>();
    for (const tool of currentTools) next.set(tool.name, toolSignature(tool));

    const added: AnthropicTool[] = [];
    const removed: string[] = [];
    for (const tool of currentTools) {
      const signature = toolSignature(tool);
      const previous = this.last.get(tool.name);
      if (previous === undefined) {
        added.push(tool);
      } else if (previous !== signature) {
        // 同名重定义：先移除旧声明，再追加新声明（append-only 唯一可表达方式）。
        removed.push(tool.name);
        added.push(tool);
      }
    }
    for (const name of this.last.keys()) {
      if (!next.has(name)) removed.push(name);
    }

    this.last = next;
    this.current = cloneTools(currentTools);
    const changed = added.length > 0 || removed.length > 0;
    if (changed) this.divergedFlag = true;
    return { added, removed, changed };
  }
}

/** 把一次装载变更还原为 append-only 内容块（removals 在前，additions 在后）。 */
export function toolDeltaBlocks(
  additions: readonly AnthropicTool[],
  removals: readonly string[],
): ToolDeltaBlock[] {
  const blocks: ToolDeltaBlock[] = [];
  for (const name of removals) blocks.push({ type: "tool_removal", name });
  for (const tool of additions) {
    blocks.push({
      type: "tool_addition",
      name: tool.name,
      description: tool.description,
      input_schema: tool.input_schema,
    });
  }
  return blocks;
}

/** 装载变更 → 尾部 user 消息；无增量 → null（静态工具集不产生任何消息）。 */
export function buildToolDeltaMessage(
  additions: readonly AnthropicTool[],
  removals: readonly string[],
): ChatMessage | null {
  const blocks = toolDeltaBlocks(additions, removals);
  if (blocks.length === 0) return null;
  return { role: "user", content: blocks };
}

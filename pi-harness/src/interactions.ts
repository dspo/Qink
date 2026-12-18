/**
 * 交互工具信箱：停车 ack、
 * 重启修复、迟答案注入。
 *
 * 交互工具（首个是 ask_user_question）不一定能立刻回答。它不阻塞一轮等用户
 * 打字，而是把调用**停车**：本轮以一条 pending-ack 的 toolResult 收尾
 * （`terminate: true`），问题以 `zu.ask` 自定义条目公告在会话文件里；答案稍后
 * 到达——要么唤醒活着的等待者，要么（重启之后）作为一条独立消息注入回对话。
 *
 * 停车标记的实证（pi 1.5.0，1.10.0 复核仍成立）：toolResult 的 `details` 确实会落进会话文件，
 * 重开时经 `SessionManager.buildSessionProjection()` 回读。所以主标记是
 * `details.kind === "ack"`（PENDING_ACK_DETAILS），另以内容文本全等
 * （PENDING_ACK_TEXT，恰好一个文本块）兜底那些丢了 details 的写入者。
 * ask 工具不得回显这段文字——它被保留为标记。
 */

import type { SessionEntry, SessionManager, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

/** 会话消息的类型（根入口不导出 AgentMessage，从条目上取） */
type Message = SessionMessageEntry["message"];
/** appendMessage 接受的类型（模型消息；不含分支摘要等只读投影消息） */
type AppendableMessage = Parameters<SessionManager["appendMessage"]>[0];

/** 停车的工具调用在未回答时返回给模型的 ack。 */
export const PENDING_ACK_TEXT =
  "The user has not answered yet. Continue without it; the answer will arrive as its own message.";

/** 落在这条 ack toolResult 上；重启时的主标记（见文件头）。 */
export const PENDING_ACK_DETAILS = { kind: "ack" } as const;

export interface InteractiveTool {
  /** 工具注册时用的名字（`pi.registerTool` 的 name）。 */
  name: string;
  /** 重启侧：把落盘的答案渲染成模型可读文本。 */
  describeResponse(args: unknown, response: unknown): string;
}

/**
 * 交互工具形状的注册表，按工具名键。ask 扩展在自己的模块底部登记
 * `ask_user_question`；在它加载之前，各修复与待答扫描对空表都是 no-op。
 */
export const INTERACTIVE_TOOLS: Record<string, InteractiveTool> = {};

/** 提问工具开始等待前写入的自定义条目。 */
export const ASK_ANNOUNCE_TYPE = "zu.ask";
/** 答案落定后写入的收据（迟答案注入的幂等凭据）。 */
export const ASK_ANSWER_TYPE = "zu.ask.answer";
/** 迟答案作为一条对话消息注入时用的类型（display:true）。 */
export const TOOL_RESPONSE_TYPE = "zu.tool-response";
/** 被用户打字取代的等待以这个哨兵结算；工具据此回 ack。 */
export const SUPERSEDE_RESPONSE = { action: "supersede" } as const;

/**
 * 会话被主动关闭（gracefulDispose）时对待答提问的取消哨兵：与 SUPERSEDE
 * 同一落定路径（收据 + 唤醒活等待者），但语义是「会话关闭，提问作废」而非
 * 「打字接管」。带 `reason` 与页面侧用户自己关卡（`{action:"cancel"}`）区分。
 */
export const DISPOSED_RESPONSE = { action: "cancel", reason: "disposed" } as const;

/**
 * 按值判断 supersede 哨兵：跨线到达时是刚 parse 出来的新对象，引用相等会
 * 漏掉。这个值被保留——真实的 ask 答案（option/custom/discuss）不带 `action`。
 */
export function isSupersedeResponse(response: unknown): boolean {
  return isRecord(response) && response.action === "supersede";
}

/** 按值判断 dispose 取消哨兵（同上：跨线对象按值判）。 */
export function isDisposedResponse(response: unknown): boolean {
  return isRecord(response) && response.action === "cancel" && response.reason === "disposed";
}

interface ToolCallRef {
  id: string;
  name: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function messageOf(entry: SessionEntry): Message | undefined {
  return entry.type === "message" ? entry.message : undefined;
}

function toolCallsOf(message: Message | undefined): ToolCallRef[] {
  if (!isRecord(message)) return [];
  // 从宽形状取内容：直接读联合类型成员会被收窄成该成员的 content 类型
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  const calls: ToolCallRef[] = [];
  for (const block of content) {
    if (
      isRecord(block) &&
      block.type === "toolCall" &&
      typeof block.id === "string" &&
      typeof block.name === "string"
    ) {
      calls.push({ id: block.id, name: block.name });
    }
  }
  return calls;
}

/**
 * 会话文件的活跃分支，裁到活跃尾：最近一条 compaction / branch_summary
 * 之后的全部条目。修复与待答扫描只看这里——已经被摘要掉的停车调用不再在
 * 模型的转录里，在压缩条目之后补 toolResult 只会得到没有对应调用的孤儿结果。
 */
function branchTail(manager: SessionManager): { branch: SessionEntry[]; tail: SessionEntry[] } {
  const branch = manager.getBranch();
  let tailStart = 0;
  for (let index = 0; index < branch.length; index++) {
    const type = branch[index]!.type;
    if (type === "compaction" || type === "branch_summary") tailStart = index + 1;
  }
  return { branch, tail: branch.slice(tailStart) };
}

/** 停车的 toolResult：ack details，或保留的 ack 文本。 */
export function isPendingAck(message: unknown): boolean {
  if (!isRecord(message) || message.role !== "toolResult") return false;
  if (isRecord(message.details) && message.details.kind === "ack") return true;
  // 兜底标记：恰好是保留文本、一个文本块。主标记 details.kind 已实证扛过重启。
  const content = message.content;
  return (
    Array.isArray(content) &&
    content.length === 1 &&
    isRecord(content[0]) &&
    content[0].type === "text" &&
    content[0].text === PENDING_ACK_TEXT
  );
}

/**
 * 重启修复：活跃尾的最后一条 assistant 条目可能带着没有 toolResult 的停车
 * 交互调用（进程在等待时死掉）。给每个补一条 pending-ack toolResult，让下
 * 一轮拿到合法转录。按构造幂等——已有任何 toolResult 的调用不动，非交互
 * 调用永不修复（它们的缺席另有原因，不要猜）。
 *
 * 返回补了几条 ack。
 */
export function repairDanglingInteractiveCalls(
  manager: SessionManager,
  interactive: Record<string, InteractiveTool>,
): number {
  const { tail } = branchTail(manager);
  let assistantIndex = -1;
  for (let index = tail.length - 1; index >= 0; index--) {
    if (messageOf(tail[index]!)?.role === "assistant") {
      assistantIndex = index;
      break;
    }
  }
  if (assistantIndex < 0) return 0;
  const calls = toolCallsOf(messageOf(tail[assistantIndex]!)).filter((call) => Boolean(interactive[call.name]));
  if (calls.length === 0) return 0;
  const answered = new Set<string>();
  for (let index = assistantIndex + 1; index < tail.length; index++) {
    const message = messageOf(tail[index]!);
    if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
      answered.add(message.toolCallId);
    }
  }
  let repaired = 0;
  for (const call of calls) {
    if (answered.has(call.id)) continue;
    manager.appendMessage({
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: PENDING_ACK_TEXT }],
      isError: false,
      details: PENDING_ACK_DETAILS,
      timestamp: Date.now(),
    } as unknown as AppendableMessage);
    repaired++;
  }
  return repaired;
}

export interface PendingAskRecord {
  toolCallId: string;
  args: unknown;
}

/**
 * 重启侧的待答：活跃尾里以 ack 停车、带 announce、尚未回执的提问。没有
 * `zu.ask` 公告的 ack 不列出——没有参数既画不出卡，`describeResponse` 也
 * 没有东西可描述。
 */
export function pendingAsksOf(
  manager: SessionManager,
  interactive: Record<string, InteractiveTool>,
): PendingAskRecord[] {
  const { branch, tail } = branchTail(manager);
  const argsById = new Map<string, unknown>();
  const answered = new Set<string>();
  for (const entry of branch) {
    if (entry.type !== "custom") continue;
    if (!isRecord(entry.data) || typeof entry.data.toolCallId !== "string") continue;
    if (entry.customType === ASK_ANNOUNCE_TYPE) argsById.set(entry.data.toolCallId, entry.data.args);
    if (entry.customType === ASK_ANSWER_TYPE) answered.add(entry.data.toolCallId);
  }
  const asks: PendingAskRecord[] = [];
  for (const entry of tail) {
    const message = messageOf(entry);
    if (message?.role !== "toolResult" || !isPendingAck(message)) continue;
    const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : "";
    const toolName = typeof message.toolName === "string" ? message.toolName : "";
    if (!toolCallId || !interactive[toolName] || answered.has(toolCallId)) continue;
    const args = argsById.get(toolCallId);
    if (args === undefined) continue;
    asks.push({ toolCallId, args });
  }
  return asks;
}

export type AnswerDelivery = "live" | "late" | "none";

export interface AnswerRegistryHooks {
  /** 迟答案作为独立对话消息注入并触发一轮。 */
  inject(text: string, meta: { toolCallId: string; response: unknown }): Promise<void>;
  /**
   * 写自定义条目。装配层经 `pi.appendEntry` 提供它，条目才会以原生
   * `entry_appended` 事件推到页面；省略时直接写会话文件（无推送）。
   */
  append?(customType: string, data: unknown): void;
  log(line: string): void;
}

/**
 * 会话级答案登记表。活着的等待在进程内结算；重启之后（或一轮已经结束）
 * 到达的答案经 `inject` 注入回对话。每条落定的答案——live、supersede、late
 * ——都写一条 `zu.ask.answer` 收据：收据是重启时让提问退休的依据
 * （`pendingAsksOf` 只认它），也是重复投递成为 no-op 的依据。
 */
export class AnswerRegistry {
  private readonly waiting = new Map<string, (response: unknown) => void>();

  constructor(
    private readonly manager: SessionManager,
    private readonly interactive: Record<string, InteractiveTool>,
    private readonly hooks: AnswerRegistryHooks,
  ) {}

  /**
   * 提问工具的一侧：先落 announce 条目（参数扛过重启，供迟答案使用），再
   * 登记活等待者。
   */
  announce(toolCallId: string, args: unknown, resolve: (response: unknown) => void): void {
    this.appendEntry(ASK_ANNOUNCE_TYPE, { toolCallId, args });
    this.waiting.set(toolCallId, resolve);
  }

  /** 页面侧对一个停车调用的投递。 */
  async answer(toolCallId: string, response: unknown): Promise<{ delivered: AnswerDelivery }> {
    const resolve = this.waiting.get(toolCallId);
    if (resolve) {
      this.waiting.delete(toolCallId);
      // 收据——不是 ack toolResult——才是重启时让提问退休的东西，所以活答案
      // 也写一条：否则下次打开会把已答问题重新种成卡片，回答卡片又会把答案
      // 再注入一次。
      this.appendEntry(ASK_ANSWER_TYPE, { toolCallId, response });
      resolve(response);
      return { delivered: "live" };
    }
    if (this.hasReceipt(toolCallId)) return { delivered: "late" };
    // 重启后种出来的卡（没有活等待者）被用户打字跳过时以哨兵到达：只写收据
    // 让它退休。哨兵不是答案——绝不能交给 describeResponse 注入成答案。
    if (isSupersedeResponse(response)) {
      if (!this.pending().some((ask) => ask.toolCallId === toolCallId)) return { delivered: "none" };
      this.appendEntry(ASK_ANSWER_TYPE, { toolCallId, response });
      this.hooks.log(`superseded parked ask ${toolCallId} in ${this.manager.getSessionId()}`);
      return { delivered: "late" };
    }
    const ask = this.lateAsk(toolCallId);
    if (!ask) return { delivered: "none" };
    const text = ask.tool.describeResponse(ask.args, response);
    await this.hooks.inject(text, { toolCallId, response });
    this.appendEntry(ASK_ANSWER_TYPE, { toolCallId, response });
    this.hooks.log(`late answer injected for ${toolCallId} in ${this.manager.getSessionId()}`);
    return { delivered: "late" };
  }

  /** 重启侧的待答列表，供页面的问题卡找回。 */
  pending(): PendingAskRecord[] {
    return pendingAsksOf(this.manager, this.interactive);
  }

  /**
   * 用户敲了自己的下一条消息：每个活等待以 supersede 哨兵结算，工具回
   * pending ack。每个被取代的提问也写一条收据——ack 本身不让它退休
   * （`pendingAsksOf` 只认收据），没有收据下次打开会把用户已经跳过的提问
   * 重新种出来。announce 条目保留：历史不改写。
   */
  supersedeAll(): void {
    const waiting = [...this.waiting.entries()];
    this.waiting.clear();
    for (const [toolCallId, resolve] of waiting) {
      this.appendEntry(ASK_ANSWER_TYPE, { toolCallId, response: SUPERSEDE_RESPONSE });
      resolve(SUPERSEDE_RESPONSE);
    }
  }

  /**
   * dispose（主动关闭会话/退出进程）：全部待答提问以「已取消」结算。活等待
   * 者照 supersede 的路径在进程内结算——先写收据再唤醒，ask 工具据此立即
   * 返回已取消的 toolResult，turn 落定，gracefulDispose 不必等满宽限（ask 的
   * execute 故意忽略 abort，不结算它 abort 就永远等不到 idle）。已停车（本轮
   * 已以 ack 收尾）的提问补写收据让它们退休：主动关闭不该在重开时把已取消
   * 的问题重新种成卡。只由 dispose 调用——单纯 abort（中断一轮）不经过这里，
   * 提问保持待答的原语义不变。announce 条目保留：历史不改写。
   */
  cancelAll(): void {
    const waiting = [...this.waiting.entries()];
    this.waiting.clear();
    for (const [toolCallId, resolve] of waiting) {
      this.appendEntry(ASK_ANSWER_TYPE, { toolCallId, response: DISPOSED_RESPONSE });
      resolve(DISPOSED_RESPONSE);
    }
    for (const ask of this.pending()) {
      if (this.hasReceipt(ask.toolCallId)) continue;
      this.appendEntry(ASK_ANSWER_TYPE, { toolCallId: ask.toolCallId, response: DISPOSED_RESPONSE });
      this.hooks.log(`cancelled pending ask ${ask.toolCallId} in ${this.manager.getSessionId()}`);
    }
  }

  private appendEntry(customType: string, data: unknown): void {
    if (this.hooks.append) {
      this.hooks.append(customType, data);
      return;
    }
    this.manager.appendCustomEntry(customType, data);
  }

  private hasReceipt(toolCallId: string): boolean {
    return this.manager
      .getBranch()
      .some(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === ASK_ANSWER_TYPE &&
          isRecord(entry.data) &&
          entry.data.toolCallId === toolCallId,
      );
  }

  /** 一条迟答案对应的 announce 条目与所属工具；找不到返回 null。 */
  private lateAsk(toolCallId: string): { tool: InteractiveTool; args: unknown } | null {
    const branch = this.manager.getBranch();
    let name = "";
    for (const entry of branch) {
      for (const call of toolCallsOf(messageOf(entry))) {
        if (call.id === toolCallId) name = call.name;
      }
    }
    const tool = this.interactive[name];
    if (!tool) return null;
    let args: unknown;
    for (const entry of branch) {
      if (
        entry.type === "custom" &&
        entry.customType === ASK_ANNOUNCE_TYPE &&
        isRecord(entry.data) &&
        entry.data.toolCallId === toolCallId
      ) {
        args = entry.data.args;
      }
    }
    if (args === undefined) return null;
    return { tool, args };
  }
}

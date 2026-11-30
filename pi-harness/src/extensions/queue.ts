/**
 * `queue` 扩展：运行中发送三态里「引导」道的后端账本（SDK 缺口的扩展实现）。
 *
 * Pi SDK 的 steer 队列只按文本暴露（`getSteeringMessages`/`clearQueue` 都只
 * 回字符串），且没有单条移除——而页面的暂存停靠要支持「引导↔排队」双向转换、
 * 单条删除与编辑，这些都需要把某一条引导消息从后端队列里精确摘走。SDK 不
 * 满足的部分按项目约定用扩展补：本账本记住每条引导消息的文本与图片，重建时
 * `clearQueue` 再按序重放，图片不丢。
 *
 * 账本由会话面（runtime 的 `QueueSurface`）持有并经 `_zu/queue/rebuild` 驱动；
 * 扩展工厂负责把注入事件接进账本——一条引导消息在安全点注入时会以 user 角色
 * 走 `message_start`，账本据此把它记为已投递，避免重建时把已注入的话再放回去。
 *
 * 关掉扩展（`disabledExtensions: ["queue"]`）后账本不装载，`_zu/queue/rebuild`
 * 回失败；页面降级为「引导条目不可转换/删除」，排队道不受影响。
 */

import type { AgentSession, AgentSessionEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ZuExtension } from "../registry";

// 根入口不导出 ImageContent 的名字（它在 pi-ai 里），照 contracts/rpc.ts 的
// 办法从公开方法签名取：steer 的第二参就是图片块数组。
type QueueImage = NonNullable<Parameters<AgentSession["steer"]>[1]>[number];

/** 一条引导消息：文本 + 随附图片（重建时原样重放）。 */
export interface QueueSteerEntry {
  text: string;
  images?: QueueImage[];
}

/** 会话提供给账本的最小面：清队列、重放引导、读当前引导文本。 */
export type QueueSession = Pick<AgentSession, "clearQueue" | "steer" | "getSteeringMessages">;

/**
 * 引导账本：记住客户端声明的引导条目（带图片），并在注入发生时退休它们。
 * `rebuild` 把后端引导队列做成「恰好这份列表」——这是单条移除/改道的唯一
 * 原语（SDK 只有全清）。
 */
export class QueueLedger {
  private entries: QueueSteerEntry[] = [];

  constructor(
    private readonly session: QueueSession,
    private readonly log: (line: string) => void = () => {},
  ) {}

  /** 客户端新声明一条引导（steer RPC 受理后记入）。 */
  track(entry: QueueSteerEntry): void {
    this.entries.push({ text: entry.text, ...(entry.images ? { images: entry.images } : {}) });
  }

  /**
   * 注入退休：一条 user 消息开始即可能是一条引导落地。按文本认领（与 SDK
   * 自己的队列消费同一口径），认走一条就少一条；重复文本按 FIFO 认第一条。
   */
  retireInjected(message: { role?: string; content?: unknown }): void {
    if (message.role !== "user") return;
    const text = contentText(message.content);
    if (!text) return;
    const index = this.entries.findIndex((entry) => entry.text === text);
    if (index !== -1) this.entries.splice(index, 1);
  }

  /**
   * 重建：后端引导队列做成恰好 `entries`。先全清（SDK 唯一移除原语），再按
   * 序重放，图片随每条带回。返回重放后的后端引导文本，供页面对账。
   */
  async rebuild(entries: QueueSteerEntry[]): Promise<{ steering: string[] }> {
    this.session.clearQueue();
    this.entries = [];
    for (const entry of entries) {
      await this.session.steer(entry.text, entry.images, { source: "rpc" });
      this.entries.push({ text: entry.text, ...(entry.images ? { images: entry.images } : {}) });
    }
    this.log(`[queue] rebuilt steer queue: ${this.entries.length} entry(ies)`);
    return { steering: [...this.session.getSteeringMessages()] };
  }

  /** 当前账本记着的引导条目（测试与对账用）。 */
  tracked(): readonly QueueSteerEntry[] {
    return this.entries;
  }
}

/** 从消息内容里取纯文本（与 SDK contentText 同口径：拼接 text 块）。 */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: string; text?: string } => typeof block === "object" && block !== null)
    .map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("");
}

/** 扩展交给装配层的宿主引用：会话建好后回填账本（工厂早于会话执行）。 */
export interface QueueExtensionHost {
  current: QueueLedger | null;
}

/**
 * 扩展工厂：把注入事件接进账本。`message_start` 是引导落地的信号；账本由
 * 会话面回填，未装载（测试/关掉）时事件空转。
 */
export function queueExtension(host: QueueExtensionHost): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.on("message_start", (event) => {
      host.current?.retireInjected((event as { message?: { role?: string; content?: unknown } }).message ?? {});
    });
  };
}

/** 注册表条目：一个名字（`disabledExtensions` 的键）与工厂。无技能、无工具。 */
export function queueExtensionEntry(host: QueueExtensionHost): ZuExtension {
  return { name: "queue", factory: () => queueExtension(host) };
}

/** 会话面：runtime 经 `_zu/queue/rebuild` 驱动账本。 */
export interface QueueSurface {
  ledger: QueueLedger;
}

/** 从会话建账本（attach 与测试共用）。 */
export function queueSurfaceFor(session: QueueSession, log?: (line: string) => void): QueueSurface {
  return { ledger: new QueueLedger(session, log) };
}

/** 事件里取 message（message_start 的形状），供 runtime 订阅侧复用。 */
export function messageOfEvent(event: AgentSessionEvent): { role?: string; content?: unknown } | null {
  if (event.type !== "message_start") return null;
  return (event as { message?: { role?: string; content?: unknown } }).message ?? null;
}

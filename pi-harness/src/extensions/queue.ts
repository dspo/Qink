/**
 * `queue` 扩展：运行中发送三态里「引导/排队」两道后端队列的账本（SDK 缺口的扩展实现）。
 *
 * Pi SDK 的两道队列（steering / followUp）只按文本暴露（`getSteeringMessages`/
 * `clearQueue` 都只回字符串），且没有单条移除——而页面的暂存停靠要支持
 * 「引导↔排队」双向转换、单条删除与编辑，这些都需要把某一条消息从后端队列里
 * 精确摘走。SDK 不满足的部分按项目约定用扩展补：本账本记住每条消息的文本与
 * 图片，重建时 `clearQueue` 再按序重放，图片不丢。
 *
 * 打断（`_zu/interrupt`）的隔离语义（issue_8）也挂在这里：SDK 无 pause/suspend，
 * run 启动即 poll steering、每步结束 drain steering、将停时 drain followUp——
 * 打断消息要「只发当前一条」，唯一原语是 park–prompt–restore：打断前把两道
 * 队列整体停靠进账本（`park`，含图片）并 `clearQueue`，打断轮 settle 后按序
 * 放回（`restore`，停靠条目在前、打断期间新入队的在后）。park/restore/rebuild
 * 都是 clear+重放的复合操作，经串行链互斥；嵌套打断合并进同一份停靠区，由
 * 最新一次 park 的持有者统一 restore（旧 token 的 restore 空转）。
 *
 * 账本由会话面（runtime 的 `QueueSurface`）持有并经 `_zu/queue/rebuild` 与
 * `_zu/interrupt` 驱动；扩展工厂负责把注入事件接进账本——一条消息在安全点
 * 注入时会以 user 角色走 `message_start`，账本据此把它记为已投递（先认领
 * 引导道、再认领排队道，与 SDK 文本镜像的认领顺序同口径），避免重建时把
 * 已注入的话再放回去。
 *
 * 关掉扩展（`disabledExtensions: ["queue"]`）后账本不装载，`_zu/queue/rebuild`
 * 回失败；页面降级为「引导条目不可转换/删除」；打断退化为文本镜像停靠
 * （runtime 兜底，图片丢失，知情降级）。
 */

import type { AgentSession, AgentSessionEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ZuExtension } from "../registry";

// 根入口不导出 ImageContent 的名字（它在 pi-ai 里），照 contracts/rpc.ts 的
// 办法从公开方法签名取：steer 的第二参就是图片块数组。
type QueueImage = NonNullable<Parameters<AgentSession["steer"]>[1]>[number];

/** 一条队列消息：文本 + 随附图片（重建/停靠时原样重放）。引导与排队共用形状。 */
export interface QueueSteerEntry {
  text: string;
  images?: QueueImage[];
}

/** 会话提供给账本的最小面：清队列、重放两道、读当前引导文本。 */
export type QueueSession = Pick<AgentSession, "clearQueue" | "steer" | "followUp" | "getSteeringMessages">;

/** 复制一条（快照与账本互不串改；images 数组也复制）。 */
function copyEntry(entry: QueueSteerEntry): QueueSteerEntry {
  return { text: entry.text, ...(entry.images ? { images: [...entry.images] } : {}) };
}

/**
 * 双道账本：记住客户端声明的引导/排队条目（带图片），并在注入发生时退休它们。
 * `rebuild` 把后端引导队列做成「恰好这份列表」（排队道原样保留）——这是单条
 * 移除/改道的唯一原语（SDK 只有全清）；`park`/`restore` 是打断的隔离原语。
 */
export class QueueLedger {
  private entries: QueueSteerEntry[] = [];
  private followUps: QueueSteerEntry[] = [];
  /** 打断停靠区：park 期间两道队列的快照；嵌套打断合并进同一份。 */
  private parked: { steer: QueueSteerEntry[]; followUp: QueueSteerEntry[] } | null = null;
  private parkSeq = 0;
  /** park/restore/rebuild 的串行链：clear+重放复合操作之间不得交错。 */
  private ops: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly session: QueueSession,
    private readonly log: (line: string) => void = () => {},
  ) {}

  private serialize<T>(op: () => Promise<T>): Promise<T> {
    const result = this.ops.then(op, op);
    this.ops = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** 客户端新声明一条引导（steer RPC 受理后记入）。 */
  track(entry: QueueSteerEntry): void {
    this.entries.push(copyEntry(entry));
  }

  /** 客户端新声明一条排队（follow_up RPC 受理后记入；与引导对称）。 */
  trackFollowUp(entry: QueueSteerEntry): void {
    this.followUps.push(copyEntry(entry));
  }

  /**
   * 注入退休：一条 user 消息开始即可能是一条队列消息落地。按文本认领（与 SDK
   * 自己的队列消费同一口径：先引导道、再排队道），认走一条就少一条；重复文本
   * 按 FIFO 认第一条。停靠区的条目不在后端队列里，不会被注入认领。
   */
  retireInjected(message: { role?: string; content?: unknown }): void {
    if (message.role !== "user") return;
    const text = contentText(message.content);
    if (!text) return;
    const steerIndex = this.entries.findIndex((entry) => entry.text === text);
    if (steerIndex !== -1) {
      this.entries.splice(steerIndex, 1);
      return;
    }
    const followIndex = this.followUps.findIndex((entry) => entry.text === text);
    if (followIndex !== -1) this.followUps.splice(followIndex, 1);
  }

  /**
   * 重建：后端引导队列做成恰好 `entries`（排队道原样保留——clearQueue 会连它
   * 一起清，重放时带回）。打断在途时 `entries` 混着停靠条目与打断期间新入队的
   * 引导：按文本 FIFO 认领停靠快照，认领到的更新停靠区（删除/改道生效），
   * 其余重建后端；应答的 steering 是「停靠 + 后端」的合并视图（页面的暂存列表
   * 正是这个全集，对账口径一致）。
   */
  async rebuild(entries: QueueSteerEntry[]): Promise<{ steering: string[] }> {
    return this.serialize(async () => {
      if (this.parked) {
        const pool = [...this.parked.steer];
        const parkedSteer: QueueSteerEntry[] = [];
        const backend: QueueSteerEntry[] = [];
        for (const entry of entries) {
          const index = pool.findIndex((candidate) => candidate.text === entry.text);
          if (index !== -1) {
            pool.splice(index, 1);
            parkedSteer.push(copyEntry(entry));
          } else {
            backend.push(copyEntry(entry));
          }
        }
        this.parked.steer = parkedSteer;
        await this.replay(backend, this.followUps);
        this.log(`[queue] rebuilt steer queue during interrupt: ${parkedSteer.length} parked + ${backend.length} live`);
        return { steering: [...parkedSteer.map((entry) => entry.text), ...this.session.getSteeringMessages()] };
      }
      await this.replay(entries, this.followUps);
      this.log(`[queue] rebuilt steer queue: ${this.entries.length} entry(ies)`);
      return { steering: [...this.session.getSteeringMessages()] };
    });
  }

  /**
   * 停靠（打断前）：两道队列整体收进账本并清后端——打断轮因此消费不到它们。
   * 嵌套打断合并进同一份停靠区（旧的在前）。返回本次停靠的 token，restore 凭它
   * 认领：被更新的 park 接管后，旧 token 的 restore 空转。
   */
  async park(): Promise<number> {
    return this.serialize(async () => {
      const cleared = this.session.clearQueue();
      const steer = this.parked ? [...this.parked.steer, ...this.entries] : [...this.entries];
      const followUp = this.parked ? [...this.parked.followUp, ...this.followUps] : [...this.followUps];
      // 兜底：文本镜像里若有账本没记的散条（steer 受理与 track 之间的微任务窗），
      // 按文本认领后补进停靠区——只有文本可补，图片丢失（知情降级，话不丢）。
      appendUnclaimed(steer, cleared.steering);
      appendUnclaimed(followUp, cleared.followUp);
      this.entries = [];
      this.followUps = [];
      this.parked = { steer, followUp };
      this.parkSeq += 1;
      this.log(`[queue] parked ${steer.length} steer + ${followUp.length} followUp for interrupt`);
      return this.parkSeq;
    });
  }

  /**
   * 放回（打断轮 settle 后、应答前）：停靠条目在前、打断期间新入队的在后，
   * 按序重放两道（空闲入队不触发 run），图片随每条带回。返回放回后的后端
   * 引导文本，供页面对账。token 不匹配（嵌套打断已接管）时空转。
   */
  async restore(token: number): Promise<{ steering: string[] }> {
    return this.serialize(async () => {
      if (!this.parked || token !== this.parkSeq) {
        return { steering: [...this.session.getSteeringMessages()] };
      }
      const parked = this.parked;
      const steer = [...parked.steer, ...this.entries];
      const followUp = [...parked.followUp, ...this.followUps];
      const progress = { steerDone: 0, followDone: 0 };
      try {
        await this.replay(steer, followUp, progress);
      } catch (error) {
        // 重放中途抛错（review 意见 5）：已成功重放的在后端与账本里
        // （replay 逐条推进），未重放的尾部回填停靠区——token 不变，
        // 后续 park/restore 仍能接管，话不从账本与后端同时静默丢失。
        this.parked = {
          steer: steer.slice(progress.steerDone),
          followUp: followUp.slice(progress.followDone),
        };
        throw error;
      }
      this.parked = null;
      this.log(`[queue] restored ${this.entries.length} steer + ${this.followUps.length} followUp after interrupt`);
      return { steering: [...this.session.getSteeringMessages()] };
    });
  }

  /** clear+按序重放两道（唯一的后端写原语；调用方持串行链）。progress 记成功条数，供失败回填。 */
  private async replay(
    steer: QueueSteerEntry[],
    followUp: QueueSteerEntry[],
    progress?: { steerDone: number; followDone: number },
  ): Promise<void> {
    this.session.clearQueue();
    this.entries = [];
    this.followUps = [];
    for (const entry of steer) {
      await this.session.steer(entry.text, entry.images, { source: "rpc" });
      this.entries.push(copyEntry(entry));
      if (progress) progress.steerDone += 1;
    }
    for (const entry of followUp) {
      await this.session.followUp(entry.text, entry.images, { source: "rpc" });
      this.followUps.push(copyEntry(entry));
      if (progress) progress.followDone += 1;
    }
  }

  /** 当前账本记着的引导条目（测试与对账用）。 */
  tracked(): readonly QueueSteerEntry[] {
    return this.entries;
  }

  /** 当前账本记着的排队条目（测试与对账用）。 */
  trackedFollowUps(): readonly QueueSteerEntry[] {
    return this.followUps;
  }
}

/** 文本镜像里没被账本认领的散条补进列表（FIFO 认领；只补文本）。 */
function appendUnclaimed(entries: QueueSteerEntry[], texts: readonly string[]): void {
  const pool = entries.map((entry) => entry.text);
  for (const text of texts) {
    const index = pool.indexOf(text);
    if (index !== -1) {
      pool.splice(index, 1);
      continue;
    }
    entries.push({ text });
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
 * 扩展工厂：把注入事件接进账本。`message_start` 是队列消息落地的信号；账本由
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

/** 会话面：runtime 经 `_zu/queue/rebuild` 与 `_zu/interrupt` 驱动账本。 */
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

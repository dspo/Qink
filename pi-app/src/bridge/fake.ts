/**
 * 测试用的假桥：接口与真桥相同（SessionBridge），不经过 Qt。
 * 单测用它推线上行、发失败信号，并检查页面发出去的行。
 */
import type { BootState, SessionBridge } from "./types";

type LineHandler = (jsonLine: string) => void;
type ExitHandler = (exitCode: number) => void;
type ReasonHandler = (reason: string) => void;
type NotifyHandler = () => void;
type BootHandler = (state: BootState | null) => void;
type AttentionHandler = (info: { sessionId: string; title: string }) => void;

export class FakeSessionBridge implements SessionBridge {
  readonly lineHandlers: LineHandler[] = [];
  readonly exitHandlers: ExitHandler[] = [];
  readonly openFailedHandlers: ReasonHandler[] = [];
  readonly pendingDroppedHandlers: NotifyHandler[] = [];
  readonly darkChangedHandlers: ((dark: boolean) => void)[] = [];
  readonly bootLiveHandlers: BootHandler[] = [];
  /** 事实流订阅者（订阅即得现值，语义见 onBootFacts） */
  readonly bootFactHandlers: BootHandler[] = [];
  readonly askJumpHandlers: ((seq: number) => void)[] = [];
  readonly attentionHandlers: AttentionHandler[] = [];
  /** 页面发出去的每一行，按序保留 */
  readonly sent: string[] = [];
  /** 页面上报的会话标题，按序保留 */
  readonly titles: string[] = [];
  /** 外壳主题（测试里直接改再 emitDarkChanged） */
  dark = false;
  /**
   * 只读形态（缺省 false = 可写）：与真桥同形的一个旗标，测试里直接置位再 bindBridge
   * 即可拿到只读页。只读性由宿主在附着时定死，不会中途翻转，故没有 emitReadOnlyChanged
   */
  readOnly = false;
  /** 附着进度现值（测试里经 emitBootProgress 推） */
  bootState: BootState | null = null;
  /** ask 跳转序号现值（issue_14，测试里经 emitAskJump 递增） */
  askJumpSeq = 0;

  constructor(
    readonly sessionId = "test-session",
    readonly cwd = "/tmp/workdir",
  ) {}

  send(jsonLine: string): void {
    this.sent.push(jsonLine);
  }

  reportTitle(title: string): void {
    this.titles.push(title);
  }

  onLine(handler: LineHandler): () => void {
    this.lineHandlers.push(handler);
    return () => this.lineHandlers.splice(this.lineHandlers.indexOf(handler), 1);
  }

  onDarkChanged(handler: (dark: boolean) => void): () => void {
    this.darkChangedHandlers.push(handler);
    return () => this.darkChangedHandlers.splice(this.darkChangedHandlers.indexOf(handler), 1);
  }

  /** 测试推一次主题切换 */
  emitDarkChanged(): void {
    for (const handler of [...this.darkChangedHandlers]) handler(this.dark);
  }

  /** 播报活流：只收 NOTIFY 增量，不回放 bootState 现值（与真桥同语义） */
  onBootProgress(handler: BootHandler): () => void {
    this.bootLiveHandlers.push(handler);
    return () => this.bootLiveHandlers.splice(this.bootLiveHandlers.indexOf(handler), 1);
  }

  /** 事实流：订阅即得现值（与真桥同语义），null 不消费由调用方裁决 */
  onBootFacts(handler: BootHandler): () => void {
    this.bootFactHandlers.push(handler);
    handler(this.bootState);
    return () => this.bootFactHandlers.splice(this.bootFactHandlers.indexOf(handler), 1);
  }

  /** 测试推一次附着进度（null = 宿主清空：活流清播报，事实流由调用方处理） */
  emitBootProgress(state: BootState | null): void {
    this.bootState = state;
    for (const handler of [...this.bootLiveHandlers]) handler(state);
    for (const handler of [...this.bootFactHandlers]) handler(state);
  }

  onBackendExited(handler: ExitHandler): () => void {
    this.exitHandlers.push(handler);
    return () => this.exitHandlers.splice(this.exitHandlers.indexOf(handler), 1);
  }

  onOpenFailed(handler: ReasonHandler): () => void {
    this.openFailedHandlers.push(handler);
    return () => this.openFailedHandlers.splice(this.openFailedHandlers.indexOf(handler), 1);
  }

  onPendingDropped(handler: NotifyHandler): () => void {
    this.pendingDroppedHandlers.push(handler);
    return () => this.pendingDroppedHandlers.splice(this.pendingDroppedHandlers.indexOf(handler), 1);
  }

  /** 测试推一条宿主 → 页面的行 */
  pushLine(jsonLine: string): void {
    for (const handler of [...this.lineHandlers]) handler(jsonLine);
  }

  emitBackendExited(exitCode: number): void {
    for (const handler of [...this.exitHandlers]) handler(exitCode);
  }

  emitOpenFailed(reason: string): void {
    for (const handler of [...this.openFailedHandlers]) handler(reason);
  }

  emitPendingDropped(): void {
    for (const handler of [...this.pendingDroppedHandlers]) handler();
  }

  onAskJumpSeq(handler: (seq: number) => void): () => void {
    this.askJumpHandlers.push(handler);
    return () => this.askJumpHandlers.splice(this.askJumpHandlers.indexOf(handler), 1);
  }

  /** 测试推一次 ask 跳转请求（宿主 requestAskJump 的同款语义：递增 + NOTIFY） */
  emitAskJump(): void {
    this.askJumpSeq += 1;
    for (const handler of [...this.askJumpHandlers]) handler(this.askJumpSeq);
  }

  onAttentionRequested(handler: AttentionHandler): () => void {
    this.attentionHandlers.push(handler);
    return () => this.attentionHandlers.splice(this.attentionHandlers.indexOf(handler), 1);
  }

  /** 测试推一次跨 sheet 注意力提醒（另一会话待答） */
  emitAttentionRequested(sessionId: string, title: string): void {
    for (const handler of [...this.attentionHandlers]) handler({ sessionId, title });
  }
}

/**
 * 测试用的假桥：接口与真桥相同（SessionBridge），不经过 Qt。
 * 单测用它推线上行、发失败信号，并检查页面发出去的行。
 *
 * 与真桥（host.ts）同口径的几处：频道的两个现值字段 established / state 与装载
 * 载荷（data.boot，跨重连保留）——绑定前推的阶段 = 热重开时读到的保留值（只
 * 进事实流）；活阶段只到订阅之后的活流；订阅时频道还没开（established 为
 * false）也没报过状态（state 为 ""）就合成一次「正在启动」，与真桥同一规则。
 * 后端退出 / open 失败后的播报清零归 store，桥不发 null。
 */
import type { BootProgress, BootState, SessionBridge } from "./types";

type LineHandler = (jsonLine: string) => void;
type ExitHandler = (exitCode: number) => void;
type ReasonHandler = (reason: string) => void;
type NotifyHandler = () => void;
type DarkHandler = (dark: boolean) => void;
type BootLiveHandler = (state: BootState) => void;
type BootFactHandler = (state: BootProgress) => void;
type AttentionHandler = (info: { sessionId: string; title: string }) => void;

export class FakeSessionBridge implements SessionBridge {
  readonly lineHandlers: LineHandler[] = [];
  readonly exitHandlers: ExitHandler[] = [];
  readonly openFailedHandlers: ReasonHandler[] = [];
  readonly pendingDroppedHandlers: NotifyHandler[] = [];
  readonly darkChangedHandlers: DarkHandler[] = [];
  readonly bootLiveHandlers: BootLiveHandler[] = [];
  /** 事实流订阅者（订阅即得现值，语义见 onBootFacts） */
  readonly bootFactHandlers: BootFactHandler[] = [];
  readonly askJumpHandlers: NotifyHandler[] = [];
  readonly attentionHandlers: AttentionHandler[] = [];
  /** 页面发出去的每一行，按序保留 */
  readonly sent: string[] = [];
  /** 页面上报的会话标题，按序保留 */
  readonly titles: string[] = [];
  /** 宿主留的页面状态备忘（真宿主里是 SheetBridge.pageState）：测试可直接预置 */
  pageState = "";
  /** savePageState 写过的次数（断言持久化是否落笔） */
  pageStateWrites = 0;
  /** 外壳主题（测试里直接改再 emitDarkChanged） */
  dark = false;
  /** 频道是否已开（channel.open 应答 ok）：热重开的页面绑定前就是 true */
  established = false;
  /** 频道最近报告的状态（loading / ready / running / waiting / error），没报过为 "" */
  state = "";
  /**
   * 频道现值里的装载载荷（stateData.data.boot，跨重连保留）：测试里经
   * emitBootProgress 推，或绑定前直接置（热重开读到的保留值）
   */
  bootState: BootProgress | null = null;
  /** 「正在启动」是否已合成过（每座桥一次，同真桥） */
  private startingAnnounced = false;

  /** 会话身份 = 频道地址；cwd 与只读形态不在桥上（读 get_state 快照） */
  constructor(
    readonly sessionId = "test-session",
  ) {}

  send(jsonLine: string): void {
    this.sent.push(jsonLine);
  }

  reportTitle(title: string): void {
    this.titles.push(title);
  }

  loadPageState(): string {
    return this.pageState;
  }

  savePageState(state: string): void {
    this.pageState = state;
    this.pageStateWrites += 1;
  }

  onLine(handler: LineHandler): () => void {
    this.lineHandlers.push(handler);
    return () => this.lineHandlers.splice(this.lineHandlers.indexOf(handler), 1);
  }

  onDarkChanged(handler: DarkHandler): () => void {
    this.darkChangedHandlers.push(handler);
    return () => this.darkChangedHandlers.splice(this.darkChangedHandlers.indexOf(handler), 1);
  }

  /** 测试推一次主题切换 */
  emitDarkChanged(): void {
    for (const handler of [...this.darkChangedHandlers]) handler(this.dark);
  }

  /**
   * 播报活流：只收订阅后的活阶段，不回放 bootState 现值（与真桥同语义）；
   * 订阅时频道还没开也没报过状态，合成一次「正在启动」（同真桥）
   */
  onBootProgress(handler: BootLiveHandler): () => void {
    this.bootLiveHandlers.push(handler);
    if (!this.startingAnnounced && !this.established && this.state === "") {
      this.startingAnnounced = true;
      handler({ phase: "starting" });
    }
    return () => this.bootLiveHandlers.splice(this.bootLiveHandlers.indexOf(handler), 1);
  }

  /** 事实流：订阅即得现值（与真桥同语义） */
  onBootFacts(handler: BootFactHandler): () => void {
    this.bootFactHandlers.push(handler);
    if (this.bootState) handler(this.bootState);
    return () => this.bootFactHandlers.splice(this.bootFactHandlers.indexOf(handler), 1);
  }

  /**
   * 测试推一次装载阶段（channel.state loading + data.boot）：活流与事实流都收；
   * 之后 bootState 保留这个现值（data.boot 跨休眠保留，事实跨后端退出不清）
   */
  emitBootProgress(state: BootProgress): void {
    this.state = "loading";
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

  /** 测试推一条后端 → 页面的行 */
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

  onAskJump(handler: NotifyHandler): () => void {
    this.askJumpHandlers.push(handler);
    return () => this.askJumpHandlers.splice(this.askJumpHandlers.indexOf(handler), 1);
  }

  /** 测试推一次跳转请求（宿主 steer.jumpToPending 通知的同款语义：到达即跳） */
  emitAskJump(): void {
    for (const handler of [...this.askJumpHandlers]) handler();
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

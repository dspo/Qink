/**
 * 桥的页面侧接口：真桥（host.ts）与测试假桥（fake.ts）、开发桥（dev.ts）同形。
 *
 * 页面不感知 WebChannel（讨论稿 pi-migrate-plugin-shell-discussion.md §1–§3、
 * §5）：宿主的频道对象经 @steer/plugin-shell 的 SidecarChannelClient 消费，
 * 信纸桥（主题 / 标题 / 通知）经 @steer/web-sdk 的 SheetBridgeClient 消费；
 * 本文件只是 Pi 自己的推导——哪些频道事件归页面、装载播报怎么从频道状态
 * 派生。页面发的、收的都是纯 Pi JSON 行（地址前缀在宿主侧加）。
 *
 * 不在桥上的三个事实（曾在旧宿主桥 PiSessionBridge 上）：
 * - 会话身份 = 频道地址（sessionId 读 channel.address，页面不解析）；
 * - cwd 与只读形态是后端的事实：get_state 应答的 ZuSessionState
 *   （contracts/src/rpc.ts）带 cwd / readOnly，视图按快照设置——拿快照前
 *   cwd 为空串、readOnly 为 false。只读判定一律读视图，**不许解析
 *   sessionId**——地址的形状是宿主与后端之间的事。
 */
import type { BootProgress, ChannelStateData, ModelsBootData, ResourcesBootData } from "@steer/pi-contracts";

/**
 * 装载播报的一个阶段。models / resources 就是 contracts 的 BootProgress
 * （control.ts：harness 经 channel.state 的 data.boot 报告，phase 与载荷
 * 字段平铺在同一层）；starting 是页面合成的——旧宿主在进程未起时合成
 * 「正在启动」，现在归页面（host.ts：绑定后频道还没开、也没报过状态）。
 */
export type BootState = { phase: "starting" } | BootProgress;

/**
 * resources 阶段的载荷（会话横幅的已装载清单数据源）：BootProgress 的
 * resources 成员按 phase 展开写——契约里它是「公共字段 & (models | resources)
 * 的交叉型，Extract 收不出成员（得 never），这里把 phase 字面量钉死，
 * 按 phase === "resources" 判别后就是这份形状
 */
export type ResourcesBootState = { phase: "resources"; elapsedMs: number } & ResourcesBootData;

/** models 阶段的载荷（同上，按 phase 判别后的形状） */
export type ModelsBootState = { phase: "models"; elapsedMs: number } & ModelsBootData;

/** channel.state 随附的数据（对宿主不透明，页面自解）：boot 装载载荷、live 活态快照 */
export type { BootProgress, ChannelStateData };

export interface SessionBridge {
  /** Pi 会话 id = 频道地址（不透明字符串，页面不解析） */
  readonly sessionId: string;
  /** 外壳主题是否为深色（信纸桥同步，见 host.ts） */
  readonly dark: boolean;
  /** 页面 → 后端：一条纯 Pi JSON 行 */
  send(jsonLine: string): void;
  /** 后端 → 页面：一条纯 Pi JSON 行 */
  onLine(handler: (jsonLine: string) => void): () => void;
  /** 外壳主题切换 */
  onDarkChanged(handler: (dark: boolean) => void): () => void;
  /**
   * 装载的**活**阶段（只收订阅之后到达的）：加载屏的播报清单用。频道的
   * data.boot 是保留值（上次装载的阶段跨重连可读），回放会把上一轮的
   * 清单画进本次加载屏（热重开被画成重新装载，事实错误），故这里刻意不
   * 给现值；绑定后频道还没开也没报过状态，先合成一次 starting。后端退出 /
   * open 失败时的清零归 store（桥不再发 null）。
   */
  onBootProgress(handler: (state: BootState) => void): () => void;
  /**
   * 装载的事实流（订阅即得现值，晚连不丢）：横幅明细（已装载的上下文 /
   * 技能 / 扩展 / 警告名单）用——它描述的是「本会话最近一次装载了什么」，
   * 取 data.boot 现值（含上次装载的保留值）是正确语义；之后每次状态报告
   * 都重读现值重报（同一份载荷重复到达由调用方按阶段去重）。
   */
  onBootFacts(handler: (state: BootProgress) => void): () => void;
  /** 页面 → 宿主：会话标题（写信纸桥的 title，宿主转写给页签句柄） */
  reportTitle(title: string): void;
  /**
   * 页面状态备忘（信纸桥的 pageState，不透明文本）：宿主替本页留的一份
   * 槽，页面被卸载（隐藏即卸载）后要接着用的东西放这里——composer 未完成
   * 的输入、失败的消息行。跨页面重载仍在（桥随 sheet 存活），sheet 关闭随
   * 桥销毁，应用重启清空。内容由页面自己定义（store/page-state.ts）
   */
  loadPageState(): string;
  savePageState(state: string): void;
  /** 后端进程退出 / 启动失败；0 是空闲回收，大于 0 是退出码，-1 是启动失败 */
  onBackendExited(handler: (exitCode: number) => void): () => void;
  /** 频道 open 应答 ok:false 时经频道转告；重试就是重发命令 */
  onOpenFailed(handler: (reason: string) => void): () => void;
  /** 本会话有在途命令被作废（进程退出时还没写出，或后端不可用），应答永远不会来 */
  onPendingDropped(handler: () => void): () => void;
  /**
   * 宿主请本页滚到首张待答 ask 卡（信纸桥通知 steer.jumpToPending：聚焦
   * 待答会话页签后的跳转，issue_14）。通知是事件不是属性：页面不在时宿主
   * 攒着、attach 时补投——没有「绑定现值作基准」一说，到达即跳
   */
  onAskJump(handler: () => void): () => void;
  /**
   * 另一会话进入阻塞待答的注意力提醒（信纸桥通知 steer.attention，宿主挑
   * 可见会话页投递，issue_14）：sessionId 是待答会话的频道地址（通知的
   * address 字段），页面据此弹 toast「会话 X 待你回答」，点击经
   * shell.focusSession 回去
   */
  onAttentionRequested(handler: (info: { sessionId: string; title: string }) => void): () => void;
}

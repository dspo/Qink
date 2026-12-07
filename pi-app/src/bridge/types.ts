/**
 * 桥的页面侧接口：真桥（QWebChannel）与测试假桥同形。
 * 成员以 src/backend/PiSessionBridge.h 为准（docs/pi-harness-transport.md §3.1）：
 * 方法 send(jsonLine)；信号 lineReceived(jsonLine)、backendExited(exitCode)、
 * openFailed(reason)、pendingDropped()、bootStateChanged()；属性 sessionId、cwd、
 * bootState。页面发的、收的都是纯 Pi JSON 行——地址全在宿主侧的路由信封上。
 */

/**
 * 会话装载进度现值（控制面 op:"progress" 的转发，协议 §4.2；bootState 属性）。
 * 每个会话独立装载（新建与历史一样，用户视角无复用）：
 * phase: starting = 宿主在拉起后端（登录环境解析 + 进程冷启）；
 * models = LLM 目录就绪；resources = 上下文 + 技能 + 扩展就绪。
 * elapsedMs 各阶段都有；open ok 后宿主保留现值（下一次 attach 才覆盖）。
 */
export type BootState = {
  phase: "starting";
} | {
  phase: "models";
  providers: string[];
  models: number;
  elapsedMs: number;
} | {
  phase: "resources";
  contextFiles: string[];
  skills: string[];
  /** 技能诊断带出处（path = 出错技能的 SKILL.md，缺失时缺省） */
  skillWarnings: Array<{ path?: string; message: string }>;
  extensions: string[];
  extensionErrors: string[];
  trusted: boolean;
  /** 工具名全量（contracts ResourcesBootData 的新三面，issue_21；旧宿主缺省） */
  tools?: string[];
  /** MCP server 名 */
  mcps?: string[];
  /** 子代理定义名 */
  subagents?: string[];
  elapsedMs: number;
};

/** resources 阶段的载荷（会话横幅的已装载清单数据源） */
export type ResourcesBootState = Extract<BootState, { phase: "resources" }>;

export interface SessionBridge {
  /** Pi 会话 id（uuid，不含 session: 前缀） */
  readonly sessionId: string;
  /** 会话工作目录 */
  readonly cwd: string;
  /** 外壳主题是否为深色（宿主同步，见 PiSessionBridge.h 的 dark 属性） */
  readonly dark: boolean;
  /**
   * 本桥是否只读（宿主同步，见 PiSessionBridge.h 的 readOnly 属性，与 dark 同款
   * 口径）：true = 后端是子代理的只读镜像通道（docs/pi-harness-decisions.md Q46），
   * 页面据此让输入面整块退场。只读形态一律读这一条，**不许解析 sessionId**——
   * 「桥才是地址」的延伸：地址的形状是宿主与后端之间的事实。值随桥的生死而定，
   * 一座桥一个结论（attach 后不会翻转），故不需要 NOTIFY 订阅
   */
  readonly readOnly: boolean;
  /** 会话附着进度现值（宿主转发控制面 progress；空对象 = 无播报） */
  readonly bootState: BootState | null;
  /** 页面 → 宿主：一条纯 Pi JSON 行 */
  send(jsonLine: string): void;
  /** 宿主 → 页面：去掉路由前缀的信纸（纯 Pi JSON 行） */
  onLine(handler: (jsonLine: string) => void): () => void;
  /** 外壳主题切换（dark 属性的 NOTIFY） */
  onDarkChanged(handler: (dark: boolean) => void): () => void;
  /**
   * 附着进度的**活**变化（bootState 属性的 NOTIFY，不含订阅现值）：只收本次
   * 绑定之后到达的阶段——加载屏的播报清单用。宿主的 bootState 是保留现值
   * （上次装载的阶段跨重连可读），直接回放会把上一轮的清单画进本次加载屏
   * （热重开被画成重新装载，事实错误），故这里刻意不给现值。
   */
  onBootProgress(handler: (state: BootState | null) => void): () => void;
  /**
   * 附着进度的事实流（订阅即得现值，晚连不丢）：横幅明细（已装载的上下文/
   * 技能/扩展/警告名单）用——它描述的是「本会话最近一次装载了什么」，取
   * bootState 现值（含上次装载的保留值）是正确语义；null 不清事实，跨后端
   * 退出保留最后已知清单。
   */
  onBootFacts(handler: (state: BootState | null) => void): () => void;
  /** 页面 → 宿主：会话标题（写桥的 title 属性，sheet 上报给页签句柄） */
  reportTitle(title: string): void;
  /** 后端进程退出/启动失败；0 是空闲回收，大于 0 是退出码或信号号，-1 是启动失败 */
  onBackendExited(handler: (exitCode: number) => void): () => void;
  /** 控制面 open 应答 ok:false 时经桥转告；重试就是重发命令，桥会重新 open */
  onOpenFailed(handler: (reason: string) => void): () => void;
  /** 本会话有在途命令被作废（进程退出时还没写出，或后端不可用），应答永远不会来 */
  onPendingDropped(handler: () => void): () => void;
  /** ask 跳转序号现值（宿主 → 页面，issue_14）：绑定时的基准，只对后续递增起跳 */
  readonly askJumpSeq: number;
  /** ask 跳转序号变化（askJumpSeq 属性的 NOTIFY）：宿主请本页滚到首张待答 ask 卡 */
  onAskJumpSeq(handler: (seq: number) => void): () => void;
  /** 另一会话进入阻塞待答的注意力提醒（宿主挑可见会话页投递，issue_14）：
   * 页面据此弹 toast「会话 X 待你回答」，点击经 shell.focusSession 回去 */
  onAttentionRequested(handler: (info: { sessionId: string; title: string }) => void): () => void;
}

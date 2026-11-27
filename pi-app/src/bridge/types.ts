/**
 * 桥的页面侧接口：真桥（QWebChannel）与测试假桥同形。
 * 成员以 src/backend/PiSessionBridge.h 为准（docs/pi-harness-transport.md §3.1）：
 * 方法 send(jsonLine)；信号 lineReceived(jsonLine)、backendExited(exitCode)、
 * openFailed(reason)、pendingDropped()；属性 sessionId、cwd。
 * 页面发的、收的都是纯 Pi JSON 行——地址全在宿主侧的路由信封上。
 */
export interface SessionBridge {
  /** Pi 会话 id（uuid，不含 session: 前缀） */
  readonly sessionId: string;
  /** 会话工作目录 */
  readonly cwd: string;
  /** 外壳主题是否为深色（宿主同步，见 PiSessionBridge.h 的 dark 属性） */
  readonly dark: boolean;
  /** 页面 → 宿主：一条纯 Pi JSON 行 */
  send(jsonLine: string): void;
  /** 宿主 → 页面：去掉路由前缀的信纸（纯 Pi JSON 行） */
  onLine(handler: (jsonLine: string) => void): () => void;
  /** 外壳主题切换（dark 属性的 NOTIFY） */
  onDarkChanged(handler: (dark: boolean) => void): () => void;
  /** 页面 → 宿主：会话标题（写桥的 title 属性，sheet 上报给页签句柄） */
  reportTitle(title: string): void;
  /** 后端进程退出/启动失败；0 是空闲回收，大于 0 是退出码或信号号，-1 是启动失败 */
  onBackendExited(handler: (exitCode: number) => void): () => void;
  /** 控制面 open 应答 ok:false 时经桥转告；重试就是重发命令，桥会重新 open */
  onOpenFailed(handler: (reason: string) => void): () => void;
  /** 本会话有在途命令被作废（进程退出时还没写出，或后端不可用），应答永远不会来 */
  onPendingDropped(handler: () => void): () => void;
}

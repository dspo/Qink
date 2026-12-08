/**
 * 外壳宿主 API 客户端（§7.3 / §8.1）：宿主侧是 ShellBridge
 * （src/backend/ShellBridge.{h,cpp}），经 QWebChannel 注册在对象名 shell 下。
 * 必须的四个方法与通道原有一一对应；openFileInBrowser / openSubagentSheet /
 * focusSession 后到（visualize 卡 / 名册行 / issue_14 注意力），旧宿主可以
 * 没有——可选成员不在形状判据里。
 */
import { connectChannel } from "./qwebchannel";

/** 宿主 ShellBridge 的 QWebChannel 形状（方法名与 Q_INVOKABLE 一一对应） */
export interface ShellApiClient {
  openExternal(url: string): void;
  openFile(path: string): void;
  openBrowserSheet(url: string): void;
  closeSheet(): void;
  openFileInBrowser?(path: string): void;
  /** 开（或聚焦）一条子代理运行的只读页签：页面只递 captainId / runId 两段与标题，
   * 镜像地址由宿主自己拼（ShellStore.openSubsessionSheet） */
  openSubagentSheet?(captainId: string, runId: string, title: string): void;
  /** 聚焦一个待答会话的页签（issue_14 注意力 toast 的点击动作）：页面只递
   * 会话 uuid，开容器/活页签/ask 跳转全在宿主（ShellStore.focusSessionSheet） */
  focusSession?(sessionId: string): void;
}

/**
 * 取外壳通道对象：连接失败或通道里没有形状完整的 shell 对象都 reject，
 * 调用方（如 pi-app 的外壳降级层）自行 catch 降级。
 */
export async function connectShellApi(): Promise<ShellApiClient> {
  const objects = await connectChannel();
  const raw = objects.shell as Partial<ShellApiClient> | undefined;
  if (
    !raw ||
    typeof raw.openExternal !== "function" ||
    typeof raw.openFile !== "function" ||
    typeof raw.openBrowserSheet !== "function" ||
    typeof raw.closeSheet !== "function"
  ) {
    throw new Error("通道里没有形状完整的 shell 对象");
  }
  return raw as ShellApiClient;
}
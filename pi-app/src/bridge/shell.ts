/**
 * 外壳通道：页面 → 外壳的动作（打开外部链接、用系统应用打开文件、新开浏览器
 * sheet、关闭本会话 sheet）。宿主侧是 ShellBridge（src/backend/ShellBridge.{h,cpp}），
 * 经 QWebChannel 注册在对象名 shell 下；威胁模型见其头注释——页面受信、只响应
 * 显式点击，桥不执行 shell 命令。
 *
 * 探测不到 shell 对象时（浏览器开发夹具 / 旧宿主）降级：openExternal、
 * openBrowserSheet 与 openFileInBrowser 走 window.open，openFile、closeSheet 与
 * openSubagentSheet 无操作并留一行 console.info——浏览器里没有系统默认应用可调，
 * 也没有页签可开：页签是宿主的概念，window.open 开不出一个只读镜像会话（它不是一个 URL）。
 *
 * 每次动作都现取一次 shell 对象：通道连接在 qwebchannel.ts 里缓存，这里多一次
 * 属性读取的代价可以忽略；不缓存「没有 shell」是给降级环境留后路（宿主晚补）
 * 也让测试能在同一进程里切换两种环境。
 */
import { connectChannel } from "./qwebchannel";

/** 宿主 ShellBridge 的 QWebChannel 形状（方法名与 Q_INVOKABLE 一一对应）；
 * openFileInBrowser 与 openSubagentSheet 后到（前者 visualize 卡、后者名册行），
 * 旧宿主可以没有 */
interface QtShellObject {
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

/** 取外壳通道对象：连接失败或通道里没有形状完整的 shell 对象都算没有。
 * 必须的三个方法是通道原有的；可选成员不在判据里——旧宿主的通道照常可用 */
async function shell(): Promise<QtShellObject | null> {
  try {
    const objects = await connectChannel();
    const raw = objects.shell as Partial<QtShellObject> | undefined;
    if (
      !raw ||
      typeof raw.openExternal !== "function" ||
      typeof raw.openFile !== "function" ||
      typeof raw.openBrowserSheet !== "function" ||
      typeof raw.closeSheet !== "function"
    ) {
      return null;
    }
    return raw as QtShellObject;
  } catch {
    return null;
  }
}

/** 用系统默认浏览器/邮件客户端打开链接；无外壳通道时退回 window.open */
export async function openExternal(url: string): Promise<void> {
  const host = await shell();
  if (host) {
    host.openExternal(url);
    return;
  }
  window.open(url, "_blank", "noopener");
}

/** 用系统默认应用打开文件（相对路径由宿主按会话 cwd 解析）；无桥时无操作 */
export async function openFile(path: string): Promise<void> {
  const host = await shell();
  if (host) {
    host.openFile(path);
    return;
  }
  console.info("[shell] 没有外壳通道，忽略打开文件：", path);
}

/** 请外壳新开一个浏览器 sheet 装载链接；无桥时退回 window.open */
export async function openBrowserSheet(url: string): Promise<void> {
  const host = await shell();
  if (host) {
    host.openBrowserSheet(url);
    return;
  }
  window.open(url, "_blank", "noopener");
}

/** 请外壳关闭本会话 sheet（/quit）：不带 id——桥是 per-sheet 的，外壳只关
 * 桥自己所属的 sheet，页面说不出别的 sheet；无桥时无操作（夹具里没有页签） */
export async function closeSheet(): Promise<void> {
  const host = await shell();
  if (host) {
    host.closeSheet();
    return;
  }
  console.info("[shell] 没有外壳通道，忽略关闭页签请求");
}

/**
 * 请外壳开（或聚焦）一条子代理运行的只读页签（名册行的直达入口）。
 * 页签的创建、镜像地址的拼法与 focus-or-create 幂等全在宿主（ShellStore
 * .openSubsessionSheet）：页面只递两段 id 与标题，既不拼地址也不解地址。
 * 宿主缺席时（开发夹具 / 旧宿主）无操作并留一行日志——没有页签可开，
 * window.open 也开不出一个只读镜像会话。
 */
export async function openSubagentSheet(captainId: string, runId: string, title: string): Promise<void> {
  const host = await shell();
  if (host?.openSubagentSheet) {
    host.openSubagentSheet(captainId, runId, title);
    return;
  }
  console.info("[shell] 没有外壳通道，忽略打开子代理页签：", captainId, runId);
}

/**
 * 请外壳聚焦一个待答会话的页签（issue_14 跨 sheet 注意力 toast 的点击动作）。
 * 开容器、活页签、跳到首张待答 ask 卡全在宿主（ShellStore.focusSessionSheet）；
 * 页面只递会话 uuid。宿主缺席时（开发夹具 / 旧宿主）无操作并留一行日志。
 */
export async function focusSession(sessionId: string): Promise<void> {
  const host = await shell();
  if (host?.focusSession) {
    host.focusSession(sessionId);
    return;
  }
  console.info("[shell] 没有外壳通道，忽略聚焦会话页签：", sessionId);
}

/**
 * 在应用内浏览器 sheet 打开工作区文件（visualize 卡的 web 可渲染交付物）：
 * 相对路径由宿主按会话 cwd 解析成 file:// 再走 openBrowserSheet 的白名单。
 * 旧宿主没有这个入口时，页面自己拼 file://（cwd 只有宿主知道，这里只能按
 * 根拼出意图）；都没有时退回 window.open。
 */
export async function openFileInBrowser(path: string): Promise<void> {
  const host = await shell();
  if (host?.openFileInBrowser) {
    host.openFileInBrowser(path);
    return;
  }
  window.open(new URL(path.replace(/^\/+/, ""), "file:///").href, "_blank", "noopener");
}

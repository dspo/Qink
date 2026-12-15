/**
 * 信纸桥客户端（宿主 ↔ 页面的框架级面）：宿主侧是 SheetBridge
 * （src/backend/host/SheetBridge.{h,cpp}），WebAppSheet 以 WebChannel.id "sheet"
 * 注册进每个 web sheet 的通道。与 sidecar 无关——它是 Tauri @tauri-apps/api
 * 里窗口主题/标题/事件那一类：页面经它读外壳主题（dark）、上报标题（title
 * 写回宿主，QWebChannel 可写属性）、声明自己已接上通道（attach），并收宿主
 * 的通知（notice → noticed 信号）。跟频道打交道的面不在这（qink-plugin-shell
 * 的页面侧绑定 @steer/plugin-shell）。
 *
 * 宿主 → 页面的通知只投给已连接的页面（落在没有页面的桥上就是静默丢失），
 * 所以页面每次加载成功、连上 WebChannel 后都要 attach() 一次。
 */
import { connectChannel, isQtSignal, subscribe, type QtSignal } from "./qwebchannel";

/**
 * 宿主 SheetBridge 的 QWebChannel 形状（方法名与 Q_INVOKABLE 一一对应，信号
 * 名与 Qt 信号一一对应）。三个属性带 NOTIFY：QWebChannel 连接后已同步，这里
 * 读到的就是现值。
 */
interface SheetBridgeRaw {
  dark: unknown;
  title: unknown;
  attached: unknown;
  attach(this: unknown): void;
  notice(this: unknown, name: string, data: Record<string, unknown>): void;
  noticed: QtSignal;
  darkChanged: QtSignal;
}

/** 形状判据：信纸桥的两个方法与两个信号都要在（缺一就是别的对象或半截宿主） */
function isSheetBridge(raw: unknown): raw is SheetBridgeRaw {
  if (typeof raw !== "object" || raw === null) return false;
  const candidate = raw as Partial<SheetBridgeRaw>;
  return (
    typeof candidate.attach === "function" &&
    typeof candidate.notice === "function" &&
    isQtSignal(candidate.noticed) &&
    isQtSignal(candidate.darkChanged)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * 信纸桥的页面侧客户端。dark / attached 是宿主 → 页面的只读面（getter 读
 * 现值）；title 是页面 → 宿主的写回（赋值即经 QWebChannel 写进宿主属性）。
 * onNotice / onDarkChanged 返回退订函数。
 */
export interface SheetBridgeClient {
  /** 外壳是否深色主题（宿主同步；变化经 onDarkChanged 通知） */
  readonly dark: boolean;
  /** 页签标题：页面写，宿主转写给自己的 sheet handle */
  title: string;
  /** 页面是否已接上通道（attach() 置 true；视图卸载时宿主写回 false） */
  readonly attached: boolean;
  /** 页面接上通道后调一次（每次页面加载成功后都要调） */
  attach(): void;
  /** 宿主 → 页面的通知：name 是框架级词汇（宿主定），data 不透明原样交付 */
  onNotice(cb: (name: string, data: Record<string, unknown>) => void): () => void;
  onDarkChanged(cb: (dark: boolean) => void): () => void;
}

/**
 * 取信纸桥：连接失败或通道里没有形状完整的 sheet 对象（缺 attach / notice
 * 方法，或缺 noticed / darkChanged 信号）都 reject，调用方自行 catch 降级。
 */
export async function connectSheetBridge(channelId = "sheet"): Promise<SheetBridgeClient> {
  const objects = await connectChannel();
  const raw = objects[channelId];
  if (!isSheetBridge(raw)) {
    throw new Error(`通道里没有形状完整的 ${channelId} 对象`);
  }
  return {
    get dark() {
      return !!raw.dark;
    },
    get title() {
      return String(raw.title ?? "");
    },
    set title(value: string) {
      // QWebChannel 生成的属性 setter：赋值即发 Qt.setProperty 给宿主
      raw.title = value;
    },
    get attached() {
      return !!raw.attached;
    },
    attach() {
      raw.attach();
    },
    onNotice(cb) {
      return subscribe(raw.noticed, (name, data) => cb(String(name), isRecord(data) ? data : {}));
    },
    onDarkChanged(cb) {
      // 无参信号：QWebChannel 先更新属性缓存再派发 NOTIFY，回调里读到的是新值
      return subscribe(raw.darkChanged, () => cb(!!raw.dark));
    },
  };
}

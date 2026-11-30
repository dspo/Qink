/**
 * 标题扩展：无工具、无技能——只装权威条目的写入口。条目经扩展的
 * pi.appendEntry 写才会发 entry_appended 给页面（与 ask 同一缝）；扩展
 * 工厂在资源装配时就执行，早于语义桥就位，所以这里只装写入口。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ZuExtension } from "../registry";
import type { TitleExtensionHost } from "../title/surface";

export function titleExtension(bridge: TitleExtensionHost) {
  return (_settings: unknown): ((pi: ExtensionAPI) => void) => {
    return (pi: ExtensionAPI): void => {
      bridge.appendEntry = (customType, data) => pi.appendEntry(customType, data);
    };
  };
}

/** 装配层的注册表条目；桥引用按会话建立。 */
export function titleExtensionEntry(bridge: TitleExtensionHost): ZuExtension {
  return { name: "title", factory: titleExtension(bridge) };
}

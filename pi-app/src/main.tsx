/**
 * pi-app 的入口：语言读一次、接 Markdown 宿主、挂会话页。
 *
 * 页面不依赖路由——桥才是地址（会话 id 与只读形态都读桥），所以没有路由库。
 * 宿主装载页面用的 URL 形状不变（#/containers/<容器 id>/pi-sessions/<会话 id>，
 * 只读页签 /containers/<容器 id>/subsessions/<船长 id>/<运行 id> 或 /subsessions/…），
 * 对页面只是定位式：哪条形状装进来的都是同一张会话页。
 *
 * 不包 StrictMode（设计规格 §4）：Base UI 1.9 在开发模式的双重挂载下会把对话框
 * 的嵌套计数算错，Esc 随之失效。
 */
import { createRoot } from "react-dom/client";
import { configureMarkdownHost, primeHighlighter } from "@/components/markdown";
import { PiSessionPage } from "@/session/page/session-page";
import { openLink } from "./bridge/open-link";
import { dark } from "./store/sessions";
import { followSystemLocale } from "./ui/i18n";
import "@/styles/globals.css";
import "@/styles/base.css";

// 语言读一次系统设置；运行中不跟随（话不在指针下变语言）
followSystemLocale();
// 宿主注入：链接缺省打开走桥（单击集成浏览器新页签、主修饰键系统默认
// 浏览器、危险 scheme 拒绝）；mermaid 主题跟随外壳深浅
configureMarkdownHost({
  openLink,
  theme: { get: () => (dark.value ? "dark" : "default"), subscribe: (cb) => dark.subscribe(cb) },
});
// shiki 高亮器在后台装；就绪前代码块先落普通 <pre>，就绪后组件自动重渲染
primeHighlighter();

createRoot(document.getElementById("root")!).render(<PiSessionPage />);

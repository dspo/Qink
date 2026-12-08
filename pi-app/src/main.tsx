import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter, Route, Routes } from "react-router";
import { configureMarkdownHost, primeHighlighter } from "@steer/markdown";
import { PiSessionPage } from "./app";
import { openLink } from "./bridge/open-link";
import { dark } from "./store/sessions";
import { followSystemLocale } from "./ui/i18n";
import "./app.css";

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

// hash 路由：页面经 qrc 装载，path 路由没有文件系统可依靠。
// 会话页在功能上不依赖路由参数（桥才是地址），路由只是给宿主留的定位方式。
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <HashRouter>
      <Routes>
        <Route path="/containers/:containerId/pi-sessions/:sessionId" element={<PiSessionPage />} />
        {/* 子代理只读页签（kind subsession）的路由形状：宿主侧 pageUrl 走两段
            （/containers/<cid>/subsessions/<captainId>/<runId>，无容器时退回
            /subsessions/<captainId>/<runId>）；与上面同口径——页面功能不依赖路由
            参数（桥才是地址，只读形态读桥的 readOnly），这两条只是给宿主的定位式 */}
        <Route path="/containers/:containerId/subsessions/:captainId/:runId" element={<PiSessionPage />} />
        <Route path="/subsessions/:captainId/:runId" element={<PiSessionPage />} />
        <Route path="*" element={<PiSessionPage />} />
      </Routes>
    </HashRouter>
  </StrictMode>,
);

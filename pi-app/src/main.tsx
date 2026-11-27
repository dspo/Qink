import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter, Route, Routes } from "react-router";
import { PiSessionPage } from "./app";
import { followSystemLocale } from "./ui/i18n";
import { primeHighlighter } from "./markdown/render";
import "./app.css";

// 语言读一次系统设置；运行中不跟随（话不在指针下变语言）
followSystemLocale();
// shiki 高亮器在后台装；就绪前代码块先落普通 <pre>，就绪后组件自动重渲染
primeHighlighter();

// hash 路由：页面经 qrc 装载，path 路由没有文件系统可依靠。
// 会话页在功能上不依赖路由参数（桥才是地址），路由只是给宿主留的定位方式。
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <HashRouter>
      <Routes>
        <Route path="/containers/:containerId/pi-sessions/:sessionId" element={<PiSessionPage />} />
        <Route path="*" element={<PiSessionPage />} />
      </Routes>
    </HashRouter>
  </StrictMode>,
);

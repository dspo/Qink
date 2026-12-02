import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { primeHighlighter } from "./highlight";
import "./app.css";

// shiki 高亮器在后台装；就绪前文本预览先落普通 <pre>，就绪后自动重渲染
primeHighlighter();

// 单页，无路由：桥才是地址（root 由宿主经 codespace 桥注入）
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

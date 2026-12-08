/**
 * 组件测试的 DOM 预载：bunfig.toml 的 [test] preload 指到本文件。
 * happy-dom 注册成全局 window 后 @testing-library/react 才有 document 可挂。
 * 两处环境差异在这里收口：延迟装载的重依赖（shiki、mermaid）关掉——断言
 * 的是结构，不拉大库；DOMPurify 换 jsdom 的 window——happy-dom 的 DOM
 * 实现与它不兼容，白名单匹配会坏。
 */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { JSDOM } from "jsdom";
import { bindPurifierToWindow, setLazyLibsEnabled } from "@steer/markdown/testing";
import { configureMarkdownHost } from "@steer/markdown";
import { openLink } from "./bridge/open-link";

GlobalRegistrator.register();
setLazyLibsEnabled(false);
bindPurifierToWindow(new JSDOM("").window);
// 与 main.tsx 入口同款宿主接线（测试环境 = 生产接线镜像；包内链接缺省
// 行为走真桥，与运行时一致）
configureMarkdownHost({ openLink });

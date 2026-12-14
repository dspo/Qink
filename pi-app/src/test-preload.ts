/**
 * 组件测试的 DOM 预载：bunfig.toml 的 [test] preload 指到本文件。
 * happy-dom 注册成全局 window 后 @testing-library/react 才有 document 可挂。
 *
 * 次序要紧：先登记 happy-dom 的全局，再加载其余模块。ESM 的静态 import 一律
 * 先于模块体求值，而 @floating-ui/react-dom 在求值时用 `typeof document` 定死
 * isClient——DOM 还没登记就加载，它永远按服务端走（算位置的 layout effect
 * 成了 noop），Base UI 的弹层在测试里再也打不开。凡会牵出 Base UI 的模块都
 * 不能写成这里的静态 import（components/markdown 经复制钮牵到
 * components/ui/button），所以登记之后一律动态 import。契约由
 * test-preload.test.ts 钉住。
 *
 * Markdown（components/markdown，Streamdown 包装）的宿主接线与生产入口同款：
 * 链接缺省打开走真桥；重依赖（shiki、mermaid）关掉——断言的是结构，不拉大库。
 */
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

const { configureMarkdownHost, setLazyLibsEnabled } = await import("./components/markdown");
const { openLink } = await import("./bridge/open-link");

setLazyLibsEnabled(false);
// 与 main.tsx 入口同款宿主接线（测试环境 = 生产接线镜像；包内链接缺省
// 行为走真桥，与运行时一致）
configureMarkdownHost({ openLink });

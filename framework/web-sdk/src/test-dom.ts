/**
 * bun test 的 DOM 预载：bunfig.toml 的 [test] preload 指到本文件（镜像
 * pi-app/src/test-preload.ts）。happy-dom 注册成全局 window 后连接机制才有
 * document/window 可用。根链经 test:web-sdk 单独起进程跑本包，DOM 全局
 * 不会泄漏给其他包的测试。
 */
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
# @steer/markdown

Markdown 渲染管线包：markdown-it（html:false）→ DOMPurify 消毒 → 部件装饰 →
块级 HTML + React `Markdown` 组件。对话（pi-app）与代码空间（codespace-app）
共用同一套管线，统一两端的 markdown 用户体验。抽自 pi-app/src/markdown
（复杂度隔离施工第二项）。

## 导出面（三档）

| 子路径 | 内容 | 受众 |
|---|---|---|
| `.` | `Markdown` 组件、`MarkdownClasses`/`MarkdownStyles`、`configureMarkdownHost`、`primeHighlighter`、`registerFence`（扩展缝） | 宿主消费面 |
| `./pipeline` | `parseBlocks` / `renderBlockHtml` / `closeStreaming` / `fenceLanguage` / `sanitizeHtml` / `svgImageMarkup`——消毒/切块/流式补全的实现细节 | 高级用法（自组管线） |
| `./testing` | `bindPurifierToWindow` / `setLazyLibsEnabled` | 仅测试 |
| `./markdown.css` | 兜底排版（颜色全走宿主 CSS 令牌换肤） | 宿主样式接线 |

## 宿主注入

应用入口一次性调用：

```ts
configureMarkdownHost({
  openLink,                                                        // 链接缺省打开（桥/系统浏览器，危险 scheme 拒绝）
  theme: { get: () => (dark ? "dark" : "default"), subscribe },    // mermaid 主题源（get+subscribe，useSyncExternalStore 直读）
});
```

未配置时诚实降级：链接点击 warn 一次、不导航；mermaid 主题恒 default。
包不绑定任何响应式库（`@preact/signals-core` 仅用于包内 `highlighterReady`
信号）。

## 成员依赖台账（许可审计事实面）

| 依赖 | 版本（exact pin） | 许可 | 用途 |
|---|---|---|---|
| markdown-it | 15.0.3 | MIT | Markdown 解析（html:false） |
| markdown-it-task-lists | 2.1.1 | ISC（宽松） | GFM 任务列表 |
| markdown-it-footnote | 4.0.0 | MIT | 脚注 |
| @vscode/markdown-it-katex | 1.1.2 | MIT | 公式（output: mathml） |
| katex | 0.19.1 | MIT | TeX 排版（MathML 输出，不带字体） |
| dompurify | 3.5.0 | Apache-2.0 OR MPL-2.0（取 Apache-2.0） | 消毒 |
| shiki | 4.6.0 | MIT | 代码高亮（shiki/core 细粒度、动态加载） |
| mermaid | 12.3.0 | MIT | 图（动态加载，strict 级别） |
| @preact/signals-core | 1.14.5 | MIT | 包内 highlighterReady 信号 |
| react（peer） | 19.3.1 | MIT | 组件运行时（宿主供给） |

## fence 扩展缝

`registerFence(lang, renderer)` 按围栏语言注册渲染器，同步返回受信 HTML
（不经过消毒，渲染器为自己的安全性负责）；返回 `null` 退回普通代码块。
内置 `svg`（按图片嵌入的沙箱策略）与 `mermaid`（占位容器 + 组件侧延迟装配，
串行队列）。异步渲染器（如 A2UI）走同一模式：注册输出占位容器的 renderer，
容器由组件侧装配。

## 安全模型

模型输出是不可信输入：原始 HTML 关闭，最终 HTML 过 DOMPurify（html + mathMl
profile，`<style>` 明确禁掉）；`<script>`/事件属性/`javascript:` 不生效；
`<img>` 只放行 `data:image/(png|jpeg|gif|webp)`（`allowRemoteImages` 可放开
http/https）；`svg` 围栏按图片嵌入（`<img>` 平台级沙箱）。围栏渲染器的受信
产物不进待消毒字符串（槽位表机制），消毒与图片过滤完成后才放回。

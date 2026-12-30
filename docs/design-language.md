# Steer 设计语言（Zu）统一规范

QML 壳与 codespace-app 视觉的唯一规范。**pi-app 豁免**（用户拍板）：会话页自成一套
设计系统（[pi-app-v2-design.md](pi-app-v2-design.md)），令牌、字体、图标都在 pi-app
内声明，不取 `@steer/theme` 与 `@steer/icons`，也不在 `design-lint` 的扫描范围内。
token 与图标的**唯一声明点**是
`@steer/theme`（`theme/src/tokens.ts`）与 `@steer/icons`（`icons/src/registry.ts`）；
`Steer/Theme.qml`、`Steer/Glyph.qml`、`theme/theme.css`、React `Glyph` 均为生成产物
（`bun run gen:design`），alignment 测试逐字节钉死。**手改生成产物 = 破红线**。

可视裁决记录：`.agents/artifacts/steer-design-decisions.html`（本仓内，浏览器直接打开）。

## 1. 设计性格

冷静的工具，克制的品牌：

1. **语义优先于外观**——消费面只引语义 token（`surface/foreground/interactive/feedback-*`），
   不写长相值。领域惯例色（git/diff、文件类型品牌色、DAG 泳道、agent 状态色）显式归 domain 层。
2. **海拔即层级**——inset（侧栏）→ elevation-1（卡片）→ 2（弹层）→ 3（对话框）；
   层级靠海拔与字重，不靠边框堆叠。
3. **一套字阶、两种语域**——UI chrome 紧凑档（10/11/12/13/14）；阅读内容（对话转录、
   markdown 散文）15/400 起。每屏最多 3–4 个字号出场。例外：Piano 对话面（sheet +
   Composer）整面单字号 `uiLg` 14（用户裁决，见 §5；CodeCard 代码块/行号/语言标签
   统一 `uiSm` 12 为后续例外）。
4. **状态双通道**——颜色 + 图标/文字，不许纯色表意。
5. **动效有预算**——小件 120ms、面板 180ms、滑动 260ms；enter 减速 / exit 加速；
   尊重 reduceMotion（QML `--reduce-motion` 旗标 / web `prefers-reduced-motion`）。

## 2. Token 架构

```
primitives（tokens.ts 内原始值，唯一允许 hex 处）
  → semantic（surface/ink/interactive/feedback/border/geometry/type/space/motion/elevation）
  → domain（git-*/diff-*、meerkat-*、sheetsQuad*、graph-lane*、file-icon 品牌色、agent 色相、md-* markdown 配色、code-* 代码块语法高亮）
```

- domain `md-*`：markdown 语义色（text/heading/strong/emphasis/code/link-text/
  block-quote/horizontal-rule/list-item/list-enumeration/code-block），取自
  opencode v2 markdown palette（`packages/tui/src/theme/assets/v2/opencode.json`，
  MIT）；消费面只引 `Theme.md*`。
- domain `code-*`：代码块语法高亮色（keyword/string/comment/entity/constant/regex），
  取自 GitHub Light / GitHub Dark 语法配色（Shiki themes `github-light` / `github-dark`，
  MIT，Copyright (c) 2021 Pine Wu、(c) 2023 Anthony Fu；只采用十六进制色值；深色
  `code-comment` 取 GitHub 现行 `#8b949e` 以满足 WCAG AA，classic `#6a737d` 在深底仅
  3.85:1）；消费面只引 `Theme.code*`（Piano `CodeCard`）。
- 字阶：`ui-2xs 10 / ui-xs 11 / ui-sm 12 / ui-base 13 / ui-lg 14 / reading-base 15 / reading-lg 16`；
  字重 `regular 400 / medium 500 / semibold 600`（KaTeX 粗体 700 是排版参数，例外保留）。
  字阶映射规则：同值直取，其余最近档、tie 取小；9/10 → ui-2xs；chrome 标题 15/16 → ui-lg。
- 决策记录（归档裁决）：chrome 标题 15/16 → uiLg(14) 共七处——ConfirmDialog、TerminationDialog、
  ProjectDialog、PlaceholderSheet、RestoreGateSheet、TerminalSheet（GPU 提示）、AboutContent。
  阅读语域只锁转录/markdown 正文（reading-base 15 起），
  对话框/页签/关于页标题属 chrome，紧凑档收口，不为标题单独开字阶。
  例外：Piano 对话面正文保持 uiLg 14、不进阅读语域（用户裁决，见 §5）。
- 间距十档：`2/4/6/8/10/12/16/24/32/48`。映射规则：同值直取，其余最近档、tie 取小；
  像素调谐几何（页签药丸/轨道、分隔柄、红绿灯避让等）保留字面量并注 `tuned`。
- 圆角：`small 4 / control 8 / row 10 / card 12 / canvas 14 / full 999`；真圆/药丸一律 full。
- 海拔：`elevation-1/2/3`（源 pi-app shadowCard/Raised/Dialog 词汇）。
- 深色品牌紫统一 `#8b7cf6`（与 primary 同值，用户拍板）。
- 离屏渲染墨色走 `Theme.inkFor(isDark)`（随 job 缓存键，不随环境 Theme），单源发射。

## 3. 图标

注册表按**语义名**键控，一名一形；20 盒 stroke 1.5 圆头圆角为基准语音（24 盒条目按盒换算 stroke）。
正典裁决（用户拍板）：pi-app 系取 chat/terminal/branch/search/folder/file/copy（v1 期的
消费面；pi-app v2 改用 lucide-react，见 §5）；QML 系取
close/code/tree/alert/stop/globe/reload/commit/archive/more/sidebar/sort/caret-*/chevron-*/pulse/pi/check/plus/minus；
**gear 取 lucide settings（ISC，台账见 icons/README.md）**；diff 保持 QML 加减线。
字符图标（✓✕×↑↓▸○⊘↻⋯⇄←●✎⌕◐）全退役换注册字形（◐ → circle-half：圆描边 + 左半圆填充）；
排版符号（⇥ ❝ ◇  ◈）与量宽件不在门禁集。门禁扫任意 QML 字符串字面量（含 helper 返回值），
不只 `text:` 绑定。
`send` 为 `arrow-up` 别名；`markup` 收带斜杠形、`code` 保持无斜杠。
codespace 文件型形状区分度由 braces/text/hash/markup/sliders/image 恢复，品牌色叠加其上。

## 4. Spinner taxonomy（分层合理，用户判断）

| 层 | 语境 | 语音 | 规格源 |
|---|---|---|---|
| L1 | 行内状态（多实例小尺寸） | 旋转弧 270° | 900ms/圈、stroke 1.5 |
| L2 | 原生面板工作态 | 像素点阵 3×3 | working 1820ms / waiting 1200ms / error 呼吸，12fps 相位锁 |
| L3 | 页面级加载/品牌时刻 | 像素狐獴 | 12×14 网格、3 槽/秒、6 槽循环 |
| L4 | agent/TUI 语境 | braille 点阵 | 80ms/帧 |

每层单一规格、跨端共享实现；codespace 缺加载指示按映射补齐。

## 5. 字体与可达性

- UI 全端 Geist（OFL 随包）；等宽统一 JetBrains Mono（OFL，终端已随包）——资产单源收口见交付清理。
- **pi-app 豁免（用户拍板）**：会话页按 [pi-app-v2-design.md](pi-app-v2-design.md) 自成一套——
  Geist Sans / Geist Mono（可变字重、真斜体，npm 包 `@fontsource-variable`）、自己的字阶与
  密度、lucide 图标。既有的 sheet 半档与 `light 300` 令牌随之从 `@steer/theme` 退役；
  QML 壳、codespace 与原生终端维持 JetBrains Mono 与阅读语域 15/400/1.6。
- **Piano 对话面（QML）走外壳 token（用户裁决）**：字号 / 字重 / 等宽 / 颜色一律取 `Theme`
  （markdown 配色走 domain 层 `Theme.md*`，消费面不写 hex），`PianoTokens` 收窄为字体族
  与几何单源（不再自带字阶与行高）；等宽统一 `PianoTokens.mono = Geist Mono`。两处豁免：
  无衬线保留 Geist（`PianoTokens.sans`，woff2 随 pi-app dist 入 qrc），不随 QML 壳的系统
  默认字体；转录 / markdown 正文不进阅读语域，保持 `uiLg` 14。行高：界面文字取字体自然
  行高；正文 / 思考 = 字号 × 1.6；CodeCard 代码块取 Geist Mono 自然行盒（12px → 16）。
  **Piano 单字号与 markdown 扁平视觉（用户裁决，2026-12-30）**：Piano 面（sheet 内容 +
  Composer，含 chrome、弹层与表格）统一 `uiLg` 14 单一字号，不再区分主/辅字号；
  层级只靠 `Theme.md*` 颜色、字重、斜体、H1 下划线、QML 左引用竖线与段距表达。豁免：数学
  公式内部比例（分数/上下标/根号）、Mermaid/SVG 图形内文字，以及代码块 `CodeCard`——
  代码正文 / 行号 / 语言标签统一 `uiSm` 12，卡片 1px `Theme.line` 边框 + `radiusControl`
  8 圆角、无底纹、行号 gutter 不进选区、最多显示 10 行（超出上下滚动、不挂滚动条），
  语法高亮改用 GitHub Light/Dark `Theme.code*` 配色（见 §2），其余 markdown 仍走
  opencode palette。配色对标
  opencode v2 markdown palette（MIT，出处见上）；浅色模式部分 token 在 `#ffffff` 上对比度
  低于 WCAG AA（`mdHeading/mdStrong #d68c27`、`mdEmphasis/mdBlockQuote #b0851f`、
  `mdCode #3d9a57`、`mdLinkText #318795`）是继承自 opencode light 的已知取舍，用户裁决
  **优先保持与 opencode 配色对齐，不自行调暗**；如未来无障碍要求收紧，再统一修订
  `theme/src/tokens.ts` domain 层而非消费面。
  **字体与 pi-app 一致（用户裁决）**：Piano 对话面用 Geist（sans）+ Geist Mono（mono，
  woff2 随 pi-app dist 入 qrc，Main.qml FontLoader 注册；Maple Mono 方案已退役移除）；
  QML 壳其余部分维持 JetBrains Mono。
- 焦点环全端 `2px primary + offset 2`（WCAG ≥3:1；浅色 ring 淡紫对比不足，退役为焦点色）。
  豁免口径：输入类控件（TextField/ComboBox/SpinBox 等）焦点指示 = 1px border 色交换（primary），
  外环会与原 border 叠双框，鼠标点击出焦点指示是惯例；按钮/菜单类 = 2px primary 外环 offset 2
  且仅键盘授焦可见——Controls Menu hover 即授焦，条目环加
  `focusReason !== Qt.MouseFocusReason` 门禁（focusReason 是 Control 属性）；
  Rectangle 基按钮（IconButton/ActionButton）的 MouseArea 点击不授焦，天然键盘-only。
- **滚动条全端隐藏（用户裁决）**；空间 affordance 由可滚方向边缘渐隐 + scroll-more 补；
  键盘滚动不受影响。`feedback-audit` 契约已按此演进（隐藏豁免 hover 揭示审计 + 正向断言）。
- 外观设置：宿主级 `host.appearance`（light/dark/system，默认 system），
  `AppearanceController` 派生 `Theme.dark`（system 档监听 `styleHints.colorScheme`），
  桥 `dark` 布尔同步 web；`WebEngineView.backgroundColor` 绑 `Theme.background` 消白闪。

## 6. 护栏

- `script/design-lint.sh`：QML 裸 hex / 图标 Unicode / web 任意字号 / web 裸 hex 计数门禁
  （web 各项只扫 codespace-app，pi-app 豁免；白名单：TitleBar 红绿灯系统惯例色、
  codespace graph-lane domain 声明、file-icon 品牌色、测试文件）。
- `script/theme-token-sync.test.mjs`：QML ↔ theme.css 语义色逐值同步。
- `theme/test/alignment.test.ts`、`icons/test/alignment.test.ts`：生成产物重跑幂等钉死。
- `icons/test/path.test.ts`：SVG d → Canvas transpiler（arc→bezier 误差 <0.05）。

## 7. 消费面结构

- QML：`Theme.*` / `Glyph`；设置页宿主统一渲染契约（subapp-framework §6.4）。
- web（codespace-app）：`@import "@steer/theme/theme.css"`，别名层保持 BEM 消费不断
  （`--muted` 语义修正为文字色）。
- 共享组件：`@steer/ui`（dialog/dropdown/popover/toast/按钮规格），codespace 消费；
  pi-app 用自己的 shadcn/ui 组件层。
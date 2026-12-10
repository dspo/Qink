# Steer 设计语言（Zu）统一规范

全端（QML 壳 + pi-app + codespace-app）视觉的唯一规范。token 与图标的**唯一声明点**是
`@steer/theme`（`theme/src/tokens.ts`）与 `@steer/icons`（`icons/src/registry.ts`）；
`Steer/Theme.qml`、`Steer/Glyph.qml`、`theme/theme.css`、React `Glyph` 均为生成产物
（`bun run gen:design`），alignment 测试逐字节钉死。**手改生成产物 = 破红线**。

可视裁决记录：`.agents/artifacts/steer-design-decisions.html`（本仓内，浏览器直接打开）。

## 1. 设计性格

冷静的工具，克制的品牌：

1. **语义优先于外观**——消费面只引语义 token（`surface/foreground/interactive/feedback-*`），
   不写长相值。领域惯例色（git/diff、文件类型品牌色、DAG 泳道、agent 身份色）显式归 domain 层。
2. **海拔即层级**——inset（侧栏）→ elevation-1（卡片）→ 2（弹层）→ 3（对话框）；
   层级靠海拔与字重，不靠边框堆叠。
3. **一套字阶、两种语域**——UI chrome 紧凑档（10/11/12/13/14）；阅读内容（对话转录、
   markdown 散文）15/400 起。每屏最多 3–4 个字号出场。
4. **状态双通道**——颜色 + 图标/文字，不许纯色表意。
5. **动效有预算**——小件 120ms、面板 180ms、滑动 260ms；enter 减速 / exit 加速；
   尊重 reduceMotion（QML `--reduce-motion` 旗标 / web `prefers-reduced-motion`）。

## 2. Token 架构

```
primitives（tokens.ts 内原始值，唯一允许 hex 处）
  → semantic（surface/ink/interactive/feedback/border/geometry/type/space/motion/elevation）
  → domain（git-*/diff-*、meerkat-*、sheetsQuad*、graph-lane*、file-icon 品牌色、agent 色相）
```

- 字阶：`ui-2xs 10 / ui-xs 11 / ui-sm 12 / ui-base 13 / ui-lg 14 / reading-base 15 / reading-lg 16`，
  另有 pi-app sheet 半档（css-only，QML 暂不消费）：`ui-2xs-half 10.5 / ui-xs-half 11.5 / ui-sm-half 12.5`、
  `md-h1 17`；字重 `light 300（仅 pi-app sheet） / regular 400 / medium 500 / semibold 600`
  （KaTeX 粗体 700 是排版参数，例外保留）。
  字阶映射规则：同值直取，其余最近档、tie 取小；9/10 → ui-2xs；chrome 标题 15/16 → ui-lg。
- 决策记录（归档裁决）：chrome 标题 15/16 → uiLg(14) 共七处——ConfirmDialog、TerminationDialog、
  ProjectDialog、PlaceholderSheet、RestoreGateSheet、TerminalSheet（GPU 提示）、AboutContent。
  阅读语域只锁转录/markdown 正文（reading-base 15 起；pi-app sheet 转录语域按 §5 分叉取 ui-base 13/18px/light 300），
  对话框/页签/关于页标题属 chrome，紧凑档收口，不为标题单独开字阶。
- 间距十档：`2/4/6/8/10/12/16/24/32/48`。映射规则：同值直取，其余最近档、tie 取小；
  像素调谐几何（页签药丸/轨道、分隔柄、红绿灯避让等）保留字面量并注 `tuned`。
- 圆角：`small 4 / control 8 / row 10 / card 12 / canvas 14 / full 999`；真圆/药丸一律 full。
- 海拔：`elevation-1/2/3`（源 pi-app shadowCard/Raised/Dialog 词汇）。
- 深色品牌紫统一 `#8b7cf6`（与 primary 同值，用户拍板）。
- 离屏渲染墨色走 `Theme.inkFor(isDark)`（随 job 缓存键，不随环境 Theme），单源发射。

## 3. 图标

注册表按**语义名**键控，一名一形；20 盒 stroke 1.5 圆头圆角为基准语音（24 盒条目按盒换算 stroke）。
正典裁决（用户拍板）：pi-app 系取 chat/terminal/branch/search/folder/file/copy；QML 系取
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
- **分叉（用户拍板）**：pi-app sheet 等宽恢复 Geist Mono（可变 woff2，`theme/assets/fonts/geist-mono/`），正文/思考基调恢复 sheet 密度（ui-base 13px/18px、light 300，含 sheet 半档 10.5/11.5/12.5 与 md-h1 17）；codespace 与 QML 壳维持 JetBrains Mono 与阅读语域 15/400/1.6。落地方式：等宽经 `ui/theme.css` 的 `:root` 覆盖 `--sheet-font-mono`（不改共享 token 值）；密度档以**新增 css-only token** 进 `@steer/theme`（仅追加、不改既有令牌，QML 侧暂不消费，alignment 测试照常钉字节）——不用同名覆盖（`--accent 别名遮蔽`教训）。共用组件面（@steer/ui dropdown 等）保持统一档，不随 pi-app 分叉。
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
  （白名单：TitleBar 红绿灯系统惯例色、codespace graph-lane domain 声明、file-icon 品牌色、测试文件）。
- `script/theme-token-sync.test.mjs`：QML ↔ theme.css 语义色逐值同步。
- `theme/test/alignment.test.ts`、`icons/test/alignment.test.ts`：生成产物重跑幂等钉死。
- `icons/test/path.test.ts`：SVG d → Canvas transpiler（arc→bezier 误差 <0.05）。

## 7. 消费面结构

- QML：`Theme.*` / `Glyph`；设置页宿主统一渲染契约（subapp-framework §6.4）。
- web：`@import "@steer/theme/theme.css"`；pi-app 保留 @font-face/@layer base/@theme inline 门面；
  codespace 别名层保持 BEM 消费不断（`--muted` 语义修正为文字色）。
- 共享组件：`@steer/ui`（dialog/dropdown/popover/toast/按钮规格），pi-app 与 codespace 同消费。
# @steer/theme

设计语言唯一声明点（QML 壳与 codespace-app；pi-app 豁免，见
`docs/pi-app-v2-design.md`）：`src/tokens.ts` 一张表生成两份 checked-in 产物——

| 产物 | 消费面 |
|---|---|
| `theme/theme.css` | Web 面（`:root` 浅色 + `[data-theme="dark"]` 深色）：codespace-app |
| `Steer/Theme.qml` | QML 外壳 singleton（浅/深语义色 + 几何/字阶/间距/动效维度） |

改值只动 `tokens.ts`，然后 `bun run gen:design`。`test/alignment.test.ts`
把产物与生成器输出逐字节钉死（遗留 pi-app token 块已退役，逐字对齐 pin
随之移除）；深色 brand 统一为 `#8b7cf6`（与 primary 同值，用户拍板）直接断言。

## 记法契约

- CSS 引用型值（`var()` / `color-mix()` / `rgba()`）保持字面：自定义属性在
  使用处解析，深色覆盖自动穿透。
- QML 色用 `#RRGGBB` / `#AARRGGBB` 字面量；与 CSS 记法不同的（scrim/shadow/
  brandTint 等 alpha 串）由 `qmlLight`/`qmlDark` 显式承载，两套表示同表共存。
- QML 专属常量（sheetsQuad 四色、sky、hoverOff/lineOff、sw* 页签切换器、
  monoFont、reduceMotion）在 `qmlExtras` 段，同样单源生成。
- `@theme inline`、`@font-face`、`@layer base` 等全局规则不属于 token，
  留在各 app；字体资产单源在本包 `assets/fonts/`（见下台账）。

## 字体资产（assets/fonts/）

全端字体资产唯一存放点。sans 面 Geist，等宽面 JetBrains Mono。
**pi-app 不在本台账里**：它豁免于全应用的视觉统一（docs/design-language.md），
web 字体取自 npm 包资产 `@fontsource-variable/geist` 与 `geist-mono`，许可文本随
`pi-app/licenses/` 走。`package.json` exports `"./assets/fonts/*"` 暴露资产子路径，
web 端 `@font-face` 以包 url 引用（Vite 解析，固定名进 dist）。

| 目录 | 资产 | 消费面 |
|---|---|---|
| `assets/fonts/geist/` | Geist-Variable.woff2 + Geist-OFL.txt + README.md（来源/SHA256） | codespace-app 的 `@font-face`（UI 正文） |
| `assets/fonts/jetbrains-mono/` | Regular/Bold/Italic/BoldItalic 四静态 ttf + JetBrainsMono-OFL.txt + README.md（来源/SHA256） | codespace web `@font-face`；QML app 级 FontLoader（`Steer/Main.qml`，`Theme.monoFont` 由此解析）；原生终端 `TerminalFont.cpp` 经 qrc `/steer/fonts/jetbrains-mono` 注册四字面 |

许可文本带家族前缀名，flat 分发目录（macOS bundle Resources、Unix
doc/steer/licenses）里互不撞名；CMake 把三份 OFL 收进 bundle/qrc/install，
web dist 只携带字体本体。

## 配色来源

- `md-*`：opencode v2 markdown palette（MIT，`packages/tui/src/theme/assets/v2/opencode.json`），
  消费面为 Piano markdown 正文。
- `code-*`：GitHub Light / Dark 语法配色，取自 Shiki 的 `github-light` / `github-dark`
  主题（MIT，Copyright (c) 2021 Pine Wu、(c) 2023 Anthony Fu，
  https://github.com/shikijs/shiki；只采用十六进制色值；深色 comment 取 GitHub 现行
  `#8b949e` 以满足 WCAG AA）。消费面为 Piano CodeCard，tree-sitter 槽位映射见
  `Steer/piano/CodeCard.qml`。

## 维度

颜色（语义/状态/meerkat 吉祥物/git-diff 领域色）、几何（radius 族）、
字阶（ui 10–14 / reading 15–16）、字重（400/500/600）、
间距（space-1..8 = 2/4/8/12/16/24/32/48）、海拔（elevation-1/2/3 box-shadow
串，QML 暂不消费）、动效（120/180/260ms + enter/exit easing）。

## 成员依赖台账（许可审计事实面）

无运行时依赖；token 值除「配色来源」列出的第三方配色外为自绘设计决策。devDependencies
仅工具链（typescript MIT、@types/bun MIT）。

随包字体资产（均 SIL OFL 1.1，许可文本在 `assets/fonts/*/`）：

| 资产 | 版权 | 许可 |
|---|---|---|
| Geist（可变 woff2） | (c) 2023 Vercel，与 basement.studio 合作 | OFL-1.1（`geist/Geist-OFL.txt`） |
| JetBrains Mono v2.304（四静态 ttf） | (c) 2020 JetBrains Mono Project Authors | OFL-1.1（`jetbrains-mono/JetBrainsMono-OFL.txt`） |

# @steer/theme

设计语言唯一声明点：`src/tokens.ts` 一张表生成两份 checked-in 产物——

| 产物 | 消费面 |
|---|---|
| `theme/theme.css` | Web 面（`:root` 浅色 + `[data-theme="dark"]` 深色；pi-app / codespace-app 迁移后以此替换各自手写 token 块） |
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

全端字体资产唯一存放点。sans 面全端 Geist；等宽面分叉：pi-app sheet 用
Geist Mono（用户拍板恢复 pi-app 自身字体方案，docs/design-language.md §5），
codespace / QML 壳 / 原生终端统一 JetBrains Mono。`package.json` exports
`"./assets/fonts/*"` 暴露资产子路径，web 端 `@font-face` 以包 url 引用
（Vite 解析，固定名进 dist）。

| 目录 | 资产 | 消费面 |
|---|---|---|
| `assets/fonts/geist/` | Geist-Variable.woff2 + Geist-OFL.txt + README.md（来源/SHA256） | pi-app / codespace-app 的 `@font-face`（UI 正文） |
| `assets/fonts/geist-mono/` | GeistMono-Variable.woff2 + GeistMono-OFL.txt + README.md（来源/SHA256） | pi-app `@font-face`（sheet 等宽，含行内代码/代码卡） |
| `assets/fonts/jetbrains-mono/` | Regular/Bold/Italic/BoldItalic 四静态 ttf + JetBrainsMono-OFL.txt + README.md（来源/SHA256） | codespace web `@font-face`；QML app 级 FontLoader（`Steer/Main.qml`，`Theme.monoFont` 由此解析）；原生终端 `TerminalFont.cpp` 经 qrc `/steer/fonts/jetbrains-mono` 注册四字面 |

许可文本带家族前缀名，flat 分发目录（macOS bundle Resources、Unix
doc/steer/licenses）里互不撞名；CMake 把三份 OFL 收进 bundle/qrc/install，
web dist 只携带字体本体。

## 维度

颜色（语义/状态/meerkat 吉祥物/git-diff 领域色）、几何（radius 族）、
字阶（ui 10–14 / reading 15–16，含 pi-app sheet 半档 10.5/11.5/12.5 与
md-h1 17，css-only，QML 暂不消费）、字重（300/400/500/600，300 仅 pi-app
sheet 消费）、
间距（space-1..8 = 2/4/8/12/16/24/32/48）、海拔（elevation-1/2/3 box-shadow
串，QML 暂不消费）、动效（120/180/260ms + enter/exit easing）。

## 成员依赖台账（许可审计事实面）

无运行时依赖；token 值为自绘设计决策。devDependencies 仅工具链
（typescript MIT、@types/bun MIT）。

随包字体资产（均 SIL OFL 1.1，许可文本在 `assets/fonts/*/`）：

| 资产 | 版权 | 许可 |
|---|---|---|
| Geist（可变 woff2） | (c) 2023 Vercel，与 basement.studio 合作 | OFL-1.1（`geist/Geist-OFL.txt`） |
| JetBrains Mono v2.304（四静态 ttf） | (c) 2020 JetBrains Mono Project Authors | OFL-1.1（`jetbrains-mono/JetBrainsMono-OFL.txt`） |

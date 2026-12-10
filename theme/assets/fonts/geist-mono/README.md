# Geist Mono（pi-app sheet 等宽字体）

pi-app sheet 的等宽字体回归 Geist Mono（用户拍板：恢复 pi-app 自身字体方案，
允许其不与 codespace / QML 壳一致——那两处等宽仍统一 JetBrains Mono，
docs/design-language.md §5 的分叉记录见该文件）。本目录是字体资产唯一存放
点（`@steer/theme`），消费面：pi-app `ui/theme.css` 的 `@font-face` 经包
url 引用可变 woff2，Vite 以固定名进 dist。

## 来源与许可

| 项 | 值 |
|---|---|
| 上游 | `https://github.com/vercel/geist-font`（Vercel，与 basement.studio 合作） |
| 形态 | 可变字体 woff2（weight 轴覆盖 @font-face 声明的 100–900） |
| 许可 | SIL Open Font License 1.1（官方许可文本带家族前缀更名存放） |
| 取回 | 自本仓 v0.1.3 `pi-app/public/fonts/GeistMono-Variable.woff2` 原样恢复（blob 50c5a55） |

| 文件 | SHA256 |
|---|---|
| `GeistMono-Variable.woff2` | `5d93ee62680bbec1abc5405c2658311f9396f6f9a821ef8551ec463887e600d4` |
| `GeistMono-OFL.txt` | 与 Geist 同一份 OFL-1.1 文本，byte 相同（sha256 `930853ee…`，见 `../geist/README.md`） |

留两份许可文本是刻意的：本仓惯例是许可文件带家族前缀更名，flat 分发目录
（macOS bundle Resources、Unix doc/steer/licenses）里与 KaTeX 的 OFL.txt
互不撞名；且各家族目录的许可随消费面独立进 bundle/qrc/install（OFL-1.1
§2 随附义务按家族履行），不共享一份。

## 升级流程

1. 从上游官方 release 取可变 woff2 与许可文本，`shasum -a 256` 记录指纹
   （下载数据不可信，与发布页核对不过就停）；
2. 替换本目录（许可更名 `GeistMono-OFL.txt`）并更新上表；
3. pi-app 重新 `bun run build`，刷新 dist 清单。

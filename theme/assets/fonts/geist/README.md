# Geist（全端 UI 字体）

全端 UI 统一 Geist（用户拍板，docs/design-language.md §5）。本目录是字体
资产唯一存放点（`@steer/theme`），消费面：codespace-app 的 `@font-face`
经包 url 引用可变 woff2，Vite 以固定名进 dist。QML 壳不加载
Geist（壳 UI 走系统字体，web 页面字体不依赖宿主注册）。
等宽消费面（codespace、QML 壳、终端）统一 JetBrains Mono
（`../jetbrains-mono/`）。pi-app v2 不取本包的字体资产（web 字体取自 npm 包
`@fontsource-variable`，许可文本在 `pi-app/licenses/`）。

## 来源与许可

| 项 | 值 |
|---|---|
| 上游 | `https://github.com/vercel/geist-font`（Vercel，与 basement.studio 合作） |
| 形态 | 可变字体 woff2（weight 轴覆盖 @font-face 声明的 100–900） |
| 许可 | SIL Open Font License 1.1（官方许可文本带家族前缀更名存放） |

| 文件 | SHA256 |
|---|---|
| `Geist-Variable.woff2` | `3626eba547294501c8a4d662c7d9ea3b49734409a4c5a1ccf12fa86429b1687e` |
| `Geist-OFL.txt` | `930853ee1daa68554d9e35c8a9175affb74f699fad9a5da6ee5ebe76379d9137` |

## 升级流程

1. 从上游官方 release 取可变 woff2 与许可文本，`shasum -a 256` 记录指纹
   （下载数据不可信，与发布页核对不过就停）；
2. 替换本目录（许可更名 `Geist-OFL.txt`）并更新上表；
3. 两 app 重新 `bun run build && bun run check:dist`，刷新 dist 清单。
# Maple Mono NF CN（Piano 对话面等宽字体）

Piano 对话面等宽改为 Maple Mono NF CN（用户裁决，Piano 二期，
docs/design-language.md §5）。外壳其余部分（QML 壳 / codespace / 原生终端）
仍统一 JetBrains Mono（见 `../jetbrains-mono/README.md`）。本目录是字体资产
唯一存放点（`@steer/theme`），只放上游官方发布的 static TTF 四字面
（Regular / Bold / Italic / BoldItalic，NF = NerdFont 图标集，CN = 中文字形）。

消费面：

- QML：`Steer/piano/PianoFonts.qml` 四个 FontLoader 加载本目录四字面
  （qrc 前缀 `/steer/fonts/maple-mono-nf-cn`），家族名 `Maple Mono NF CN`，
  由 `PianoTokens.mono` 单源消费（Steer/piano 子树）。

## 来源与版本

| 项 | 值 |
|---|---|
| 版本 | v7.9（上游官方最新 stable release，2025-12-05） |
| 来源 | `https://github.com/subframe7536/maple-font/releases/download/v7.9/MapleMono-NF-CN.zip` |
| 发布页 | `https://github.com/subframe7536/maple-font/releases/tag/v7.9` |
| 发布包 SHA256 | `af913b6322905348b3f50e4397fedc35b3a880db5effcce7969003051dcd3e94` |
| 许可 | SIL Open Font License 1.1（官方 `LICENSE.txt` 随附，带家族前缀更名存放） |

| 文件 | SHA256 |
|---|---|
| `MapleMono-NF-CN-Regular.ttf` | `bb8e8e8c263896f42555107202f1847f7a42c340a3e532df9c4d585c9794411c` |
| `MapleMono-NF-CN-Bold.ttf` | `9e0c22a032c255b2da2c073d6cca6f8cf6fd6f214ae5407eb9f1aa523713729b` |
| `MapleMono-NF-CN-Italic.ttf` | `39e6c6e611e65e6d0780f6279561f954f9db51221987d0924c45f6121eaf9054` |
| `MapleMono-NF-CN-BoldItalic.ttf` | `9d6e76fbb5767406efd1f5ae2d32f5439de3b4d4063b128e4186ad5619267120` |
| `MapleMono-NF-CN-OFL.txt` | `eb2d28d2e565a0757e3d64e34ebb452e75a0cad87c0ab3faf4e08ba7596de902` |

## 升级流程

1. 从上游官方 release 下载新 zip 到临时目录，`shasum -a 256` 与发布页
   比对（下载数据不可信，校验不过就停）；
2. 只取根目录 Regular/Bold/Italic/BoldItalic 四个 TTF 与 `LICENSE.txt`
   （更名 `MapleMono-NF-CN-OFL.txt`），替换本目录并更新上表；
3. 重新构建并跑 `STEER_TESTMOD=build/testmod sh script/run-qml-tests.sh
   tests/qml/tst_PianoFonts.qml`（FontLoader 装载 / 家族名断言）。

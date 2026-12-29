# JetBrains Mono（全端等宽字体）

全端等宽统一 JetBrains Mono（用户拍板，docs/design-language.md §5）。
**例外（Piano 二期，用户裁决）**：Piano 对话面等宽改为 Maple Mono NF CN
（`../maple-mono-nf-cn/`，`PianoTokens.mono` 单源）；本字体的消费面为
QML 壳 / codespace / 原生终端，不含 Piano sheet。
本目录是字体资产唯一存放点（`@steer/theme`），只放 JetBrains 官方发布的
static TTF 四字面（不是从任何应用包内提取的资产）。消费面：

- web（pi-app / codespace-app）：`@font-face` 经包 url 引用 Regular/Bold；
- QML 壳：`Steer/Main.qml` app 级 FontLoader 加载 Regular/Bold，
  `Theme.monoFont` 消费面由此解析；
- 原生终端：`src/backend/terminal/TerminalFont.cpp` 经
  `QFontDatabase::addApplicationFont` 注册四字面（qrc 前缀
  `/steer/fonts/jetbrains-mono`）。终端字体事实来源见
  `docs/terminal-architecture.md` §6.2 / #8：13 逻辑像素，regular 400、
  bold 700、italic 由 Italic 实例。

## 来源与版本

| 项 | 值 |
|---|---|
| 版本 | v2.304（JetBrains 官方最新 stable release，2023-01-14） |
| 来源 | `https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip` |
| 发布页 | `https://github.com/JetBrains/JetBrainsMono/releases/tag/v2.304` |
| 发布包 SHA256 | `6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf` |
| 许可 | SIL Open Font License 1.1（官方 `OFL.txt` 随附，带家族前缀更名存放） |

| 文件 | SHA256 |
|---|---|
| `JetBrainsMono-Regular.ttf` | `a0bf60ef0f83c5ed4d7a75d45838548b1f6873372dfac88f71804491898d138f` |
| `JetBrainsMono-Bold.ttf` | `5590990c82e097397517f275f430af4546e1c45cff408bde4255dad142479dcb` |
| `JetBrainsMono-Italic.ttf` | `9d0a1f7a708e6af183f1193b7e81d40da294f5c67682c085d8401c60aac8ded4` |
| `JetBrainsMono-BoldItalic.ttf` | `4039d5ce0ed225bf9c8b2c8c6436290ae2f356b7e90d70fa666227238324aa3b` |
| `JetBrainsMono-OFL.txt` | `30f0c136e3c88e422d0791acd97238870f9054a9729bc34cf2ff0d4ed8cac4ad` |

## 升级流程

1. 从 JetBrains 官方 release 下载新 zip 到临时目录，`shasum -a 256` 与发布页
   比对（下载数据不可信，校验不过就停）；
2. 只取 `fonts/ttf/` 下 Regular/Bold/Italic/BoldItalic 四个文件与根 `OFL.txt`
   （更名 `JetBrainsMono-OFL.txt`），替换本目录并更新上表；
3. 重新构建并跑 `./build/render_test`（字体注册 / 变体槽位 / 字号度量断言）。

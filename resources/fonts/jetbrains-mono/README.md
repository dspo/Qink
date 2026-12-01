# JetBrains Mono（终端内嵌字体）

集成终端默认字体的事实来源见 `docs/terminal-architecture.md` §6.2 / #8：
Otty Paper 的有效终端字体是 **JetBrains Mono**（回退 Menlo / monospace），
字号 13 逻辑像素，regular 400、bold 700、italic 由 Italic 实例。

本目录只放 JetBrains 官方发布的 static TTF 四字面（不是从任何应用包内
提取的资产），运行期经 `QFontDatabase::addApplicationFont` 注册一次
（`src/backend/terminal/TerminalFont.cpp`，qrc 前缀 `/steer/fonts/jetbrains-mono`）。

## 来源与版本

| 项 | 值 |
|---|---|
| 版本 | v2.304（JetBrains 官方最新 stable release，2023-01-14） |
| 来源 | `https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip` |
| 发布页 | `https://github.com/JetBrains/JetBrainsMono/releases/tag/v2.304` |
| 发布包 SHA256 | `6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf` |
| 许可 | SIL Open Font License 1.1（随附官方 `OFL.txt`） |

| 文件 | SHA256 |
|---|---|
| `JetBrainsMono-Regular.ttf` | `a0bf60ef0f83c5ed4d7a75d45838548b1f6873372dfac88f71804491898d138f` |
| `JetBrainsMono-Bold.ttf` | `5590990c82e097397517f275f430af4546e1c45cff408bde4255dad142479dcb` |
| `JetBrainsMono-Italic.ttf` | `9d0a1f7a708e6af183f1193b7e81d40da294f5c67682c085d8401c60aac8ded4` |
| `JetBrainsMono-BoldItalic.ttf` | `4039d5ce0ed225bf9c8b2c8c6436290ae2f356b7e90d70fa666227238324aa3b` |
| `OFL.txt` | `30f0c136e3c88e422d0791acd97238870f9054a9729bc34cf2ff0d4ed8cac4ad` |

## 升级流程

1. 从 JetBrains 官方 release 下载新 zip 到临时目录，`shasum -a 256` 与发布页
   比对（下载数据不可信，校验不过就停）；
2. 只取 `fonts/ttf/` 下 Regular/Bold/Italic/BoldItalic 四个文件与根 `OFL.txt`，
   替换本目录并更新上表；
3. 重新构建并跑 `./build/render_test`（字体注册 / 变体槽位 / 字号度量断言）。

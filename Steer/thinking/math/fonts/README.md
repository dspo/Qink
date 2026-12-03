# KaTeX 字体（数学块内嵌字体）

数学块（`Steer/thinking/math/`）的 KaTeX 字体 11 字面，经 FontLoader 随
qrc 分发（qrc 前缀 `/qt/qml/Steer/thinking/math/fonts`）。

## 来源与版本

| 项 | 值 |
|---|---|
| 字体集 | KaTeX Main-Regular/Bold/BoldItalic/Italic、Math-Italic/BoldItalic、AMS-Regular、Size1–4-Regular |
| 版本 | KaTeX v0.19.1 随包字体（版本 1.1，ttfautohint 1.8.3） |
| 来源 | `https://github.com/KaTeX/KaTeX`（v0.19.1 `dist/fonts` 的 TTF） |
| 许可 | SIL Open Font License 1.1（随附 `OFL.txt`） |

## 许可证门禁实证（P2 门禁，2026-12-03）

上游 `KaTeX/fonts/` 目录不携带独立 LICENSE 文件；实证取自每个 TTF 的
`name` 表（许可元数据内嵌于字体本身，权威且随分发走）：11/11 字面的
nameID 13（License Description）均为
"This Font Software is licensed under the SIL Open Font License, Version 1.1."，
nameID 14（License URL）为 `http://scripts.sil.org/OFL`；
nameID 0/13 版权声明为 Design Science, Inc.（MathJax 字形，2009–2010）与
Khan Academy（2014–2018），Reserved Font Name 见各字体 name 表。

OFL-1.1 为宽松许可（非 copyleft），不触本项目 GPL 红线；署名/许可文本
随包保留（本目录 `OFL.txt`），字体名保持上游原名（遵守 Reserved Font
Name 约定）。

## 消费方

- `Steer/thinking/math/MathBlock.qml`：10 个 FontLoader（Main 四字面、
  Math 两斜体、AMS、Size1–4），KaTeX_Size4 的多段围栏字形与根号字形由
  `MathFence`/`MathSqrt`/`MathRoot` 按 fontMetrics 选择。

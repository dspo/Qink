# pi-app 随包字体的许可文本

pi-app 的产物（`dist/`）逐文件嵌进 qrc 随应用分发，里面带着两套 web 字体的
woff2。SIL OFL-1.1 要求**字体自带的版权声明**与许可文本随字体分发：这里放
的就是它们的许可文本，台账也在本文件。CMake 以三种形态随包携带（根
`CMakeLists.txt` 的 `pi-app-font-licenses` 段）：macOS 进 bundle 的
`Resources/licenses/`、其余形态进 qrc `/steer/pi-app/licenses/`、Unix 安装落
`doc/steer/licenses/`。

| 字体 | 来源 | 许可 | 许可文本 |
|---|---|---|---|
| Geist（可变字重 100–900，含真斜体；只取 latin 与 latin-ext 两个字区） | npm `@fontsource-variable/geist` 5.3.1 | OFL-1.1 | 本目录 `Geist-Fontsource-OFL.txt` |
| Geist Mono（同上，含斜体） | npm `@fontsource-variable/geist-mono` 5.3.1 | OFL-1.1 | 本目录 `GeistMono-Fontsource-OFL.txt` |
| KaTeX 二十个字面（公式排版） | npm `katex` 0.19.1 的 `dist/fonts/*.woff2` | OFL-1.1 | `Steer/thinking/math/fonts/OFL.txt`（见下） |

## 实证（2026-12-10）

字体文件内嵌的许可元数据（`name` 表）权威且随分发走，证据取自那里
（fontTools 4.69.1 读 woff2）：

| 字体 | nameID 0（版权声明） | nameID 13 / 14（许可） |
|---|---|---|
| Geist `geist-latin-wght-{normal,italic}.woff2` | `Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font)` | SIL Open Font License 1.1 / `https://openfontlicense.org` |
| Geist Mono `geist-mono-latin-wght-normal.woff2` | `Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font.git)` | 同上 |
| KaTeX 20/20 | `Copyright (c) 2009-2010 Design Science, Inc.` + `Copyright (c) 2014-2018 Khan Academy` | OFL 全文 / `http://scripts.sil.org/OFL` |

- 两族的斜体字面（`wght-italic`）是上游自带的字体文件，不是浏览器合成的：`post` 表的
  italicAngle 为 −12、`head.macStyle` 的 italic 位置位、`fvar` 只有 `wght` 一根轴
  （2026-12-11 实测，fontTools 读 woff2）。
- 两份 Geist 文本**逐字节取自上面两个包的 `LICENSE`**，版权行与字体 `name`
  表一致。`src/licenses.test.ts` 钉住「与安装的包一致」——升级 fontsource 后
  版权行若变，测试先红，照新文本更新本目录。
- **为什么不复用 `theme/assets/fonts/*/…-OFL.txt`**：那是 `@steer/theme` 自带的
  字体文件的许可文本，版权行是 2023 年的（Vercel × basement.studio）；pi-app
  进产物的是 fontsource 的字体文件，自带 2024 年的版权行。OFL 要求随字体保留
  的是该字体自带的版权声明，两套字体各配各的文本，互不顶替。
- **KaTeX**：npm 包里只有软件本身的 MIT `LICENSE`，字体的 OFL 文本不在包内。
  二十个 woff2 的版权声明与 `Steer/thinking/math/fonts/OFL.txt` 的抬头一致
  （Design Science + Khan Academy；原生那边的 11 个字面是其中一部分，另有
  Caligraphic、Fraktur、SansSerif、Script、Typewriter 九个字面只在 web 侧用）。
  同一份文本随原生数学字体一直随包携带（math-fonts 资源段），不必再抄一份。

OFL-1.1 为宽松许可（非 copyleft），不触项目的 GPL 红线。字体文件保持上游
原名、未作修改（fontsource 的字区切分是上游发布形态），遵守 Reserved Font
Name 约定。

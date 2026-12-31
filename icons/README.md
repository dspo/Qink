# @steer/icons

语义图标唯一声明点：`src/registry.ts`（name → box + stroke/fill 的 SVG path d）
单源供给 QML 壳与 codespace-app——

| 消费面 | 形态 |
|---|---|
| `Steer/Glyph.qml`（生成产物，checked-in） | Canvas 2D 命令数组，数据驱动绘制；公共 API 不变（name/tint/size） |
| `src/glyph.tsx`（React `Glyph` + `GlyphName`） | 同几何内联 SVG：stroke 1.5（20 盒基准）round cap/join，fill 独立 g |

改几何只动 `registry.ts`，然后 `bun run gen:design`。`test/alignment.test.ts`
钉死产物逐字节一致与注册表结构不变量；`test/path.test.ts` 覆盖 transpiler。

## 几何正典（用户裁决）

- pi-app 系：chat、terminal、branch、search、folder、file、copy（pi-app v1 期的
  消费面；v2 起改用 lucide-react，这一组不再有 pi-app 消费方）。
- QML 系：close、code、tree、alert、stop、globe、reload、commit、archive、
  more、sidebar、sort、caret-down、caret-right、chevron-left、chevron-right、
  pulse、pi、check、plus、minus（diff 保留 QML 加减线几何）。
- gear：lucide「settings」原样（24 盒，见下方许可台账）。
- grip-vertical：lucide「grip-vertical」原样（24 盒，拖拽抓柄；ISC，见下方许可台账）。
- 工具种类图标（Piano 工具卡专用，lucide 原样 24 盒）：bot、file-text、
  file-diff、file-pen、list-checks、wrench（ISC，见下方许可台账）。
- 工具状态图标（Piano ToolCard）：loader-circle / exclamation-mark 为 lucide
  原样（24 盒，ISC，见下方许可台账）；check 沿用 QML 系既有几何。
- download（Piano 看图器「保存图片」钮，四期）：lucide「download」原样（24 盒，ISC，
  见下方许可台账）。
- rotate-ccw（Piano 转录行「重试本轮」钮，四期）：lucide「rotate-ccw」原样（24 盒，
  ISC，见下方许可台账）。
- meerkat-thinking：品牌狐獴「思考中」（24 盒，path d 原样取自
  `resources/brand/mascot/meerkat-thinking.svg`，QML 侧终端占位消费；
  SVG 的 currentColor 在 Image 下被 Qt SVG 兜底成黑，故经 Glyph 取主题色）。
- 新增：circle、circle-slash、arrow-up、arrow-down（镜像）、chevron-up；
  send 为 arrow-up 别名。
- 单侧独有全部注册：sparkles/claude/codex/copilot/expand（QML 系）、
  pencil/bolt/steer/chevrons-down/chevrons-up/lock（pi 系，同上，现无 Web 消费方）。

stroke 宽度以 20 盒 1.5 为基准随盒换算（24 盒发射 1.8），任意渲染尺寸下
光学粗细一致。pi-app v2 的图标是 `lucide-react`（ISC，整库依赖，台账在
pi-app/README.md），不取本包。

## transpiler（src/path.ts）

SVG path d → Canvas 调用序列：M/m L/l H/h V/v C/c S/s Q/q T/t A/a Z/z、
隐式重复、紧凑 arc 旗标。arc 走标准 endpoint→center 参数化（SVG F.6.5/F.6.6），
每 ≤90° 一段 cubic bezier（径向误差 ≈ 2.7e-4·r/段）。

## 成员依赖台账（许可审计事实面）

| 来源 | 许可 | 用途 |
|---|---|---|
| lucide「settings」「grip-vertical」「download」「rotate-ccw」「exclamation-mark」+ 工具种类图标几何（gear / grip-vertical / download / rotate-ccw / exclamation-mark / bot / file-text / file-diff / file-pen / list-checks / wrench，24 盒 path 原样） | ISC | 第三方几何；其余全部自绘 |
| react（peer） | MIT | 组件运行时（宿主供给） |
| typescript / @types/bun / @types/react（dev） | MIT / MIT / MIT | 工具链 |

lucide ISC 许可全文（Copyright (c) 2020 Lucide Contributors）：

> Permission to use, copy, modify, and/or distribute this software for any
> purpose with or without fee is hereby granted, provided that the above
> copyright notice and this permission notice appear in all copies.
>
> THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
> WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
> MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
> ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
> WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
> ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
> OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// Piano 对话面的字体族单源：无衬线 Geist（用户裁决保留——QML 壳其余部分用系统
// 默认字体）；等宽 Maple Mono NF CN（用户裁决，二期嵌入：theme/assets/fonts/
// maple-mono-nf-cn，四字面由 PianoSheet 的 FontLoader 按需注册），外壳其余部分仍是
// Theme.monoFont = JetBrains Mono。字号、字重、颜色一律走外壳 Theme
// （design-language.md「一套字阶」）。行高：界面文字取字体自然行高，
// 正文 / 代码 / 思考 = 字号 × 1.6。裁决记录见 docs/design-language.md §5。
//
// 思考块竖线引导线几何（issues-1222 #7，参考 pi-app trace 竖线）：线 1px 落 x=7，
// 正文缩进到 x=17——线与正文间留 9px。两值只在 TranscriptView 的 assistantBlock
// thoughts 分支消费，不双写魔法数。
QtObject {
    readonly property string sans: "Geist"
    readonly property string mono: "Maple Mono NF CN"
    readonly property real thoughtRuleX: 7
    readonly property real thoughtIndent: 17
}

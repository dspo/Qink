pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// Piano 对话面的字体族单源（与 pi-app 一致）：无衬线 Geist、等宽 Geist Mono
// （woff2 随 pi-app dist 入 qrc，由 Main.qml 的 FontLoader 全应用注册）；外壳其余
// 部分仍是 Theme.monoFont = JetBrains Mono。Piano 面（sheet + Composer）统一
// 单字号 Theme.uiLg：层级靠颜色、字重、斜体、下划线与段距，不靠字号（对齐
// opencode TUI markdown；数学公式内部比例、mermaid 图形文字与 CodeCard 代码块
// 除外——代码/行号/语言标签统一 uiSm 12）。
// 行高：界面文字取字体自然行高，正文 / 思考 = 字号 × 1.6；CodeCard 代码块取 Geist Mono
// 自然行盒（12px → 16）。
//
// 思考块竖线引导线几何（issues-1222 #7，参考 pi-app trace 竖线）：线 1px 落 x=7，
// 正文缩进到 x=17——线与正文间留 9px。两值只在 TranscriptView 的 assistantBlock
// thoughts 分支消费，不双写魔法数。
// 引用块左竖线同轴落在 x=7；QTextDocument 块级格式没有 border，由宿主 QML 画。
QtObject {
    readonly property string sans: "Geist"
    readonly property string mono: "Geist Mono"
    readonly property real thoughtRuleX: 7
    readonly property real thoughtIndent: 17
    readonly property real quoteRuleX: 7
    readonly property real quoteRuleWidth: 2
}

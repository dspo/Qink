pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// thinking 对话面的字体族单源：无衬线 Geist（用户裁决保留——QML 壳其余部分用系统
// 默认字体）。字号、字重、等宽族、颜色一律走外壳 Theme（design-language.md「一套
// 字阶」；等宽 Theme.monoFont = JetBrains Mono）。行高：界面文字取字体自然行高，
// 正文 / 代码 / 思考 = 字号 × 1.6。裁决记录见 docs/design-language.md §5。
QtObject {
    readonly property string sans: "Geist"
}

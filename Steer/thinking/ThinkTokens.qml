pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick
import Steer

// thinking 对话面的排版令牌：对齐 pi-app v2（docs/pi-app-v2-design.md §2–§3）。
// 颜色沿用 Theme（两套色板本就同源）；这里只固定字体族、字阶、行高与字重。
QtObject {
    readonly property string sans: "Geist"
    readonly property string mono: "Geist Mono"

    // 正文 14/22、界面默认 14/20、次要 12/16、微标签 11/16 与 10/14、等宽 13/20。
    readonly property int bodySize: 14
    readonly property int bodyLeading: 22
    readonly property int uiSize: 14
    readonly property int uiLeading: 20
    readonly property int smSize: 12
    readonly property int smLeading: 16
    readonly property int xsSize: 11
    readonly property int xsLeading: 16
    readonly property int xxsSize: 10
    readonly property int xxsLeading: 14
    readonly property int monoSize: 13
    readonly property int monoLeading: 20
    readonly property int thinkSize: 13
    readonly property int thinkLeading: 20
    readonly property int thinkMonoSize: 12
    readonly property int thinkMonoLeading: 18

    // 字重：400 正文 / 500 强调 / 600 标题（不用 300）。
    readonly property int regular: Theme.weightRegular
    readonly property int medium: Theme.weightMedium
    readonly property int semibold: Theme.weightSemibold

    readonly property bool reduceMotion: Theme.reduceMotion
}

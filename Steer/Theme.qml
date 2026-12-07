pragma ComponentBehavior: Bound
pragma Singleton
import QtQuick

// Zu 设计系统的语义 token（浅/深两套）
QtObject {
    id: theme

    property bool dark: false

    // ---- 颜色 ----
    readonly property color background: dark ? "#131316" : "#ffffff"
    readonly property color card: dark ? "#1b1b1f" : "#ffffff"
    readonly property color sidebar: dark ? "#171719" : "#fafafd"
    readonly property color inset: dark ? "#101013" : "#f7f7f9"
    readonly property color popover: dark ? "#1e1e23" : "#ffffff"
    // 正文墨阶（浅色压白底反白度）：foreground 100%、mutedForeground 60%
    // 墨（0x66）+5 冷蓝、faint 45%（现为 45.5% #8b，差 1 阶，对齐另行处理）
    readonly property color foreground: dark ? "#e8e8ea" : "#000000"
    readonly property color mutedForeground: dark ? "#a0a0a8" : "#66666b"
    readonly property color faint: dark ? "#6f6f78" : "#8b8b91"
    readonly property color borderColor: dark ? "#2d2d33" : "#dedee3"
    readonly property color line: dark ? "#26262b" : "#e4e4e8"
    readonly property color hover: dark ? "#202025" : "#f0f0f3"
    // hover/line 的淡出端点：同 RGB、alpha=0。ColorAnimation 到 "transparent"
    // 会把 RGB 一路插向黑，中段呈半透明深灰——悬停底纹离开时“变重闪烁”即此伪影
    readonly property color hoverOff: dark ? "#00202025" : "#00f0f0f3"
    readonly property color lineOff: dark ? "#0026262b" : "#00e4e4e8"
    readonly property color accent: dark ? "#2a2340" : "#f1eefc"
    readonly property color primary: dark ? "#8b7cf6" : "#6d5ae0"
    readonly property color primaryForeground: dark ? "#14121c" : "#ffffff"
    readonly property color ring: dark ? "#6e6e78" : "#b8b0e8"
    readonly property color brand: dark ? "#a78bfa" : "#6d5ae0"
    readonly property color brandTint: dark ? "#29a78bfa" : "#1f6d5ae0"
    readonly property color muted: dark ? "#232327" : "#f2f2f4"
    readonly property color raised: dark ? "#202024" : "#f6f6f8"
    readonly property color destructive: dark ? "#ff6170" : "#d93848"
    readonly property color warn: dark ? "#ffb547" : "#b26a00"
    readonly property color up: dark ? "#45d49a" : "#1a8f5f"
    readonly property color info: dark ? "#7ea8ff" : "#3d63d1"
    // sheets 计数 icon 专用等亮度四色板（issue_5 定稿：OKLCH 同 L=.55/C=.14，
    // 暗 L=.78/C=.12，消暖色前进效应造成的右下格视觉偏高偏大）。格序：
    // 1 左上蓝 / 2 右上紫 / 3 左下绿 / 4 右下琥珀。身份色非状态色：不复用
    // 状态令牌（避免与未读蓝圈混淆）、不编码 sheet 状态、不随 hover/选中变单色
    readonly property color sheetsQuad1: dark ? "#7abdff" : "#1f74bf"
    readonly property color sheetsQuad2: dark ? "#bda8fc" : "#795dba"
    readonly property color sheetsQuad3: dark ? "#7ccd8e" : "#1c8742"
    readonly property color sheetsQuad4: dark ? "#e4ac59" : "#a06200"
    // sky：访问模式「沙箱」触发钮着色（原型 review.html .tool-btn.c-sandbox 取色
    // ——dark=brand-strong #7dd3fc / light=brand-strong #0284c7）；full 档仍 warn
    readonly property color sky: dark ? "#7dd3fc" : "#0284c7"
    readonly property color code: dark ? "#d9dde3" : "#41424a"
    readonly property color track: dark ? "#0e0e11" : "#ececef"
    readonly property color scrim: dark ? "#8c000000" : "#61111114"
    readonly property color shadow: dark ? "#66000000" : "#14141228"
    readonly property color shadowStrong: dark ? "#8c000000" : "#24141228"

    // ---- 几何 ----
    readonly property int radiusControl: 8
    readonly property int radiusRow: 10
    readonly property int radiusCard: 12
    readonly property int radiusCanvas: 14

    // ---- 动效 ----
    readonly property int motionFast: 120
    readonly property int motionMedium: 180
    readonly property int motionSlide: 260
    // 减少动效（issue_14 a11y）：Qt 没有跨平台的系统「减少动效」偏好 API，
    // 宿主提供 --reduce-motion 启动旗标作显式开关（页面侧另有
    // prefers-reduced-motion 同源语义）；可写供测试与将来的设置页覆盖。
    // 消费方：PixelSpinner 的 waiting 环静止驻留（其余变体动效语言不变）
    property bool reduceMotion: Qt.application.arguments.indexOf("--reduce-motion") >= 0

    // ---- 页签切换器（ui.tsx switcher 常量表）----
    readonly property int swHeight: 34
    readonly property int swPill: 26
    readonly property int swInset: 3
    readonly property int swGap: 2
    readonly property int swPlus: 34
    readonly property int swLift: 2
    readonly property int swMargin: 3
    readonly property int swMinTab: 72
    readonly property int swContentInset: 4

    // ---- 字体 ----
    // 外壳 chrome 用系统字体；代码面用 mono
    readonly property string monoFont: Qt.platform.os === "macos" ? "Menlo"
        : Qt.platform.os === "windows" ? "Consolas" : "monospace"
}

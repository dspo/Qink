pragma ComponentBehavior: Bound
pragma Singleton
import QtQuick

// Generated from @steer/theme (theme/src/tokens.ts) — do not edit by hand.
// Regenerate: bun run gen:design
QtObject {
    id: theme

    property bool dark: false

    // ---- Geometry ----
    readonly property int radiusRow: 10
    readonly property int radiusCard: 12
    readonly property int radiusControl: 8
    readonly property int radiusSmall: 4
    readonly property int radiusFull: 999
    readonly property int radiusCanvas: 14

    // ---- Fonts ----
    // Supplied app-wide by the FontLoader in Main.qml (bundled assets/fonts/jetbrains-mono); Qt font matching falls back to the platform monospace when the family is unavailable.
    readonly property string monoFont: "JetBrains Mono"

    // ---- Colors ----
    readonly property color background: dark ? "#131316" : "#ffffff"
    // Ink ramp on white: foreground 100%, muted-foreground 60% (0x66 + 5 cold blue), faint 45.5% (#8b, one step off 45%).
    readonly property color foreground: dark ? "#e8e8ea" : "#000000"
    readonly property color card: dark ? "#1b1b1f" : "#ffffff"
    readonly property color popover: dark ? "#1e1e23" : "#ffffff"
    readonly property color primary: dark ? "#8b7cf6" : "#6d5ae0"
    readonly property color primaryForeground: dark ? "#14121c" : "#ffffff"
    readonly property color muted: dark ? "#232327" : "#f2f2f4"
    readonly property color mutedForeground: dark ? "#a0a0a8" : "#66666b"
    readonly property color accent: dark ? "#2a2340" : "#f1eefc"
    readonly property color destructive: dark ? "#ff6170" : "#d93848"
    readonly property color borderColor: dark ? "#2d2d33" : "#dedee3"
    readonly property color ring: dark ? "#6e6e78" : "#b8b0e8"
    readonly property color sidebar: dark ? "#171719" : "#fafafd"
    readonly property color inset: dark ? "#101013" : "#f7f7f9"
    readonly property color raised: dark ? "#202024" : "#f6f6f8"
    readonly property color line: dark ? "#26262b" : "#e4e4e8"
    readonly property color hover: dark ? "#202025" : "#f0f0f3"
    // Fade-out endpoints for hover/line: same RGB, alpha=0. ColorAnimation to "transparent" interpolates RGB toward black mid-flight, flashing a heavy gray when a hover tint leaves.
    readonly property color hoverOff: dark ? "#00202025" : "#00f0f0f3"
    readonly property color lineOff: dark ? "#0026262b" : "#00e4e4e8"
    readonly property color faint: dark ? "#6f6f78" : "#8b8b91"
    readonly property color up: dark ? "#45d49a" : "#1a8f5f"
    readonly property color warn: dark ? "#ffb547" : "#b26a00"
    readonly property color info: dark ? "#7ea8ff" : "#3d63d1"
    readonly property color infoForeground: dark ? "#14121c" : "#ffffff"
    // Equal-lightness quad palette for the sheets count icon (OKLCH L=.55/C=.14 light, L=.78/C=.12 dark) — cancels the warm-color advance effect. Order: 1 top-left blue, 2 top-right purple, 3 bottom-left green, 4 bottom-right amber. Identity colors, not state: never reused from state tokens, never recolored on hover/selection.
    readonly property color sheetsQuad1: dark ? "#7abdff" : "#1f74bf"
    readonly property color sheetsQuad2: dark ? "#bda8fc" : "#795dba"
    readonly property color sheetsQuad3: dark ? "#7ccd8e" : "#1c8742"
    readonly property color sheetsQuad4: dark ? "#e4ac59" : "#a06200"
    // Sandbox access-mode trigger tint; the full-access tier stays warn.
    readonly property color sky: dark ? "#7dd3fc" : "#0284c7"
    // Dark brand is unified with dark primary (#8b7cf6, user decision).
    readonly property color brand: dark ? "#8b7cf6" : "#6d5ae0"
    readonly property color brandTint: dark ? "#298b7cf6" : "#1f6d5ae0"
    readonly property color track: dark ? "#0e0e11" : "#ececef"
    readonly property color code: dark ? "#d9dde3" : "#41424a"
    readonly property color scrim: dark ? "#8c000000" : "#61111114"
    readonly property color shadow: dark ? "#66000000" : "#14141228"
    readonly property color shadowStrong: dark ? "#8c000000" : "#24141228"

    // ---- Type scale ----
    readonly property int ui2xs: 10
    readonly property int uiXs: 11
    readonly property int uiSm: 12
    readonly property int uiBase: 13
    readonly property int uiLg: 14
    readonly property int readingBase: 15
    readonly property int readingLg: 16
    readonly property int weightRegular: 400
    readonly property int weightMedium: 500
    readonly property int weightSemibold: 600

    // ---- Spacing ----
    readonly property int space1: 2
    readonly property int space2: 4
    readonly property int space3: 6
    readonly property int space4: 8
    readonly property int space5: 10
    readonly property int space6: 12
    readonly property int space7: 16
    readonly property int space8: 24
    readonly property int space9: 32
    readonly property int space10: 48

    // ---- Motion ----
    readonly property int motionFast: 120
    readonly property int motionMedium: 180
    readonly property int motionSlide: 260
    // Decelerate (entering surfaces); QML counterpart is the nearest easing type.
    readonly property int easingEnter: Easing.OutCubic
    // Accelerate (leaving surfaces).
    readonly property int easingExit: Easing.InCubic
    // Qt has no cross-platform system reduce-motion API; the host exposes --reduce-motion as an explicit flag (pages use prefers-reduced-motion for the same semantics). Writable for tests and a future settings page.
    property bool reduceMotion: Qt.application.arguments.indexOf("--reduce-motion") >= 0

    // ---- Domain: markdown ----
    // opencode v2 markdown palette (packages/tui/src/theme/assets/v2/opencode.json, MIT); light 值沿用其 light 主题（对比度取舍为用户裁决，见 docs/design-language.md §5）。
    readonly property color mdText: dark ? "#eeeeee" : "#1a1a1a"
    readonly property color mdHeading: dark ? "#9d7cd8" : "#d68c27"
    readonly property color mdStrong: dark ? "#f5a742" : "#d68c27"
    readonly property color mdEmphasis: dark ? "#e5c07b" : "#b0851f"
    readonly property color mdCode: dark ? "#7fd88f" : "#3d9a57"
    readonly property color mdLinkText: dark ? "#56b6c2" : "#318795"
    readonly property color mdBlockQuote: dark ? "#e5c07b" : "#b0851f"
    readonly property color mdHorizontalRule: dark ? "#808080" : "#8a8a8a"
    readonly property color mdListItem: dark ? "#fab283" : "#3b7dd8"
    readonly property color mdListEnumeration: dark ? "#56b6c2" : "#318795"
    readonly property color mdCodeBlock: dark ? "#eeeeee" : "#1a1a1a"

    // ---- Domain: code highlight ----
    // GitHub Light / GitHub Dark syntax palette (Shiki themes github-light/github-dark, MIT; Copyright (c) 2021 Pine Wu, (c) 2023 Anthony Fu, https://github.com/shikijs/shiki). Hex values only; Piano CodeCard maps tree-sitter slots onto these hues. keyword / operator / preproc share this token.
    readonly property color codeKeyword: dark ? "#f97583" : "#d73a49"
    readonly property color codeString: dark ? "#9ecbff" : "#032f62"
    // Dark comment uses GitHub's current #8b949e (vs classic #6a737d) for WCAG AA contrast on dark surfaces (3.85:1 -> 6.03:1).
    readonly property color codeComment: dark ? "#8b949e" : "#6a737d"
    readonly property color codeEntity: dark ? "#b392f0" : "#6f42c1"
    readonly property color codeConstant: dark ? "#79b8ff" : "#005cc5"
    readonly property color codeRegex: dark ? "#dbedff" : "#032f62"

    // ---- Tab switcher ----
    readonly property int swHeight: 34
    readonly property int swPill: 26
    readonly property int swInset: 3
    readonly property int swGap: 2
    readonly property int swPlus: 34
    readonly property int swLift: 2
    readonly property int swMargin: 3
    readonly property int swMinTab: 72
    readonly property int swContentInset: 4

    function inkFor(isDark: bool): color {
        return isDark ? "#e8e8ea" : "#000000"
    }
}

pragma ComponentBehavior: Bound

import QtQuick
import "mathml-parse.js" as MathML

// munder / mover / munderover：
// - display 态上下限居中堆叠；inline 态退化为侧置脚本；
// - accent="true"（\hat/\vec 等）走重音布局：水平位置 = base 墨迹中心 +
//   base 的 skew（fontMetrics），垂直位置以 base 墨迹上沿为基准；
// - 脚本字号随 scriptlevel 0.7× / 0.5× 递减。
Item {
    id: underOver

    property var node: null
    property real fontSize: 16
    property bool displayMode: true
    property int scriptLevel: 0
    property bool cramped: false
    property color color: "#e8e8ea"
    property bool dark: true
    property real fenceHeight: 0

    readonly property string tag: node && node.tag ? node.tag : "munderover"
    readonly property var baseNode: node && node.children.length > 0 ? node.children[0] : null
    readonly property var underNode: node
        ? (tag === "mover" ? null : node.children[1]) : null
    readonly property var overNode: node
        ? (tag === "munder" ? null : node.children[tag === "munderover" ? 2 : 1]) : null

    readonly property bool isAccent: node && node.attrs.accent === "true" && overNode !== null
    readonly property string accentText: overNode !== null ? MathML.textOf(overNode) : ""
    // KaTeX 的 \vec 在 MathML 里是 combining U+20D7（零 advance），改用
    // Main 的 U+2192 箭头并缩到 0.55em 宽，避免零宽字形无法居中。
    readonly property bool isVec: accentText === "\u20d7"
    readonly property var accentRenderNode: isVec
        ? { tag: "mo", attrs: {}, children: ["\u2192"] } : overNode
    readonly property real accentFontSize: isVec ? fontSize * 0.55 : fontSize

    readonly property real scriptScale: scriptLevel === 0 ? 0.7 : 0.5 / 0.7
    readonly property real scriptSize: fontSize * scriptScale
    readonly property int childLevel: Math.min(scriptLevel + 1, 2)
    readonly property real gap: fontSize * 0.10
    readonly property real scriptGap: fontSize * 0.04
    readonly property real supShift: fontSize * 0.45
    readonly property real subDrop: fontSize * 0.22
    readonly property real accentClearance: fontSize * 0.02

    readonly property var accentLayout: computeAccentLayout()
    readonly property real stackWidth: Math.max(base.implicitWidth,
        Math.max(over.implicitWidth, under.implicitWidth))
    readonly property real baseTop: over.implicitHeight + (overNode !== null ? gap : 0)
    readonly property real underTop: baseTop + base.implicitHeight + (underNode !== null ? gap : 0)

    readonly property real sideAscent: Math.max(base.mathBaseline,
        overNode !== null ? supShift + over.mathBaseline : 0)
    readonly property real sideDescent: Math.max(base.implicitHeight - base.mathBaseline,
        underNode !== null ? subDrop + under.implicitHeight - under.mathBaseline : 0)

    implicitWidth: isAccent ? accentLayout.width
        : displayMode ? stackWidth
        : base.implicitWidth + scriptGap + Math.max(over.implicitWidth, under.implicitWidth)
    implicitHeight: isAccent ? accentLayout.height
        : displayMode ? underTop + under.implicitHeight
        : sideAscent + sideDescent
    readonly property real mathBaseline: isAccent ? accentLayout.baseline
        : displayMode ? baseTop + base.mathBaseline
        : sideAscent

    MathNode {
        id: base
        node: underOver.baseNode
        fontSize: underOver.fontSize
        displayMode: underOver.displayMode
        scriptLevel: underOver.scriptLevel
        cramped: underOver.isAccent ? true : underOver.cramped
        color: underOver.color
        dark: underOver.dark
        x: underOver.isAccent ? underOver.accentLayout.baseX
            : underOver.displayMode ? (underOver.stackWidth - implicitWidth) / 2 : 0
        y: underOver.isAccent ? underOver.accentLayout.baseY
            : underOver.displayMode ? underOver.baseTop : underOver.sideAscent - mathBaseline
    }

    MathNode {
        id: over
        node: underOver.isAccent ? underOver.accentRenderNode : underOver.overNode
        fontSize: underOver.isAccent ? underOver.accentFontSize : underOver.scriptSize
        displayMode: false
        scriptLevel: underOver.isAccent ? underOver.scriptLevel : underOver.childLevel
        cramped: underOver.isAccent ? true : underOver.cramped
        color: underOver.color
        dark: underOver.dark
        x: underOver.isAccent ? underOver.accentLayout.accentX
            : underOver.displayMode
                ? (underOver.stackWidth - implicitWidth) / 2
                : base.implicitWidth + underOver.scriptGap
        y: underOver.isAccent ? underOver.accentLayout.accentY
            : underOver.displayMode ? 0 : underOver.sideAscent - underOver.supShift - mathBaseline
    }

    MathNode {
        id: under
        node: underOver.underNode
        fontSize: underOver.scriptSize
        displayMode: false
        scriptLevel: underOver.childLevel
        cramped: underOver.cramped
        color: underOver.color
        dark: underOver.dark
        x: underOver.displayMode
            ? (underOver.stackWidth - implicitWidth) / 2
            : base.implicitWidth + underOver.scriptGap
        y: underOver.displayMode
            ? underOver.underTop
            : underOver.sideAscent + underOver.subDrop - mathBaseline
    }

    function computeAccentLayout() {
        const accentX = (base.implicitWidth - over.implicitWidth) / 2 + base.mathSkew
        const accentY = (base.mathBaseline - base.mathInkAscent - accentClearance
            - over.mathInkDescent) - over.mathBaseline
        const shiftX = Math.max(0, -accentX)
        const shiftY = Math.max(0, -accentY)
        return {
            accentX: accentX + shiftX,
            accentY: accentY + shiftY,
            baseX: shiftX,
            baseY: shiftY,
            width: Math.max(shiftX + base.implicitWidth,
                accentX + shiftX + over.implicitWidth),
            height: Math.max(shiftY + base.implicitHeight,
                accentY + shiftY + over.implicitHeight),
            baseline: shiftY + base.mathBaseline
        }
    }
}
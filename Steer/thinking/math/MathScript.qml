pragma ComponentBehavior: Bound

import QtQuick
import "vendor/metrics-lookup.js" as FontMetrics

// msup / msub / msubsup：
// - 字号随脚本层深：textstyle 0.7×，scriptstyle 起 0.5×（相对 textstyle）；
// - 上下标 x 偏移加入 base 的 italic correction（下标回退，KaTeX 语义）；
// - 基线偏移取 KaTeX sigma/xi（sup1/sup2/sup3、sub1、supDrop/subDrop），
//   cramped style 用 sup3，避免分母/根号内脚本被抬高。
Item {
    id: script

    property var node: null
    property real fontSize: 16
    property bool displayMode: true
    property int scriptLevel: 0
    property bool cramped: false
    property color color: "#e8e8ea"
    property bool dark: true
    property real fenceHeight: 0

    readonly property string tag: node && node.tag ? node.tag : "msup"
    readonly property var baseNode: node && node.children.length > 0 ? node.children[0] : null
    readonly property var subNode: node ? (tag === "msup" ? null : node.children[1]) : null
    readonly property var supNode: node
        ? (tag === "msub" ? null : node.children[tag === "msubsup" ? 2 : 1])
        : null

    readonly property int styleIndex: Math.min(scriptLevel, 2)
    // scriptlevel 1 的节点已是 0.7×；它的下一层目标是 0.5×，故再乘 0.5/0.7。
    readonly property real scriptScale: scriptLevel === 0 ? 0.7 : 0.5 / 0.7
    readonly property real scriptSize: fontSize * scriptScale
    readonly property int childLevel: Math.min(scriptLevel + 1, 2)

    readonly property bool tallBase: baseNode !== null && (baseNode.tag === "mfrac"
        || baseNode.tag === "msqrt" || baseNode.tag === "mroot" || baseNode.tag === "mtable"
        || baseNode.tag === "munderover")
    readonly property real scriptSpace: fontSize * 0.05
    readonly property real supX: base.implicitWidth + scriptSpace
    readonly property real subX: Math.max(0, base.implicitWidth + scriptSpace - base.mathItalic)

    readonly property real minSupShift: (displayMode ? FontMetrics.sigma("sup1", styleIndex)
        : cramped ? FontMetrics.sigma("sup3", styleIndex)
        : FontMetrics.sigma("sup2", styleIndex)) * fontSize
    readonly property real supShift: {
        let shift = minSupShift
        if (tallBase)
            shift = Math.max(shift, base.mathBaseline
                - FontMetrics.sigma("supDrop", styleIndex) * fontSize)
        else
            shift = Math.max(shift, sup.mathInkDescent
                + 0.25 * FontMetrics.sigma("xHeight", styleIndex) * fontSize)
        return shift
    }
    readonly property real subShift: {
        let shift = FontMetrics.sigma("sub1", styleIndex) * fontSize
        shift = Math.max(shift, sub.mathInkAscent
            - 0.8 * FontMetrics.sigma("xHeight", styleIndex) * fontSize)
        shift = Math.max(shift, base.mathInkDescent + FontMetrics.sigma("subDrop", styleIndex) * fontSize)
        if (tallBase)
            shift = Math.max(shift, base.implicitHeight - base.mathBaseline
                + FontMetrics.sigma("subDrop", styleIndex) * fontSize)
        return shift
    }

    readonly property real mathAscent: Math.max(base.mathBaseline,
        supNode !== null ? supShift + sup.mathBaseline : 0)
    readonly property real mathDescent: Math.max(base.implicitHeight - base.mathBaseline,
        supNode !== null ? Math.max(0, sup.implicitHeight - sup.mathBaseline - supShift) : 0,
        subNode !== null ? subShift + sub.implicitHeight - sub.mathBaseline : 0)

    implicitWidth: Math.max(base.implicitWidth,
        Math.max(supX + sup.implicitWidth, subX + sub.implicitWidth))
    implicitHeight: mathAscent + mathDescent
    readonly property real mathBaseline: mathAscent

    MathNode {
        id: base
        node: script.baseNode
        fontSize: script.fontSize
        displayMode: script.displayMode
        scriptLevel: script.scriptLevel
        cramped: script.cramped
        color: script.color
        dark: script.dark
        x: 0
        y: script.mathAscent - mathBaseline
    }

    MathNode {
        id: sup
        node: script.supNode
        fontSize: script.scriptSize
        displayMode: false
        scriptLevel: script.childLevel
        cramped: script.cramped
        color: script.color
        dark: script.dark
        x: script.supX
        y: script.mathAscent - script.supShift - mathBaseline
    }

    MathNode {
        id: sub
        node: script.subNode
        fontSize: script.scriptSize
        displayMode: false
        scriptLevel: script.childLevel
        cramped: script.cramped
        color: script.color
        dark: script.dark
        x: script.subX
        y: script.mathAscent + script.subShift - mathBaseline
    }
}
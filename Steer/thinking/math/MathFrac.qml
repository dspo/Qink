pragma ComponentBehavior: Bound

import QtQuick

// mfrac：分子 / 1px 分数线 / 分母，整体沿数学轴（≈0.25em）居中。
// 分母使用 cramped style（脚本不额外抬高）。
Item {
    id: frac

    property var node: null
    property real fontSize: 16
    property bool displayMode: true
    property int scriptLevel: 0
    property bool cramped: false
    property color color: "#e8e8ea"
    property bool dark: true
    property real fenceHeight: 0

    readonly property var numeratorNode: node && node.children.length > 0 ? node.children[0] : null
    readonly property var denominatorNode: node && node.children.length > 1 ? node.children[1] : null

    readonly property real axis: fontSize * 0.25
    // 分数线整数像素（P2 grab 必修）：浮点高度（21px 字号时 1.05px）的细
    // Rectangle 属于离屏抓图黑图缺陷的触发形状；整数像素为安全形状
    readonly property real ruleHeight: Math.max(1, Math.round(fontSize * 0.05))
    readonly property real gap: fontSize * (displayMode ? 0.14 : 0.10)
    readonly property real sidePadding: fontSize * 0.12

    implicitWidth: Math.max(numerator.implicitWidth, denominator.implicitWidth) + sidePadding * 2
    readonly property real lineY: numerator.implicitHeight + gap
    readonly property real denominatorY: lineY + ruleHeight + gap
    readonly property real topHeight: axis + ruleHeight / 2 + gap + numerator.implicitHeight
    implicitHeight: denominatorY + denominator.implicitHeight
    readonly property real mathBaseline: topHeight

    MathNode {
        id: numerator
        node: frac.numeratorNode
        fontSize: frac.fontSize
        displayMode: frac.displayMode
        scriptLevel: frac.scriptLevel
        cramped: frac.cramped
        color: frac.color
        dark: frac.dark
        x: (frac.implicitWidth - implicitWidth) / 2
        y: 0
    }

    Rectangle {
        x: 0
        y: frac.lineY
        width: frac.implicitWidth
        height: frac.ruleHeight
        color: frac.color
    }

    MathNode {
        id: denominator
        node: frac.denominatorNode
        fontSize: frac.fontSize
        displayMode: frac.displayMode
        scriptLevel: frac.scriptLevel
        cramped: true
        color: frac.color
        dark: frac.dark
        x: (frac.implicitWidth - implicitWidth) / 2
        y: frac.denominatorY
    }
}
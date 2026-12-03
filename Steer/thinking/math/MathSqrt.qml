pragma ComponentBehavior: Bound

import QtQuick
import "vendor/metrics-lookup.js" as FontMetrics

// msqrt：按被开方内容高度选择 KaTeX Size 字体根号字形，并加内容上划线。
// 被开方内容使用 cramped style。
// P2 grab 必修：根号非变换绘制——按 fontMetrics 的 √ 墨迹 em 高直接换算
// 字号，不再用 Scale 拉伸（带 Scale 变换的子树在部分平台的离屏抓图管线
// 渲染黑图；同尺寸直接绘制无此问题，且字形不变形）。
Item {
    id: sqrtItem

    property var node: null
    property real fontSize: 16
    property bool displayMode: true
    property int scriptLevel: 0
    property bool cramped: false
    property color color: "#e8e8ea"
    property bool dark: true
    property real fenceHeight: 0

    readonly property var radicandNode: node && node.children.length > 0 ? node.children[0] : null
    readonly property real ruleHeight: Math.max(1, fontSize * 0.05)
    readonly property real gap: fontSize * 0.10
    readonly property real targetHeight: radicand.implicitHeight + gap + ruleHeight
    readonly property string radicalFamily: familyFor(targetHeight)
    readonly property var radicalMetrics: FontMetrics.glyph(radicalFamily, "\u221a", false)
    readonly property real radicalEmHeight: radicalMetrics !== null
        ? radicalMetrics[0] + radicalMetrics[1] : 0
    readonly property real radicalPixelSize: radicalEmHeight > 0
        ? Math.max(fontSize, targetHeight / radicalEmHeight) : fontSize

    implicitWidth: radicalText.implicitWidth + radicand.implicitWidth
    implicitHeight: targetHeight
    readonly property real mathBaseline: ruleHeight + gap + radicand.mathBaseline

    MathNode {
        id: radicand
        node: sqrtItem.radicandNode
        fontSize: sqrtItem.fontSize
        displayMode: sqrtItem.displayMode
        scriptLevel: sqrtItem.scriptLevel
        cramped: true
        color: sqrtItem.color
        dark: sqrtItem.dark
        x: radicalText.implicitWidth
        y: sqrtItem.ruleHeight + sqrtItem.gap
    }

    Rectangle {
        x: radicalText.implicitWidth
        y: 0
        width: radicand.implicitWidth
        height: sqrtItem.ruleHeight
        color: sqrtItem.color
    }

    Text {
        id: radicalText
        x: 0
        // 根号墨迹顶对齐 y=0（viniculum 所在行）：基线 = 墨迹上高 × 字号；
        // 无 fontMetrics 数据时退回基线对齐（≈原 scale=1 形态）
        y: sqrtItem.radicalMetrics !== null
            ? sqrtItem.radicalMetrics[1] * sqrtItem.radicalPixelSize - baselineOffset
            : sqrtItem.mathBaseline - baselineOffset
        text: "\u221a"
        color: sqrtItem.color
        font.family: sqrtItem.radicalFamily
        font.pixelSize: sqrtItem.radicalPixelSize
    }

    function familyFor(height) {
        if (height <= fontSize * 1.45)
            return "KaTeX_Main"
        if (height <= fontSize * 2.10)
            return "KaTeX_Size1"
        if (height <= fontSize * 2.90)
            return "KaTeX_Size2"
        if (height <= fontSize * 3.90)
            return "KaTeX_Size3"
        return "KaTeX_Size4"
    }
}
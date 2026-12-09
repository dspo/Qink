pragma ComponentBehavior: Bound

import QtQuick
import Steer
import "vendor/metrics-lookup.js" as FontMetrics

// msqrt：按被开方内容高度选择 KaTeX Size 字体根号字形，并加内容上划线。
// 被开方内容使用 cramped style。
// P2 grab 必修：根号非变换绘制——按 fontMetrics 的 √ 墨迹 em 高直接换算
// 字号，不再用 Scale 拉伸（带 Scale 变换的子树在部分平台的离屏抓图管线
// 渲染黑图；同尺寸直接绘制无此问题，且字形不变形）。
Item {
    id: root

    property var node: null
    property real fontSize: 16
    property bool displayMode: true
    property int scriptLevel: 0
    property bool cramped: false
    property color color: Theme.foreground
    property real fenceHeight: 0

    readonly property var radicandNode: node && node.children.length > 0 ? node.children[0] : null
    // 上划线整数像素（D-602 同 MathFrac 安全形状）：浮点细矩形属离屏抓图
    // 黑图缺陷的触发形状
    readonly property real ruleHeight: Math.max(1, Math.round(fontSize * 0.05))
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
        node: root.radicandNode
        fontSize: root.fontSize
        displayMode: root.displayMode
        scriptLevel: root.scriptLevel
        cramped: true
        color: root.color
        x: radicalText.implicitWidth
        y: root.ruleHeight + root.gap
    }

    Rectangle {
        x: radicalText.implicitWidth
        y: 0
        width: radicand.implicitWidth
        height: root.ruleHeight
        color: root.color
    }

    Text {
        id: radicalText
        x: 0
        // 根号墨迹顶对齐 y=0（viniculum 所在行）：基线 = 墨迹上高 × 字号；
        // 无 fontMetrics 数据时退回基线对齐（≈原 scale=1 形态）
        y: root.radicalMetrics !== null
            ? root.radicalMetrics[1] * root.radicalPixelSize - baselineOffset
            : root.mathBaseline - baselineOffset
        text: "\u221a"
        color: root.color
        textFormat: Text.PlainText
        font {
            family: root.radicalFamily
            pixelSize: root.radicalPixelSize
            preferShaping: false
        }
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
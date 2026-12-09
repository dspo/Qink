pragma ComponentBehavior: Bound

import QtQuick
import Steer
import "vendor/metrics-lookup.js" as FontMetrics

// mroot：左侧小号次数 + 根号主体。被开方内容使用 cramped style。
// P2 grab 必修：根号非变换绘制（同 MathSqrt——Scale 变换子树离屏抓图黑图）。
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
    readonly property var indexNode: node && node.children.length > 1 ? node.children[1] : null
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
    readonly property real radicalX: index.implicitWidth * 0.62
    readonly property real indexLift: fontSize * 0.16

    implicitWidth: radicalX + radicalText.implicitWidth + radicand.implicitWidth
    implicitHeight: Math.max(targetHeight + indexLift, index.implicitHeight)
    readonly property real mathBaseline: indexLift + ruleHeight + gap + radicand.mathBaseline

    MathNode {
        id: index
        node: root.indexNode
        fontSize: root.fontSize * 0.6
        displayMode: false
        scriptLevel: Math.min(root.scriptLevel + 1, 2)
        cramped: root.cramped
        color: root.color
        x: 0
        y: 0
    }

    MathNode {
        id: radicand
        node: root.radicandNode
        fontSize: root.fontSize
        displayMode: root.displayMode
        scriptLevel: root.scriptLevel
        cramped: true
        color: root.color
        x: root.radicalX + radicalText.implicitWidth
        y: root.indexLift + root.ruleHeight + root.gap
    }

    Rectangle {
        x: root.radicalX + radicalText.implicitWidth
        y: root.indexLift
        width: radicand.implicitWidth
        height: root.ruleHeight
        color: root.color
    }

    Text {
        id: radicalText
        x: root.radicalX
        // 墨迹顶对齐 y=indexLift（viniculum 所在行）；无 fontMetrics 数据时
        // 退回基线对齐（≈原 scale=1 形态）
        y: root.radicalMetrics !== null
            ? root.indexLift + root.radicalMetrics[1] * root.radicalPixelSize
              - baselineOffset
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
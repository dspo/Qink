pragma ComponentBehavior: Bound

import QtQuick
import "vendor/metrics-lookup.js" as FontMetrics

// mroot：左侧小号次数 + 根号主体。被开方内容使用 cramped style。
// P2 grab 必修：根号非变换绘制（同 MathSqrt——Scale 变换子树离屏抓图黑图）。
Item {
    id: rootItem

    property var node: null
    property real fontSize: 16
    property bool displayMode: true
    property int scriptLevel: 0
    property bool cramped: false
    property color color: "#e8e8ea"
    property bool dark: true
    property real fenceHeight: 0

    readonly property var radicandNode: node && node.children.length > 0 ? node.children[0] : null
    readonly property var indexNode: node && node.children.length > 1 ? node.children[1] : null
    readonly property real ruleHeight: Math.max(1, fontSize * 0.05)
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
        node: rootItem.indexNode
        fontSize: rootItem.fontSize * 0.6
        displayMode: false
        scriptLevel: Math.min(rootItem.scriptLevel + 1, 2)
        cramped: rootItem.cramped
        color: rootItem.color
        dark: rootItem.dark
        x: 0
        y: 0
    }

    MathNode {
        id: radicand
        node: rootItem.radicandNode
        fontSize: rootItem.fontSize
        displayMode: rootItem.displayMode
        scriptLevel: rootItem.scriptLevel
        cramped: true
        color: rootItem.color
        dark: rootItem.dark
        x: rootItem.radicalX + radicalText.implicitWidth
        y: rootItem.indexLift + rootItem.ruleHeight + rootItem.gap
    }

    Rectangle {
        x: rootItem.radicalX + radicalText.implicitWidth
        y: rootItem.indexLift
        width: radicand.implicitWidth
        height: rootItem.ruleHeight
        color: rootItem.color
    }

    Text {
        id: radicalText
        x: rootItem.radicalX
        // 墨迹顶对齐 y=indexLift（viniculum 所在行）；无 fontMetrics 数据时
        // 退回基线对齐（≈原 scale=1 形态）
        y: rootItem.radicalMetrics !== null
            ? rootItem.indexLift + rootItem.radicalMetrics[1] * rootItem.radicalPixelSize
              - baselineOffset
            : rootItem.mathBaseline - baselineOffset
        text: "\u221a"
        color: rootItem.color
        font.family: rootItem.radicalFamily
        font.pixelSize: rootItem.radicalPixelSize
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
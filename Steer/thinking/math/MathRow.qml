pragma ComponentBehavior: Bound

import QtQuick
import Steer
import "mathml-parse.js" as MathML

// mrow / math / mstyle / mtd 等容器：子项按基线对齐，mo 之间按 TeX 规则留白。
Item {
    id: root

    property var node: null
    property real fontSize: 16
    property bool displayMode: true
    property int scriptLevel: 0
    property bool cramped: false
    property color color: Theme.foreground
    property real fenceHeight: 0

    readonly property var kids: node && node.children ? node.children : []

    // prefix-sum 布局缓存（I-606）：单遍 children 扫描产出 xs/width/
    // ascent/descent/stretch——消 metricWidth/xAt 每次评估 O(n) itemFor
    // 线性扫（创建期 n 个子项各触发一轮重估的 O(n³) 评估链）
    readonly property var layoutMetrics: computeLayout()

    implicitWidth: layoutMetrics.width
    implicitHeight: mathAscent + mathDescent
    readonly property real mathBaseline: layoutMetrics.ascent
    readonly property real mathAscent: layoutMetrics.ascent
    readonly property real mathDescent: layoutMetrics.descent
    readonly property real stretchTarget: layoutMetrics.stretch

    Item {
        id: content
        anchors.fill: parent

        Repeater {
            model: root.kids

            // 默认子件即 delegate（Composer 先例：显式 delegate: 关键字会把
            // 包装行计入子件块，触发 ORD-1 判序违例）
            MathNode {
                required property int index
                required property var modelData

                node: modelData
                mathIndex: index
                fontSize: root.fontSize
                displayMode: root.displayMode
                scriptLevel: root.scriptLevel
                cramped: root.cramped
                color: root.color
                x: root.layoutMetrics.xs[index]
                y: root.mathAscent - mathBaseline
                fenceHeight: isFence ? root.stretchTarget : 0
            }
        }
    }

    function itemFor(index) {
        for (const child of content.children) {
            if (child.isMathNode && child.mathIndex === index)
                return child
        }
        return null
    }

    // 兼容面（台架/测试探针）：读缓存不再重算
    function metricWidth() {
        return layoutMetrics.width
    }

    function xAt(index) {
        const xs = layoutMetrics.xs
        return index >= 0 && index < xs.length ? xs[index] : 0
    }

    function computeLayout() {
        const n = kids.length
        const byIndex = new Array(n).fill(null)
        // children 单遍（isMathNode 过滤 Repeater 容器子件；mathIndex 落位）
        for (const child of content.children) {
            if (child.isMathNode && child.mathIndex >= 0 && child.mathIndex < n)
                byIndex[child.mathIndex] = child
        }
        const xs = []
        let x = 0
        let ascent = 0
        let descent = 0
        let stretch = 0
        for (let i = 0; i < n; i++) {
            xs.push(x)
            const child = byIndex[i]
            if (child === null)
                continue
            if (i > 0)
                x += MathML.spacingBetween(kids[i - 1], kids[i], fontSize)
            ascent = Math.max(ascent, child.mathBaseline)
            descent = Math.max(descent, child.implicitHeight - child.mathBaseline)
            if (!child.isFence)
                stretch = Math.max(stretch, child.implicitHeight)
            x += child.implicitWidth
        }
        return { xs: xs, width: x, ascent: ascent, descent: descent, stretch: stretch }
    }
}
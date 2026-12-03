pragma ComponentBehavior: Bound

import QtQuick
import "mathml-parse.js" as MathML

// mrow / math / mstyle / mtd 等容器：子项按基线对齐，mo 之间按 TeX 规则留白。
Item {
    id: row

    property var node: null
    property real fontSize: 16
    property bool displayMode: true
    property int scriptLevel: 0
    property bool cramped: false
    property color color: "#e8e8ea"
    property bool dark: true
    property real fenceHeight: 0

    readonly property var kids: node && node.children ? node.children : []

    implicitWidth: metricWidth()
    implicitHeight: mathAscent + mathDescent
    readonly property real mathBaseline: mathAscent

    readonly property real mathAscent: {
        let ascent = 0
        for (const child of content.children) {
            if (child.isMathNode)
                ascent = Math.max(ascent, child.mathBaseline)
        }
        return ascent
    }
    readonly property real mathDescent: {
        let descent = 0
        for (const child of content.children) {
            if (child.isMathNode)
                descent = Math.max(descent, child.implicitHeight - child.mathBaseline)
        }
        return descent
    }
    readonly property real stretchTarget: {
        let height = 0
        for (const child of content.children) {
            if (child.isMathNode && !child.isFence)
                height = Math.max(height, child.implicitHeight)
        }
        return height
    }

    Item {
        id: content
        anchors.fill: parent

        Repeater {
            model: row.kids
            delegate: MathNode {
                required property int index
                required property var modelData

                node: modelData
                mathIndex: index
                fontSize: row.fontSize
                displayMode: row.displayMode
                scriptLevel: row.scriptLevel
                cramped: row.cramped
                color: row.color
                dark: row.dark
                x: row.xAt(index)
                y: row.mathAscent - mathBaseline
                fenceHeight: isFence ? row.stretchTarget : 0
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

    function metricWidth() {
        let width = 0
        for (let index = 0; index < kids.length; index++) {
            const child = itemFor(index)
            if (child === null)
                continue
            if (index > 0)
                width += MathML.spacingBetween(kids[index - 1], kids[index], fontSize)
            width += child.implicitWidth
        }
        return width
    }

    function xAt(index) {
        let x = 0
        for (let k = 0; k < index; k++) {
            const child = itemFor(k)
            if (child === null)
                continue
            x += child.implicitWidth
            x += MathML.spacingBetween(kids[k], kids[k + 1], fontSize)
        }
        return x
    }
}
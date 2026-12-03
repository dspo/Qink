pragma ComponentBehavior: Bound

import QtQuick

// Loader.source 是运行时字符串，加载体类型 qmllint 不可知，故关闭对应检查。
// qmllint disable missing-property

// MathML 节点递归 delegate：按标签选择布局体。
// 递归通过 Loader.source 运行时加载实现（QML 禁止组件文件相互静态引用成环）。
Item {
    id: root

    required property var node
    property int mathIndex: -1
    property real fontSize: 16
    property bool displayMode: true
    property int scriptLevel: 0
    property bool cramped: false
    property color color: "#e8e8ea"
    property bool dark: true
    property real fenceHeight: 0

    readonly property bool isMathNode: true
    readonly property string tag: node && node.tag ? node.tag : "mrow"
    readonly property bool isFence: node && node.tag === "mo"
        && (node.attrs.fence === "true" || node.attrs.stretchy === "true")

    implicitWidth: body.item ? body.item.implicitWidth : 0
    implicitHeight: body.item ? body.item.implicitHeight : 0
    readonly property real mathBaseline: body.item ? body.item.mathBaseline : 0

    // 叶子的墨迹度量（来自 KaTeX fontMetrics）；容器透传 0/默认值。
    readonly property real mathItalic: body.item && body.item.mathItalic !== undefined
        ? body.item.mathItalic : 0
    readonly property real mathSkew: body.item && body.item.mathSkew !== undefined
        ? body.item.mathSkew : 0
    readonly property real mathInkAscent: body.item && body.item.mathInkAscent !== undefined
        ? body.item.mathInkAscent : mathBaseline
    readonly property real mathInkDescent: body.item && body.item.mathInkDescent !== undefined
        ? body.item.mathInkDescent : implicitHeight - mathBaseline

    Loader {
        id: body
        source: root.sourceFor(root.tag)
        onLoaded: {
            item.node = Qt.binding(() => root.node)
            item.fontSize = Qt.binding(() => root.fontSize)
            item.displayMode = Qt.binding(() => root.displayMode)
            item.scriptLevel = Qt.binding(() => root.scriptLevel)
            item.cramped = Qt.binding(() => root.cramped)
            item.color = Qt.binding(() => root.color)
            item.dark = Qt.binding(() => root.dark)
            item.fenceHeight = Qt.binding(() => root.fenceHeight)
        }
    }

    function sourceFor(tag) {
        switch (tag) {
        case "mi":
        case "mn":
        case "mo":
        case "mtext":
        case "ms":
        case "mspace":
            return isFence ? "MathFence.qml" : "MathLeaf.qml"
        case "mfrac":
            return "MathFrac.qml"
        case "msup":
        case "msub":
        case "msubsup":
            return "MathScript.qml"
        case "msqrt":
            return "MathSqrt.qml"
        case "mroot":
            return "MathRoot.qml"
        case "munder":
        case "mover":
        case "munderover":
            return "MathUnderOver.qml"
        case "mtable":
            return "MathTable.qml"
        default:
            return "MathRow.qml"
        }
    }
}
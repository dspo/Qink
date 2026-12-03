pragma ComponentBehavior: Bound
import QtQuick
import "vendor/katex-qml.js" as KatexLib
import "mathml-parse.js" as MathML

// 按需渲染载体（机制 B）：MathCache 经 MathDoc.renderItemUrl 创建，把
// KaTeX→MathML 递归 QML 树离屏 grab 成 PNG。同模块目录内类型直用，
// 字体走 math-fonts qrc（与 MathBlock 同源，白底黑字供正文行内嵌入）。
Item {
    id: root

    property string tex: ""
    property int fontSize: 16
    property bool displayMode: false

    readonly property var tree: {
        if (tex.length === 0)
            return null
        try {
            const html = KatexLib.katex.renderToString(tex, {
                output: "mathml",
                throwOnError: true,
                displayMode: root.displayMode,
                strict: "ignore"
            })
            return MathML.parseMathML(html)
        } catch (error) {
            console.log("MathRenderItem: parse failed for " + tex + ": " + error)
            return null
        }
    }
    readonly property real mathBaseline: mathNode.mathBaseline

    implicitWidth: tree !== null ? mathNode.implicitWidth : 0
    implicitHeight: tree !== null ? mathNode.implicitHeight : 0

    MathNode {
        id: mathNode
        node: root.tree
        fontSize: root.fontSize
        displayMode: root.displayMode
        color: "#000000"
        dark: false
        width: implicitWidth
        height: implicitHeight
    }
}

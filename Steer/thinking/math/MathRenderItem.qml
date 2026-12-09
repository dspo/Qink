pragma ComponentBehavior: Bound
import QtQuick
import Steer
import "vendor/katex-qml.js" as KatexLib
import "mathml-parse.js" as MathML

// 按需渲染载体（机制 B）：MathCache 经 MathDoc.renderItemUrl 创建，把
// KaTeX→MathML 递归 QML 树离屏 grab 成 PNG。同模块目录内类型直用，
// 字体走 math-fonts qrc（与 MathBlock 同源，白底黑字供正文行内嵌入）。
Item {
    id: root

    property string tex: ""
    // 栅格渲染整数像素档（叶级 Text.pixelSize 整数约束）；0.5px 量化档的
    // 逻辑呈现由 MathCache 按 ratio 折算 + Image 缩放消化，此处刻意 int
    property int fontSize: 16
    property bool displayMode: false
    // 字形色档：dark=true 浅色字形（深色主题正文嵌入），false 黑字形
    property bool dark: false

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
        // Offscreen ink follows the job's dark cache key (inkFor), not ambient Theme
        color: Theme.inkFor(root.dark)
        width: implicitWidth
        height: implicitHeight
    }
}

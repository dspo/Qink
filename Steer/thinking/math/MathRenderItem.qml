pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 按需渲染载体（机制 B）：MathCache 经 MathDoc.renderItemUrl 创建，把
// QuickTeX 解析出的 MathML 布局树经递归 QML 组件离屏 grab 成 PNG。同模块
// 目录内类型直用，字体走 math-fonts qrc（与 MathBlock 同源，白底黑字供
// 正文行内嵌入）。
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
        const result = QuickTex.parse(tex, root.displayMode)
        if (!result || !result.ok) {
            // result 为 null：拿不到 JS 引擎（实际不可达）
            console.log("MathRenderItem: parse failed for " + tex + ": "
                         + (result ? result.error : "QuickTex unavailable"))
            return null
        }
        return result.tree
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

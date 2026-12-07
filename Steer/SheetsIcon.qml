pragma ComponentBehavior: Bound
import QtQuick

// sheets 计数 icon（issue_5 定稿变体 A）：2×2 四格小方块拼合（Win11 logo 式），
// 每格一色、直角 radius 0（圆角在低分辨率下糊）。viewBox 12：格 5.25、gap 1.5。
// 四色取 icon 专用等亮度色板 Theme.sheetsQuad1..4（明暗两套）——身份色非状态色：
// 不随 hover/选中 tint 变单色、不编码 sheet 状态（运行/未读/错误语义仍由
// PixelSpinner 与蓝圈/红点承担）。
// 像素清晰：直角 Rectangle 无圆角 AA，内部两条边再吸附到物理像素网格
// （1/dpr 逻辑像素），@1x 11px 落为格 5 / gap 1 的整数边。不用 PixelGrid.snap：
// 其吸附单元是视口契约（dpr 最简分数分母，1.5/1.25 下达 2/4 逻辑像素），
// 对 icon 内部 gap 过粗会变形；这里只按单物理像素吸附内部边。
Item {
    id: root

    // 落地尺寸（状态行 11px；viewBox 12 比例缩放）
    property real size: 11

    implicitWidth: size
    implicitHeight: size
    width: size
    height: size

    // 装饰物，不进入读屏树（行级 Accessible.name 已带面板数摘要）
    Accessible.ignored: true

    // 单物理像素的逻辑宽度（Screen 附着属性只在场景内 Item 上读得到真实窗口）
    readonly property real physPx: Screen.devicePixelRatio > 0 ? 1 / Screen.devicePixelRatio : 1
    function snapEdge(v) {
        return Math.round(v / root.physPx) * root.physPx
    }

    // 格边长与左上/右下分界（viewBox 12 的 5.25 / 6.75 比例，吸附物理像素）
    readonly property real cell: root.snapEdge(root.size * 5.25 / 12)
    readonly property real split: root.snapEdge(root.size * 6.75 / 12)

    Rectangle {
        x: 0
        y: 0
        width: root.cell
        height: root.cell
        radius: 0
        color: Theme.sheetsQuad1
    }
    Rectangle {
        x: root.split
        y: 0
        width: root.size - root.split
        height: root.cell
        radius: 0
        color: Theme.sheetsQuad2
    }
    Rectangle {
        x: 0
        y: root.split
        width: root.cell
        height: root.size - root.split
        radius: 0
        color: Theme.sheetsQuad3
    }
    Rectangle {
        x: root.split
        y: root.split
        width: root.size - root.split
        height: root.size - root.split
        radius: 0
        color: Theme.sheetsQuad4
    }
}
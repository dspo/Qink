pragma ComponentBehavior: Bound
import QtQuick

// 内容卡片：radius 14 白卡，自下而上三层——
//   CanvasView（页签条/树骨架/空态） → SheetHost（常驻 body 投影层） → 拖拽覆盖层
Rectangle {
    id: card

    radius: Theme.radiusCanvas
    color: Theme.card
    clip: true

    CanvasView {
        id: canvasView
        anchors.fill: parent
    }

    SheetHost {
        anchors.fill: parent
        canvas: canvasView
    }

    // 分隔柄压在 body 之上：WebEngine 会吃掉 body 区域的按压，柄在 body 之下时
    // 上下分的中缝只剩页签条边缘一小条可按
    SplitHandles {
        anchors.fill: parent
        canvasRef: canvasView
    }

    // 拖拽指示层必须压在 SheetHost 之上：SheetHost 是后声明的兄弟节点，
    // 常驻 body 会盖住 CanvasView 子树内的任何 z——四向预览/幽灵会不可见
    CanvasDragOverlay {
        anchors.fill: parent
        canvasRef: canvasView
    }
}

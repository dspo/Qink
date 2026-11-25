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
}

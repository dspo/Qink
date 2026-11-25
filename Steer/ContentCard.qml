pragma ComponentBehavior: Bound
import QtQuick

// 内容卡片：radius 14 白卡，包住整个画布（页签条、sheet、composer）
Rectangle {
    id: card

    radius: Theme.radiusCanvas
    color: Theme.card
    clip: true

    CanvasView {
        anchors.fill: parent
    }
}

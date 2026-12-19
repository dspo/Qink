pragma ComponentBehavior: Bound
import QtQuick

// 页签拖拽覆盖层：bar 插入竖线 / 居中块 / 左右上下四向分屏块 / 拖拽幽灵。
// 只读 canvas 的 drag 与 dropSpec 状态，命中计算在 CanvasView。
Item {
    id: overlay

    required property var canvasRef

    readonly property real sheetTopInset: Theme.swLift + Theme.swHeight

    anchors.fill: parent
    z: 200

    // bar 插入指示：2pt brand 竖线。lineX 只有 bar 模式才有，四向停靠与居中时
    // dropSpec 里没有这个字段——要先判模式再取，否则会把 undefined 赋给 x
    Rectangle {
        readonly property var spec: overlay.canvasRef.dropSpec
        readonly property bool isBar: spec != null && spec.mode === "bar"

        visible: isBar
        x: isBar ? spec.lineX : 0
        y: isBar ? spec.rect.y + Theme.swLift + Theme.swContentInset : 0
        width: 2
        height: 22
        radius: 1 // tuned: drop-slot half-width
        color: Theme.brand
    }

    // 居中：整块内容区
    Rectangle {
        visible: overlay.canvasRef.dropSpec != null && overlay.canvasRef.dropSpec.mode === "center"
        radius: Theme.radiusControl
        border.width: 2
        border.color: Theme.brand
        color: Theme.brandTint
        x: overlay.canvasRef.dropSpec ? overlay.canvasRef.dropSpec.rect.x : 0
        y: overlay.canvasRef.dropSpec
            ? overlay.canvasRef.dropSpec.rect.y + overlay.sheetTopInset : 0
        width: overlay.canvasRef.dropSpec ? overlay.canvasRef.dropSpec.rect.w : 0
        height: overlay.canvasRef.dropSpec
            ? overlay.canvasRef.dropSpec.rect.h - overlay.sheetTopInset : 0
    }

    // 四向停靠：各半块
    Rectangle {
        visible: overlay.canvasRef.dropSpec != null && overlay.canvasRef.dropSpec.mode === "split"
        radius: Theme.radiusControl
        border.width: 2
        border.color: Theme.brand
        color: Theme.brandTint

        readonly property var spec: overlay.canvasRef.dropSpec
        readonly property real cx: spec ? spec.rect.x : 0
        readonly property real cy: spec ? spec.rect.y + overlay.sheetTopInset : 0
        readonly property real cw: spec ? spec.rect.w : 0
        readonly property real ch: spec ? spec.rect.h - overlay.sheetTopInset : 0

        x: spec && spec.side === "left" ? cx : (spec && spec.side === "right" ? cx + cw / 2 : cx)
        y: spec && spec.side === "top" ? cy : (spec && spec.side === "bottom" ? cy + ch / 2 : cy)
        width: spec && (spec.side === "left" || spec.side === "right") ? cw / 2 : cw
        height: spec && (spec.side === "top" || spec.side === "bottom") ? ch / 2 : ch
    }

    // 拖拽幽灵（页签形状，144pt；光标走 dragPos 真实属性，逐帧刷新）
    Rectangle {
        id: ghost
        readonly property SheetHandle ghostHandle: ShellStore.handleFor(
            overlay.canvasRef.drag ? overlay.canvasRef.drag.sheetId : "")
        visible: overlay.canvasRef.drag != null
        width: 144
        height: 26
        radius: Theme.radiusFull
        color: Theme.card
        border.width: 1
        border.color: Theme.borderColor
        x: overlay.canvasRef.dragPos.x - 72
        y: overlay.canvasRef.dragPos.y - 13
        opacity: 0.92

        Row {
            anchors.centerIn: parent
            spacing: Theme.space2
            leftPadding: 9
            rightPadding: 9

            // 图标槽：与页签同款（favicon 真彩 Image / 线描 Glyph 同位叠放）
            Item {
                width: 12
                height: 12
                anchors.verticalCenter: parent.verticalCenter

                Image {
                    anchors.fill: parent
                    visible: ghost.ghostHandle.icon !== ""
                    source: ghost.ghostHandle.icon
                    sourceSize: Qt.size(12, 12)
                    fillMode: Image.PreserveAspectFit
                    asynchronous: true
                    Accessible.ignored: true
                }

                Glyph {
                    anchors.centerIn: parent
                    visible: ghost.ghostHandle.icon === ""
                    name: ghost.ghostHandle.glyph
                    size: 12
                    tint: Theme.foreground
                }
            }
            Text {
                anchors.verticalCenter: parent.verticalCenter
                width: 110
                text: ghost.ghostHandle.title
                font.pixelSize: Theme.uiBase
                font.weight: Theme.weightMedium
                color: Theme.foreground
                elide: Text.ElideRight
            }
        }
    }
}

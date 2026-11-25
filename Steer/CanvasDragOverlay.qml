pragma ComponentBehavior: Bound
import QtQuick

// 页签拖拽覆盖层：bar 插入竖线 / 居中块 / 左右上下四向分屏块 / 拖拽幽灵。
// 只读 canvas 的 drag 与 dropSpec 状态，命中计算在 CanvasView。
Item {
    id: overlay

    required property var canvasRef

    anchors.fill: parent
    z: 200

    // bar 插入指示：2pt brand 竖线
    Rectangle {
        visible: overlay.canvasRef.dropSpec !== null && overlay.canvasRef.dropSpec.mode === "bar"
        x: overlay.canvasRef.dropSpec ? overlay.canvasRef.dropSpec.lineX : 0
        y: overlay.canvasRef.dropSpec
            ? overlay.canvasRef.dropSpec.rect.y + Theme.swLift + Theme.swContentInset : 0
        width: 2
        height: 22
        radius: 1
        color: Theme.brand
    }

    // 居中：整块内容区
    Rectangle {
        visible: overlay.canvasRef.dropSpec !== null && overlay.canvasRef.dropSpec.mode === "center"
        radius: 8
        border.width: 2
        border.color: Theme.brand
        color: Theme.brandTint
        x: overlay.canvasRef.dropSpec ? overlay.canvasRef.dropSpec.rect.x : 0
        y: overlay.canvasRef.dropSpec ? overlay.canvasRef.dropSpec.rect.y + 38 : 0
        width: overlay.canvasRef.dropSpec ? overlay.canvasRef.dropSpec.rect.w : 0
        height: overlay.canvasRef.dropSpec ? overlay.canvasRef.dropSpec.rect.h - 38 : 0
    }

    // 四向停靠：各半块
    Rectangle {
        visible: overlay.canvasRef.dropSpec !== null && overlay.canvasRef.dropSpec.mode === "split"
        radius: 8
        border.width: 2
        border.color: Theme.brand
        color: Theme.brandTint

        readonly property var spec: overlay.canvasRef.dropSpec
        readonly property real cx: spec ? spec.rect.x : 0
        readonly property real cy: spec ? spec.rect.y + 38 : 0
        readonly property real cw: spec ? spec.rect.w : 0
        readonly property real ch: spec ? spec.rect.h - 38 : 0

        x: spec && spec.side === "left" ? cx : (spec && spec.side === "right" ? cx + cw / 2 : cx)
        y: spec && spec.side === "top" ? cy : (spec && spec.side === "bottom" ? cy + ch / 2 : cy)
        width: spec && (spec.side === "left" || spec.side === "right") ? cw / 2 : cw
        height: spec && (spec.side === "top" || spec.side === "bottom") ? ch / 2 : ch
    }

    // 拖拽幽灵（页签形状，144pt）
    Rectangle {
        id: ghost
        visible: overlay.canvasRef.drag !== null
        width: 144
        height: 26
        radius: 13
        color: Theme.card
        border.width: 1
        border.color: Theme.borderColor
        x: overlay.canvasRef.drag ? overlay.canvasRef.drag.x - 72 : 0
        y: overlay.canvasRef.drag ? overlay.canvasRef.drag.y - 13 : 0
        opacity: 0.92

        Row {
            anchors.centerIn: parent
            spacing: 5
            leftPadding: 9
            rightPadding: 9

            Glyph {
                anchors.verticalCenter: parent.verticalCenter
                name: ShellStore.sheetInfo(overlay.canvasRef.drag ? overlay.canvasRef.drag.sheetId : "").glyph
                size: 12
                tint: Theme.foreground
            }
            Text {
                anchors.verticalCenter: parent.verticalCenter
                width: 110
                text: ShellStore.sheetInfo(overlay.canvasRef.drag ? overlay.canvasRef.drag.sheetId : "").title
                font.pixelSize: 13
                font.weight: Font.Medium
                color: Theme.foreground
                elide: Text.ElideRight
            }
        }
    }
}

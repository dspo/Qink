pragma ComponentBehavior: Bound
import QtQuick

// 页签拖拽覆盖层：bar 插入竖线 / 内容区与边缘分屏块 / 拖拽幽灵。
// 只读 canvas 的 drag 与 dropSpec 状态，命中计算在 CanvasView。
Item {
    id: overlay

    required property var canvasRef

    anchors.fill: parent
    z: 100

    // bar 插入指示：2pt brand 竖线
    Rectangle {
        visible: overlay.canvasRef.dropSpec !== null && overlay.canvasRef.dropSpec.mode === "bar"
        y: Theme.swLift + Theme.swContentInset
        width: 2
        height: 22
        radius: 1
        color: Theme.brand
        x: {
            if (!overlay.canvasRef.dropSpec)
                return 0
            var n = overlay.canvasRef.sheetCountOf(overlay.canvasRef.dropSpec.gi)
            var tw = overlay.canvasRef.tabWidthFor(overlay.canvasRef.dropSpec.gi, n)
            return overlay.canvasRef.groupX(overlay.canvasRef.dropSpec.gi)
                + overlay.canvasRef.tabOriginFor(overlay.canvasRef.dropSpec.gi, n)
                + overlay.canvasRef.dropSpec.index * (tw + Theme.swGap) - Theme.swGap / 2 - 1
        }
    }

    // 内容区整块 / 边缘分屏块指示
    Rectangle {
        visible: overlay.canvasRef.dropSpec !== null && (overlay.canvasRef.dropSpec.mode === "content"
            || overlay.canvasRef.dropSpec.mode === "splitBefore"
            || overlay.canvasRef.dropSpec.mode === "splitAfter")
        y: 38
        height: Math.max(0, overlay.canvasRef.height - 38)
        radius: 8
        border.width: 2
        border.color: Theme.brand
        color: Theme.brandTint
        x: {
            if (!overlay.canvasRef.dropSpec)
                return 0
            var gx = overlay.canvasRef.groupX(overlay.canvasRef.dropSpec.gi)
            var gw = overlay.canvasRef.groupW(overlay.canvasRef.dropSpec.gi)
            if (overlay.canvasRef.dropSpec.mode === "splitBefore")
                return gx
            if (overlay.canvasRef.dropSpec.mode === "splitAfter")
                return gx + gw / 2
            return gx
        }
        width: {
            if (!overlay.canvasRef.dropSpec)
                return 0
            var gw = overlay.canvasRef.groupW(overlay.canvasRef.dropSpec.gi)
            return overlay.canvasRef.dropSpec.mode === "content" ? gw : gw / 2
        }
    }

    // 拖拽幽灵（页签形状，144pt）
    Rectangle {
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

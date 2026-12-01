pragma ComponentBehavior: Bound
import QtQuick

// 原生旋转弧（容器行 running 指示）：Canvas 只画一次 270° 弧，整项由
// RotationAnimator 在渲染线程旋转——不逐帧重绘 Canvas，也不占用布尔动画
Item {
    id: root

    property real size: 11
    property real lineWidth: 1.5
    property color tint: Theme.brand
    property bool running: true

    implicitWidth: size
    implicitHeight: size
    width: size
    height: size

    // 纯装饰，不进入读屏树
    Accessible.ignored: true

    onTintChanged: arc.requestPaint()
    onLineWidthChanged: arc.requestPaint()

    Canvas {
        id: arc
        anchors.fill: parent
        antialiasing: true
        onWidthChanged: requestPaint()
        onHeightChanged: requestPaint()
        onPaint: {
            const ctx = getContext("2d")
            ctx.reset()
            ctx.strokeStyle = String(root.tint)
            ctx.lineWidth = root.lineWidth
            ctx.lineCap = "round"
            const radius = Math.max(0, Math.min(width, height) / 2 - root.lineWidth / 2)
            ctx.beginPath()
            ctx.arc(width / 2, height / 2, radius, Math.PI * 0.15, Math.PI * 1.35)
            ctx.stroke()
        }
    }

    RotationAnimator {
        target: arc
        from: 0
        to: 360
        duration: 900
        loops: Animation.Infinite
        running: root.running
    }
}

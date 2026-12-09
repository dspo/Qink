pragma ComponentBehavior: Bound
import QtQuick
import "GlyphTable.js" as GlyphTable

// Generated from @steer/icons (icons/src/registry.ts) — do not edit by hand.
// Regenerate: bun run gen:design
// Line icons on a logical box (20 canonical, 24 for lucide entries); stroke
// width 1.5 on the 20-box basis scaled with the box, round cap/join. Fill
// subpaths (dots, stop) are painted separately, matching the SVG structure.
Canvas {
    id: root

    property string name: "file"
    property color tint: Theme.mutedForeground
    property real size: 20

    width: size
    height: size
    implicitWidth: size
    implicitHeight: size
    antialiasing: true

    // Icons are decorative and stay out of the screen-reader tree.
    Accessible.ignored: true

    onNameChanged: requestPaint()
    onTintChanged: requestPaint()
    onSizeChanged: requestPaint()

    function runOps(ctx, ops) {
        for (let i = 0; i < ops.length; ++i) {
            const op = ops[i]
            switch (op[0]) {
            case "moveTo": ctx.moveTo(op[1], op[2]); break
            case "lineTo": ctx.lineTo(op[1], op[2]); break
            case "bezierCurveTo": ctx.bezierCurveTo(op[1], op[2], op[3], op[4], op[5], op[6]); break
            case "quadraticCurveTo": ctx.quadraticCurveTo(op[1], op[2], op[3], op[4]); break
            case "closePath": ctx.closePath(); break
            }
        }
    }

    onPaint: {
        const ctx = getContext("2d")
        ctx.reset()
        const entry = GlyphTable.glyphs[root.name] ?? GlyphTable.glyphs["file"]
        const box = entry.box
        ctx.scale(width / box, height / box)
        ctx.lineWidth = 1.5 * box / 20
        ctx.lineCap = "round"
        ctx.lineJoin = "round"
        ctx.strokeStyle = String(root.tint)
        ctx.fillStyle = String(root.tint)
        ctx.beginPath()
        for (const path of entry.stroke)
            root.runOps(ctx, path)
        ctx.stroke()
        ctx.beginPath()
        for (const path of entry.fill)
            root.runOps(ctx, path)
        ctx.fill()
    }
}

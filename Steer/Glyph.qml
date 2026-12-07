pragma ComponentBehavior: Bound
import QtQuick

// 线描图标（ui.tsx Glyph 的移植）：20×20 逻辑框，lineWidth 1.5，圆头圆角
Canvas {
    id: root

    property string name: "file"
    property color tint: Theme.mutedForeground
    property real size: 20

    width: size
    height: size
    antialiasing: true

    // 图标为装饰物，不进入读屏树
    Accessible.ignored: true

    onNameChanged: requestPaint()
    onTintChanged: requestPaint()
    onSizeChanged: requestPaint()

    function drawGlyph(ctx, n) {
        ctx.lineWidth = 1.5
        ctx.lineCap = "round"
        ctx.lineJoin = "round"
        const P = function() { ctx.beginPath() }
        const L = function(x1, y1, x2, y2) { ctx.moveTo(x1, y1); ctx.lineTo(x2, y2) }
        const PL = function() { for (let i = 0; i < arguments.length; i += 2) { if (i === 0) ctx.moveTo(arguments[0], arguments[1]); else ctx.lineTo(arguments[i], arguments[i+1]) } }
        const C = function(cx, cy, r) { ctx.arc(cx, cy, r, 0, Math.PI * 2) }
        const RR = function(x, y, w, h, r) {
            ctx.moveTo(x + r, y)
            ctx.arcTo(x + w, y, x + w, y + h, r)
            ctx.arcTo(x + w, y + h, x, y + h, r)
            ctx.arcTo(x, y + h, x, y, r)
            ctx.arcTo(x, y, x + w, y, r)
            ctx.closePath()
        }
        ctx.beginPath()
        switch (n) {
        case "sidebar":
            RR(3.5, 4.5, 13, 11, 2); L(8.5, 4.5, 8.5, 15.5); break
        case "plus":
            L(10, 5, 10, 15); L(5, 10, 15, 10); break
        case "close":
            L(6, 6, 14, 14); L(14, 6, 6, 14); break
        case "minus":
            L(5, 10, 15, 10); break
        case "search":
            C(9, 9, 4.5); L(12.5, 12.5, 16, 16); break
        case "sparkles":
            // 四角星闪光（AI 模式 chip，1207 issue_1）：凹边二次贝塞尔，
            // 尖端上下左右、腰部向中心收——lucide sparkles 主星同构
            ctx.moveTo(10, 3.5)
            ctx.quadraticCurveTo(10.9, 9.1, 16.5, 10)
            ctx.quadraticCurveTo(10.9, 10.9, 10, 16.5)
            ctx.quadraticCurveTo(9.1, 10.9, 3.5, 10)
            ctx.quadraticCurveTo(9.1, 9.1, 10, 3.5)
            ctx.closePath()
            break
        case "sort":
            L(4, 6, 16, 6); L(4, 10, 11, 10); L(4, 14, 7.5, 14); break
        case "caret-down":
            PL(6, 8.5, 10, 12.5, 14, 8.5); break
        case "caret-right":
            PL(8, 6, 12, 10, 8, 14); break
        case "chevron-left":
            PL(11.5, 5, 7, 10, 11.5, 15); break
        case "chevron-right":
            PL(8.5, 5, 13, 10, 8.5, 15); break
        case "folder":
            RR(3.5, 6, 13, 9.5, 2); L(3.5, 8.5, 16.5, 8.5); PL(6.5, 6, 6.5, 4.5, 9.5, 4.5, 11, 6); break
        case "chat":
            RR(3.5, 4.5, 13, 9.5, 2.5); L(7, 14, 7, 16.5); L(7, 14, 9.5, 14); break
        case "terminal":
            RR(3, 4, 14, 12, 2); PL(6.5, 8, 9.5, 10.5, 6.5, 13); L(11.5, 13.5, 14, 13.5); break
        case "globe":
            C(10, 10, 6.5);
            ctx.save(); ctx.translate(10, 10); ctx.scale(0.45, 1); C(0, 0, 6.5); ctx.restore();
            L(3.5, 10, 16.5, 10); break
        case "more":
            ctx.fillStyle = String(root.tint)
            C(4.8, 10, 1.3); ctx.fill(); ctx.beginPath()
            C(10, 10, 1.3); ctx.fill(); ctx.beginPath()
            C(15.2, 10, 1.3); ctx.fill(); ctx.beginPath(); break
        case "check":
            PL(5, 10.5, 8.5, 14, 15, 6.5); break
        case "alert":
            PL(10, 4, 16.8, 15.5, 3.2, 15.5); ctx.closePath(); ctx.stroke(); ctx.beginPath()
            L(10, 8.6, 10, 11.8); ctx.stroke(); ctx.beginPath()
            ctx.fillStyle = String(root.tint); C(10, 13.9, 0.8); ctx.fill(); return
        case "archive":
            RR(3.5, 4.5, 13, 3.5, 1); PL(5.5, 8, 5.5, 15.5, 14.5, 15.5, 14.5, 8); L(8.3, 11, 11.7, 11); break
        case "file":
            RR(5.5, 3.5, 9, 13, 2); PL(11.5, 3.5, 11.5, 7.5, 14.5, 7.5); break
        case "send":
            L(10, 15, 10, 5.5); PL(6.5, 9, 10, 5.5, 13.5, 9); break
        case "stop":
            ctx.fillStyle = String(root.tint); RR(6.5, 6.5, 7, 7, 1.5); ctx.fill(); return
        case "code":
            PL(8, 6, 4.5, 10, 8, 14); PL(12, 6, 15.5, 10, 12, 14); break
        case "branch":
            C(6, 5.5, 1.8); C(14, 5.5, 1.8); C(6, 14.5, 1.8); L(6, 7.5, 6, 12.5);
            ctx.moveTo(14, 7.5); ctx.lineTo(14, 8.5); ctx.quadraticCurveTo(14, 11, 10.5, 11); ctx.lineTo(7.8, 11); break
        case "diff":
            L(5, 5.5, 15, 5.5); L(10, 3, 10, 8); L(5, 14.5, 15, 14.5); break
        case "reload":
            ctx.arc(10, 10, 6, -0.4, 4.4); PL(17, 6.5, 15.5, 7.7, 14.3, 6.0); break
        case "commit":
            C(10, 10, 2.8); L(2.5, 10, 7.2, 10); L(12.8, 10, 17.5, 10); break
        case "tree":
            RR(3.5, 3.5, 3, 3, 0.5); RR(3.5, 8.5, 3, 3, 0.5); RR(3.5, 13.5, 3, 3, 0.5);
            L(8, 5, 16.5, 5); L(8, 10, 16.5, 10); L(8, 15, 16.5, 15); break
        case "gear":
            C(10, 10, 2.4)
            for (let k = 0; k < 8; k++) {
                const a = k * Math.PI / 4
                ctx.moveTo(10 + 4.2 * Math.cos(a), 10 + 4.2 * Math.sin(a))
                ctx.lineTo(10 + 6.3 * Math.cos(a), 10 + 6.3 * Math.sin(a))
            }
            break
        case "pulse":
            PL(3, 10, 7, 10, 9, 5.5, 11.5, 14.5, 13, 10, 17, 10); break
        case "pi":
            L(5.5, 6.5, 14.5, 6.5)
            ctx.moveTo(8.8, 6.5); ctx.lineTo(8.8, 13); ctx.quadraticCurveTo(8.8, 14.8, 7, 15.3)
            ctx.moveTo(12.6, 6.5); ctx.lineTo(12.6, 13.4); ctx.quadraticCurveTo(12.6, 15, 14.2, 15)
            break
        case "claude":
            for (let j = 0; j < 8; j++) {
                const a2 = j * Math.PI / 4 + Math.PI / 8
                ctx.moveTo(10 + 2 * Math.cos(a2), 10 + 2 * Math.sin(a2))
                ctx.lineTo(10 + 6.5 * Math.cos(a2), 10 + 6.5 * Math.sin(a2))
            }
            break
        case "codex":
            ctx.arc(7.3, 10, 3.2, Math.PI / 2, Math.PI * 1.5)
            ctx.moveTo(13.9, 6.8)
            ctx.arc(12.7, 10, 3.2, Math.PI * 1.5, Math.PI * 0.5)
            break
        case "copilot":
            RR(3.5, 7, 13, 6.5, 3); RR(5.8, 8.7, 3, 3.2, 1); RR(11.2, 8.7, 3, 3.2, 1); break
        case "expand":
            PL(7, 4, 4, 4, 4, 7); PL(13, 16, 16, 16, 16, 13); break
        case "copy":
            RR(8, 8, 7.5, 7.5, 1.5); PL(4.5, 12.5, 4.5, 5, 11, 5); break
        default:
            RR(5.5, 3.5, 9, 13, 2); break
        }
        ctx.stroke()
    }

    onPaint: {
        const ctx = getContext("2d")
        ctx.reset()
        ctx.scale(width / 20, height / 20)
        drawGlyph(ctx, name)
    }
}

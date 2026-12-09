pragma ComponentBehavior: Bound

import QtQuick
import "mathml-parse.js" as MathML
import "vendor/metrics-lookup.js" as FontMetrics

// 可伸缩围栏：TeX 式多段拼接。
// 1) 先按 KaTeX 的 Size1..4 单字形高度选最小可覆盖目标高度者；
// 2) 单字形不够时，用 Size4 的 top/repeat/bottom（大括号再加 middle）
//    逐段堆叠，中段按需重复，段间 0.008em overlap 消缝；
// 3) 没有分段字形的定界符退回单字形放大（按比例加大字号，非变换绘制）。
// P2 grab 必修：全路径去 Scale 变换——分段路径本就 scaleY=1，单字形路径改
// 直接换算 pixelSize（带 Scale 变换的子树在部分平台的离屏抓图管线渲染黑图）。
// 字形码位取自 fonts/ 实际 cmap（tools/inspect-font-cmap.py 可复核）：
//   ( U+239B/U+239C/U+239D   ) U+239E/U+239F/U+23A0
//   [ U+23A1/U+23A2/U+23A3   ] U+23A4/U+23A5/U+23A6
//   { U+23A7/U+23AA/U+23A8/U+23A9
//   } U+23AB/U+23AA/U+23AC/U+23AD
Item {
    id: root

    property var node: null
    property real fontSize: 16
    property bool displayMode: true
    property int scriptLevel: 0
    property bool cramped: false
    property color color: Theme.foreground
    // dark 档由宿主以 color 直传（字形色单一事实源），叶级不设死属性
    property real fenceHeight: 0

    readonly property string text: node ? MathML.textOf(node) : ""
    readonly property real axisHeight: FontMetrics.sigma("axisHeight", 0) * fontSize
    readonly property var layoutModel: computeLayout()

    implicitWidth: layoutModel.width
    implicitHeight: layoutModel.height
    readonly property real mathBaseline: layoutModel.baseline

    Repeater {
        model: root.layoutModel.pieces

        delegate: Text {
            id: pieceText
            required property var modelData

            x: modelData.x
            y: modelData.baselineY - baselineOffset
            text: modelData.ch
            textFormat: Text.PlainText
            color: root.color
            font {
                family: modelData.family
                pixelSize: modelData.pixelSize
                preferShaping: false
            }
        }
    }

    // 定界符 -> 四段字形。family 为 KaTeX 字体族名（metrics-lookup 映射到
    // fontMetrics.json 的字体键）。
    function pieceMap(value) {
        switch (value) {
        case "(":
        case "\\lparen":
            return { top: "\u239b", repeat: "\u239c", bottom: "\u239d", middle: "", family: "KaTeX_Size4" }
        case ")":
        case "\\rparen":
            return { top: "\u239e", repeat: "\u239f", bottom: "\u23a0", middle: "", family: "KaTeX_Size4" }
        case "[":
        case "\\lbrack":
            return { top: "\u23a1", repeat: "\u23a2", bottom: "\u23a3", middle: "", family: "KaTeX_Size4" }
        case "]":
        case "\\rbrack":
            return { top: "\u23a4", repeat: "\u23a5", bottom: "\u23a6", middle: "", family: "KaTeX_Size4" }
        case "{":
        case "\\lbrace":
            return { top: "\u23a7", repeat: "\u23aa", middle: "\u23a8", bottom: "\u23a9", family: "KaTeX_Size4" }
        case "}":
        case "\\rbrace":
            return { top: "\u23ab", repeat: "\u23aa", middle: "\u23ac", bottom: "\u23ad", family: "KaTeX_Size4" }
        case "|":
        case "\u2223":
            return { top: "\u2223", repeat: "\u2223", bottom: "\u2223", middle: "", family: "KaTeX_Size1" }
        default:
            return null
        }
    }

    function metricsFor(family, ch) {
        return FontMetrics.glyph(family, ch, false)
    }

    function totalHeight(metrics) {
        return metrics !== null ? (metrics[0] + metrics[1]) * fontSize : 0
    }

    function unitWidth(metrics) {
        return metrics !== null ? metrics[4] * fontSize : fontSize * 0.5
    }

    function layoutOf(pieces, width, height, baseline) {
        return { pieces: pieces, width: width, height: height, baseline: baseline }
    }

    function computeLayout() {
        const target = Math.max(fenceHeight, 0)
        if (text.length === 0)
            return layoutOf([], 0, target, target / 2 + axisHeight)

        const sizes = ["KaTeX_Main", "KaTeX_Size1", "KaTeX_Size2", "KaTeX_Size3", "KaTeX_Size4"]
        let chosenFamily = "KaTeX_Main"
        let chosenMetrics = metricsFor("KaTeX_Main", text)
        for (const family of sizes) {
            const metrics = metricsFor(family, text)
            if (metrics === null)
                continue
            const height = totalHeight(metrics)
            chosenFamily = family
            chosenMetrics = metrics
            if (height >= target - 0.01)
                break
        }

        if (chosenMetrics === null)
            return layoutOf([], target, target, target / 2 + axisHeight)

        const map = pieceMap(text)
        const singleHeight = totalHeight(chosenMetrics)
        if (map === null || singleHeight >= target - 0.01) {
            const scaleY = singleHeight > 0 && target > singleHeight ? target / singleHeight : 1
            const width = unitWidth(chosenMetrics) * scaleY
            const height = Math.max(singleHeight, target)
            const baseline = height / 2 + axisHeight
            return layoutOf([{
                ch: text,
                family: chosenFamily,
                x: 0,
                baselineY: baseline,
                pixelSize: root.fontSize * scaleY,
                boxHeight: singleHeight
            }], width, height, baseline)
        }

        return stackLayout(map, target)
    }

    function stackLayout(map, target) {
        const top = metricsFor(map.family, map.top)
        const repeat = metricsFor(map.family, map.repeat)
        const bottom = metricsFor(map.family, map.bottom)
        const middle = map.middle.length > 0 ? metricsFor(map.family, map.middle) : null
        if (top === null || repeat === null || bottom === null || (map.middle.length > 0 && middle === null))
            return layoutOf([], target, target, target / 2 + axisHeight)

        const lap = 0.008 * fontSize
        const topHeight = totalHeight(top)
        const repeatHeight = totalHeight(repeat)
        const bottomHeight = totalHeight(bottom)
        const middleHeight = middle !== null ? totalHeight(middle) : 0
        const factor = middle !== null ? 2 : 1
        const minHeight = topHeight + middleHeight + bottomHeight
        const repeatCount = Math.max(0, Math.ceil((target - minHeight) / (factor * repeatHeight)))

        const pieces = []
        let cursor = 0
        let maxWidth = 0

        function addPiece(metrics, ch) {
            const height = metrics[1] * fontSize
            const depth = metrics[0] * fontSize
            const width = unitWidth(metrics)
            maxWidth = Math.max(maxWidth, width)
            pieces.push({
                ch: ch,
                family: map.family,
                x: 0,
                baselineY: cursor + height,
                pixelSize: root.fontSize,
                boxHeight: height + depth
            })
            cursor += height + depth - lap
        }

        addPiece(top, map.top)
        for (let index = 0; index < repeatCount; index++)
            addPiece(repeat, map.repeat)
        if (middle !== null) {
            addPiece(middle, map.middle)
            for (let index = 0; index < repeatCount; index++)
                addPiece(repeat, map.repeat)
        }
        addPiece(bottom, map.bottom)

        const total = cursor + lap
        for (const piece of pieces)
            piece.x = (maxWidth - unitWidthFor(piece)) / 2

        return layoutOf(pieces, maxWidth, total, total / 2 + axisHeight)

        function unitWidthFor(piece) {
            const metrics = metricsFor(piece.family, piece.ch)
            return unitWidth(metrics)
        }
    }
}
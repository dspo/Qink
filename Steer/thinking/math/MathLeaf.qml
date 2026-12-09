pragma ComponentBehavior: Bound

import QtQuick
import Steer
import "mathml-parse.js" as MathML
import "vendor/metrics-lookup.js" as FontMetrics

// 叶子：mi/mn/mo/mtext/ms/mspace。负责字体选择、墨迹度量与上下标/重音
// 需要的 italic correction、skew。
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

    readonly property string tag: node && node.tag ? node.tag : "mi"
    readonly property string text: node ? MathML.textOf(node) : ""
    readonly property string variant: node && node.attrs.mathvariant ? node.attrs.mathvariant : ""
    readonly property bool isSpace: tag === "mspace"
    readonly property bool isBigOperator: tag === "mo" && displayMode && MathML.isLargeOp(text)
    readonly property bool isIntegral: tag === "mo" && displayMode && MathML.isIntegral(text)
    readonly property bool bold: variant === "bold" || variant === "bold-italic"
    // display 态算子放大：∑∏ 用 Size1 再放大 1.3×；∫ 用 Size2 原尺寸（≈2.2em 高）。
    readonly property real glyphScale: isIntegral ? 1.0 : isBigOperator ? 1.3 : 1.0

    readonly property string family: {
        if (isSpace || tag === "mtext")
            return ""
        if (tag === "mi") {
            if (variant === "normal" || variant === "bold")
                return "KaTeX_Main"
            if (text.length > 1)
                return "KaTeX_Main"
            return "KaTeX_Math"
        }
        if (tag === "mo") {
            if (isIntegral)
                return "KaTeX_Size2"
            if (isBigOperator)
                return "KaTeX_Size1"
            return "KaTeX_Main"
        }
        return "KaTeX_Main"
    }

    readonly property var glyphMetrics: text.length === 1
        ? FontMetrics.glyph(family, text, bold) : null

    readonly property real naturalHeight: textItem.implicitHeight
    readonly property real naturalBaseline: textItem.baselineOffset

    // 这些值供 MathScript / MathUnderOver 做 TeX 式斜体与重音校正。
    readonly property real mathItalic: glyphMetrics !== null
        ? glyphMetrics[2] * fontSize * glyphScale : 0
    readonly property real mathSkew: glyphMetrics !== null
        ? glyphMetrics[3] * fontSize * glyphScale : 0
    readonly property real mathInkAscent: isSpace ? 0
        : glyphMetrics !== null ? glyphMetrics[1] * fontSize * glyphScale
        : naturalBaseline
    readonly property real mathInkDescent: isSpace ? 0
        : glyphMetrics !== null ? glyphMetrics[0] * fontSize * glyphScale
        : naturalHeight - naturalBaseline

    implicitWidth: isSpace ? MathML.lengthToPx(node.attrs.width, fontSize) : textItem.implicitWidth
    implicitHeight: isSpace ? 0 : naturalHeight
    readonly property real mathBaseline: isSpace ? 0 : naturalBaseline

    Text {
        id: textItem
        visible: !root.isSpace && root.text.length > 0
        text: root.text
        textFormat: Text.PlainText
        color: root.color
        font {
            family: root.family
            pixelSize: root.fontSize * root.glyphScale
            // tuned: KaTeX bold face selection (700), not a chrome weight
            weight: root.bold ? Font.Bold : Font.Normal
        }
        font.preferShaping: false
    }
}
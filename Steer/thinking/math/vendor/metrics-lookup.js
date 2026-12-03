.pragma library

// 把 QML 布局里的 KaTeX 字体族映射到 fontMetrics.json 的字体键。
// 数据由 tools/extract-font-metrics.mjs 从 KaTeX 0.19.1（MIT）生成；查不到
// 时返回 null，调用方回退到 Qt 文本度量。

.import "fontMetrics.js" as FontData

const FONT_KEYS = {
    "KaTeX_Main": "Main-Regular",
    "KaTeX_Math": "Math-Italic",
    "KaTeX_AMS": "AMS-Regular",
    "KaTeX_Main_Bold": "Main-Bold",
    "KaTeX_Math_BoldItalic": "Math-BoldItalic",
    "KaTeX_Size1": "Size1-Regular",
    "KaTeX_Size2": "Size2-Regular",
    "KaTeX_Size3": "Size3-Regular",
    "KaTeX_Size4": "Size4-Regular"
}

function fontKey(family, bold) {
    if (bold && family === "KaTeX_Main")
        return FONT_KEYS.KaTeX_Main_Bold
    return FONT_KEYS[family] || null
}

function glyph(family, text, bold) {
    const key = fontKey(family, bold)
    if (key === null)
        return null
    return FontData.metrics(key, text)
}

function italicPx(family, text, bold, fontSize) {
    const metrics = glyph(family, text, bold)
    return metrics !== null ? metrics[2] * fontSize : 0
}

function skewPx(family, text, bold, fontSize) {
    const metrics = glyph(family, text, bold)
    return metrics !== null ? metrics[3] * fontSize : 0
}

function inkAscentPx(family, text, bold, fontSize) {
    const metrics = glyph(family, text, bold)
    return metrics !== null ? metrics[1] * fontSize : -1
}

function inkDescentPx(family, text, bold, fontSize) {
    const metrics = glyph(family, text, bold)
    return metrics !== null ? metrics[0] * fontSize : -1
}

// sigma/xi 三档值：[textstyle, scriptstyle, scriptscriptstyle]
function sigma(name, styleIndex) {
    const values = FontData.sigma(name)
    if (values === null)
        return 0
    return values[Math.min(Math.max(styleIndex, 0), values.length - 1)]
}
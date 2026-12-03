.pragma library

// MathML 迷你解析器：KaTeX 的 mathml 输出是良构 XML（单层 <span> 包裹）。
// 这里不引入 DOM，手写扫描器解析 <math>/<semantics>/<annotation> 与布局标签。

function isNode(value) {
    return value !== null && typeof value === "object" && typeof value.tag === "string"
}

function decodeEntities(text) {
    if (text.indexOf("&") < 0)
        return text
    return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body) => {
        if (body.charAt(0) === "#") {
            const hex = body.charAt(1) === "x" || body.charAt(1) === "X"
            const code = Number.parseInt(hex ? body.substring(2) : body.substring(1), hex ? 16 : 10)
            if (Number.isFinite(code))
                return String.fromCodePoint(code)
            return match
        }
        switch (body) {
        case "amp": return "&"
        case "lt": return "<"
        case "gt": return ">"
        case "quot": return "\""
        case "apos": return "'"
        case "nbsp": return "\u00a0"
        case "thinsp": return "\u2009"
        case "ensp": return "\u2002"
        case "emsp": return "\u2003"
        default: return match
        }
    })
}

function findTagEnd(text, from) {
    let quote = ""
    for (let i = from; i < text.length; i++) {
        const ch = text.charAt(i)
        if (quote.length > 0) {
            if (ch === quote)
                quote = ""
        } else if (ch === "\"" || ch === "'") {
            quote = ch
        } else if (ch === ">") {
            return i
        }
    }
    return text.length - 1
}

function parseAttributes(raw) {
    const attrs = {}
    const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g
    let match = re.exec(raw)
    while (match !== null) {
        const value = match[2] !== undefined ? match[2]
            : match[3] !== undefined ? match[3]
            : match[4]
        attrs[match[1]] = decodeEntities(value)
        match = re.exec(raw)
    }
    return attrs
}

function parseXml(xml) {
    let pos = 0

    function parseChildren() {
        const children = []
        while (pos < xml.length) {
            if (xml.startsWith("</", pos)) {
                const end = xml.indexOf(">", pos)
                pos = end < 0 ? xml.length : end + 1
                return children
            }
            if (xml.startsWith("<!--", pos)) {
                const end = xml.indexOf("-->", pos)
                pos = end < 0 ? xml.length : end + 3
                continue
            }
            if (xml.startsWith("<?", pos) || xml.startsWith("<!", pos)) {
                const end = xml.indexOf(">", pos)
                pos = end < 0 ? xml.length : end + 1
                continue
            }
            if (xml.charAt(pos) === "<") {
                const end = findTagEnd(xml, pos + 1)
                const raw = xml.substring(pos + 1, end)
                pos = end + 1
                const selfClosing = raw.endsWith("/")
                const body = selfClosing ? raw.substring(0, raw.length - 1) : raw
                const match = /^\s*([A-Za-z_][\w:.-]*)([\s\S]*)$/.exec(body)
                if (match === null)
                    continue
                const node = {
                    tag: match[1],
                    attrs: parseAttributes(match[2]),
                    children: selfClosing ? [] : parseChildren()
                }
                children.push(node)
            } else {
                const next = xml.indexOf("<", pos)
                const end = next < 0 ? xml.length : next
                const text = decodeEntities(xml.substring(pos, end))
                if (text.length > 0)
                    children.push(text)
                pos = end
            }
        }
        return children
    }

    return { tag: "#document", attrs: {}, children: parseChildren() }
}

function textOf(node) {
    if (!isNode(node))
        return String(node)
    let out = ""
    for (const child of node.children)
        out += isNode(child) ? textOf(child) : child
    return out
}

function mergeTextChildren(children) {
    const merged = []
    for (const child of children) {
        if (typeof child === "string") {
            if (typeof merged[merged.length - 1] === "string")
                merged[merged.length - 1] += child
            else
                merged.push(child)
        } else if (isNode(child)) {
            child.children = mergeTextChildren(child.children)
            if (child.tag !== "annotation" && child.tag !== "annotation-xml")
                merged.push(child)
        }
    }
    return merged
}

function normalizeChildren(children, preserveWhitespace) {
    const out = []
    for (const child of children) {
        if (!isNode(child)) {
            if (preserveWhitespace || child.trim().length > 0)
                out.push(child)
            continue
        }
        if (child.tag === "annotation" || child.tag === "annotation-xml")
            continue
        if (child.tag === "mspace" && child.children.length === 0) {
            out.push(child)
            continue
        }
        const keepText = child.tag === "mi" || child.tag === "mn"
            || child.tag === "mo" || child.tag === "mtext" || child.tag === "ms"
        child.children = normalizeChildren(child.children, keepText)
        out.push(child)
    }
    return out
}

function unwrapMath(math) {
    let content = math.children
    const semantics = content.find(child => isNode(child) && child.tag === "semantics")
    if (semantics !== undefined)
        content = semantics.children
    content = content.filter(child => !isNode(child) || (child.tag !== "annotation" && child.tag !== "annotation-xml"))
    if (content.length === 1 && isNode(content[0]) && content[0].tag === "mrow")
        return content[0]
    return { tag: "mrow", attrs: {}, children: content }
}

const RELATION_CHARS = "=<>≤≥≠≈≡≅∼∝→←↔⇒⇐⇔⊂⊃⊆⊇∈∉∣"
const BINARY_CHARS = "+−±∓×÷·∗∪∩∧∨⊕⊗⊙"
const PUNCT_CHARS = ",;:"
const LARGE_OP_CHARS = "∑∏∐∫∬∭∮⋃⋂⨁⨂⨀"

function isRelationChar(text) {
    return text.length === 1 && RELATION_CHARS.indexOf(text) >= 0
}

function isBinaryChar(text) {
    return text.length === 1 && BINARY_CHARS.indexOf(text) >= 0
}

function isPunctuationChar(text) {
    return text.length === 1 && PUNCT_CHARS.indexOf(text) >= 0
}

function isLargeOp(text) {
    return text.length === 1 && LARGE_OP_CHARS.indexOf(text) >= 0
}

function isIntegral(text) {
    return text.length === 1 && "∫∬∭∮".indexOf(text) >= 0
}

function isFenceNode(node) {
    if (!isNode(node) || node.tag !== "mo")
        return false
    return node.attrs.fence === "true" || node.attrs.stretchy === "true"
}

function lengthToPx(value, fontSize) {
    if (value === undefined || value === null)
        return 0
    const text = String(value).trim()
    const number = Number.parseFloat(text)
    if (!Number.isFinite(number))
        return 0
    if (text.endsWith("em"))
        return number * fontSize
    if (text.endsWith("ex"))
        return number * fontSize * 0.43
    if (text.endsWith("mu"))
        return number / 18.0 * fontSize
    if (text.endsWith("px"))
        return number
    return number * fontSize
}

function spacingBetween(previous, current, fontSize) {
    if (!isNode(previous) || !isNode(current))
        return 0
    if (isFenceNode(previous) || isFenceNode(current))
        return 0

    let explicit = 0
    let hasExplicit = false
    if (current.attrs.lspace !== undefined) {
        explicit += lengthToPx(current.attrs.lspace, fontSize)
        hasExplicit = true
    }
    if (previous.attrs.rspace !== undefined) {
        explicit += lengthToPx(previous.attrs.rspace, fontSize)
        hasExplicit = true
    }
    if (hasExplicit)
        return explicit

    const previousText = textOf(previous)
    const currentText = textOf(current)
    if (previous.tag === "mtd" && current.tag === "mtd")
        return fontSize * 0.9
    if (isRelationChar(previousText) || isRelationChar(currentText))
        return fontSize * 0.2778
    if (isBinaryChar(previousText) || isBinaryChar(currentText))
        return fontSize * 0.2222
    if (isPunctuationChar(previousText))
        return fontSize * 0.1667
    if (isLargeOp(previousText) || isLargeOp(currentText))
        return fontSize * 0.1667
    return 0
}

function parseMathML(html) {
    if (html === undefined || html === null)
        return null
    const source = String(html)
    const start = source.indexOf("<math")
    if (start < 0)
        return null
    const openEnd = findTagEnd(source, start + 5)
    const selfClosing = source.charAt(openEnd - 1) === "/"
    let xml = ""
    if (selfClosing) {
        xml = source.substring(start, openEnd + 1)
    } else {
        const close = source.indexOf("</math>", openEnd)
        if (close < 0)
            return null
        xml = source.substring(start, close + 7)
    }
    const document = parseXml(xml)
    const math = document.children.find(child => isNode(child) && child.tag === "math")
    if (math === undefined)
        return null
    const unwrapped = unwrapMath(math)
    unwrapped.children = normalizeChildren(mergeTextChildren(unwrapped.children), false)
    return unwrapped
}
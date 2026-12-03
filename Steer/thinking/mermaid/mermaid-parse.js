.pragma library

// 纯 JS mermaid flowchart 子集解析器。
// 输出与渲染无关的图结构：
// { ok, reason, detail, type, direction,
//   nodes: [{ id, label, shape }],
//   edges: [{ from, to, label, style, arrowEnd }],
//   ignored: [{ kind, detail }] }
// shape: rect | round | stadium | diamond | circle
// style: solid | dotted | thick

const UNSUPPORTED_TYPES = [
    "sequenceDiagram", "classDiagram", "classDiagram-v2", "stateDiagram",
    "stateDiagram-v2", "erDiagram", "journey", "gantt", "pie",
    "quadrantChart", "requirementDiagram", "gitGraph", "C4Context",
    "C4Container", "C4Component", "C4Dynamic", "C4Deployment", "mindmap",
    "timeline", "zenuml", "sankey-beta", "xychart-beta", "block-beta",
    "packet-beta", "architecture-beta", "kanban", "radar-beta", "treemap-beta"
];

const METADATA_RE = /^(classDef|class|style|linkStyle|click|direction|accTitle|accDescr|title)\b/;

function emptyGraph() {
    return {
        ok: false,
        reason: "",
        detail: "",
        type: "flowchart",
        direction: "TD",
        nodes: [],
        edges: [],
        ignored: []
    };
}

function parse(src) {
    const result = emptyGraph();
    if (typeof src !== "string" || src.trim() === "") {
        result.reason = "empty";
        result.detail = "源码为空";
        return result;
    }

    const rawLines = src.replace(/\r\n?/g, "\n").split("\n");
    const statements = [];
    let headerSeen = false;

    for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i].trim();
        if (line === "" || line.indexOf("%%") === 0)
            continue;

        const parts = splitStatements(line);
        for (let j = 0; j < parts.length; j++) {
            const statement = parts[j];
            if (statement === "")
                continue;

            if (!headerSeen) {
                const header = parseHeader(statement);
                if (header !== null) {
                    result.direction = header.direction;
                    result.type = header.type;
                    headerSeen = true;
                    continue;
                }
                const unsupported = detectUnsupportedType(statement);
                if (unsupported !== null) {
                    result.reason = "unsupported-type";
                    result.type = unsupported;
                    result.detail = statement;
                    return result;
                }
                result.reason = "parse-error";
                result.detail = "首行应以 flowchart 或 graph 开头：" + statement;
                return result;
            }

            if (statement === "end" || /^subgraph\b/.test(statement)) {
                result.ignored.push({ kind: "subgraph", detail: statement });
                continue;
            }
            if (METADATA_RE.test(statement)) {
                result.ignored.push({ kind: "metadata", detail: statement });
                continue;
            }
            if (!parseStatement(statement, result)) {
                result.reason = "parse-error";
                result.detail = result.detail + "（语句：" + statement + "）";
                return result;
            }
        }
    }

    if (!headerSeen) {
        result.reason = "parse-error";
        result.detail = "缺少 flowchart / graph 头";
        return result;
    }
    if (result.nodes.length === 0) {
        result.reason = "parse-error";
        result.detail = "图中没有节点";
        return result;
    }

    result.ok = true;
    return result;
}

function parseHeader(statement) {
    const match = /^(flowchart|graph)(?:\s+(TD|TB|BT|LR|RL))?(?:\s|$)/i.exec(statement);
    if (match === null)
        return null;
    return {
        type: "flowchart",
        direction: (match[2] || "TD").toUpperCase()
    };
}

function detectUnsupportedType(statement) {
    const token = statement.split(/\s/)[0];
    for (let i = 0; i < UNSUPPORTED_TYPES.length; i++) {
        if (token === UNSUPPORTED_TYPES[i])
            return UNSUPPORTED_TYPES[i];
    }
    if (token.indexOf("flowchart-") === 0)
        return token;
    return null;
}

// 在引号/括号外按分号切分语句。
function splitStatements(line) {
    const parts = [];
    let current = "";
    let quote = "";
    let depth = 0;
    for (let i = 0; i < line.length; i++) {
        const c = line.charAt(i);
        if (quote !== "") {
            current += c;
            if (c === "\\" && i + 1 < line.length) {
                current += line.charAt(i + 1);
                i++;
                continue;
            }
            if (c === quote) {
                if (i + 1 < line.length && line.charAt(i + 1) === quote) {
                    current += line.charAt(i + 1);
                    i++;
                    continue;
                }
                quote = "";
            }
            continue;
        }
        if (c === '"') {
            quote = '"';
            current += c;
            continue;
        }
        if (c === "[" || c === "(" || c === "{")
            depth++;
        else if (c === "]" || c === ")" || c === "}")
            depth = Math.max(0, depth - 1);
        if (c === ";" && depth === 0) {
            if (current.trim() !== "")
                parts.push(current.trim());
            current = "";
            continue;
        }
        current += c;
    }
    if (current.trim() !== "")
        parts.push(current.trim());
    return parts;
}

function parseStatement(text, result) {
    let offset = 0;
    let nodeInfo = readNode(text, offset);
    if (!nodeInfo.ok) {
        result.detail = nodeInfo.error;
        return false;
    }
    let previousNode = nodeInfo.node;
    addWarnings(result, nodeInfo.warnings);
    upsertNode(result, previousNode);
    offset = nodeInfo.next;

    while (true) {
        offset = skipSpace(text, offset);
        if (offset >= text.length)
            break;

        const edge = readEdge(text, offset);
        if (!edge.ok) {
            result.detail = "无法解析的边语法：" + text.slice(offset);
            return false;
        }
        offset = skipSpace(text, edge.next);

        const targetInfo = readNode(text, offset);
        if (!targetInfo.ok) {
            result.detail = "边缺少目标节点：" + text;
            return false;
        }
        addWarnings(result, targetInfo.warnings);
        const targetNode = targetInfo.node;
        upsertNode(result, targetNode);
        result.edges.push({
            from: previousNode.id,
            to: targetNode.id,
            label: edge.label,
            style: edge.style,
            arrowEnd: edge.arrowEnd
        });
        previousNode = targetNode;
        offset = targetInfo.next;
    }
    return true;
}

function readNode(text, start) {
    let offset = skipSpace(text, start);
    const idMatch = /^[A-Za-z0-9_\u00A1-\uFFFF]+/.exec(text.slice(offset));
    if (idMatch === null)
        return { ok: false, error: "缺少节点标识" };

    const id = idMatch[0];
    offset += id.length;
    const shapeStart = skipSpace(text, offset);
    const opener = readOpener(text.slice(shapeStart));

    let label = id;
    let hasLabel = false;
    let shape = "rect";
    let shapeDeclared = false;
    const warnings = [];

    if (opener !== null) {
        shape = opener.shape;
        shapeDeclared = true;
        if (opener.warning)
            warnings.push(opener.warning);
        const body = readLabelBody(text, shapeStart + opener.openLen, opener);
        if (!body.ok)
            return { ok: false, error: "节点 " + id + " 的括号未闭合或格式错误" };
        label = body.label === "" ? id : body.label;
        hasLabel = true;
        offset = body.next;
    }

    const classMatch = /^\s*:::[A-Za-z0-9_-]+/.exec(text.slice(offset));
    if (classMatch !== null) {
        offset += classMatch[0].length;
        warnings.push(":::class 样式标注不支持，已忽略");
    }

    return {
        ok: true,
        node: {
            id: id,
            label: label,
            shape: shape,
            hasLabel: hasLabel,
            shapeDeclared: shapeDeclared
        },
        next: offset,
        warnings: warnings
    };
}

function readOpener(rest) {
    if (rest.indexOf("((") === 0)
        return { openLen: 2, closeFirst: ")", closeSecond: ")", nesting: "(", shape: "circle", warning: "" };
    if (rest.indexOf("([") === 0)
        return { openLen: 2, closeFirst: "]", closeSecond: ")", nesting: "[", shape: "stadium", warning: "" };
    if (rest.indexOf("[[") === 0)
        return { openLen: 2, closeFirst: "]", closeSecond: "]", nesting: "[", shape: "rect", warning: "[[...]] 形状不支持，已按矩形渲染" };
    if (rest.indexOf("[(") === 0)
        return { openLen: 2, closeFirst: ")", closeSecond: "]", nesting: "(", shape: "rect", warning: "[(...)] 形状不支持，已按矩形渲染" };
    if (rest.indexOf("{{") === 0)
        return { openLen: 2, closeFirst: "}", closeSecond: "}", nesting: "{", shape: "rect", warning: "{{...}} 形状不支持，已按矩形渲染" };
    if (rest.charAt(0) === "[")
        return { openLen: 1, closeFirst: "]", closeSecond: "", nesting: "[", shape: "rect", warning: "" };
    if (rest.charAt(0) === "(")
        return { openLen: 1, closeFirst: ")", closeSecond: "", nesting: "(", shape: "round", warning: "" };
    if (rest.charAt(0) === "{")
        return { openLen: 1, closeFirst: "}", closeSecond: "", nesting: "{", shape: "diamond", warning: "" };
    if (rest.charAt(0) === ">")
        return { openLen: 1, closeFirst: "]", closeSecond: "", nesting: "", shape: "rect", warning: ">...] 形状不支持，已按矩形渲染" };
    return null;
}

function readLabelBody(text, start, opener) {
    let offset = skipSpace(text, start);
    const first = text.charAt(offset);

    if (first === '"' || first === "'") {
        const quote = first;
        let value = "";
        let i = offset + 1;
        let closed = false;
        while (i < text.length) {
            const c = text.charAt(i);
            if (c === "\\" && i + 1 < text.length) {
                value += text.charAt(i + 1);
                i += 2;
                continue;
            }
            if (c === quote) {
                if (i + 1 < text.length && text.charAt(i + 1) === quote) {
                    value += quote;
                    i += 2;
                    continue;
                }
                i++;
                closed = true;
                break;
            }
            value += c;
            i++;
        }
        if (!closed)
            return { ok: false };
        i = skipSpace(text, i);
        if (!matchesClose(text, i, opener))
            return { ok: false };
        return { ok: true, label: decodeText(value), next: i + closeLength(opener) };
    }

    const closeIndex = findUnquotedClose(text, offset, opener);
    if (closeIndex < 0)
        return { ok: false };
    if (!matchesClose(text, closeIndex, opener))
        return { ok: false };
    return {
        ok: true,
        label: decodeText(text.slice(offset, closeIndex)),
        next: closeIndex + closeLength(opener)
    };
}

function findUnquotedClose(text, start, opener) {
    let depth = 0;
    let i = start;
    while (i < text.length) {
        const c = text.charAt(i);
        if (c === '"') {
            i = skipQuoted(text, i);
            if (i < 0)
                return -1;
            continue;
        }
        if (opener.nesting !== "" && c === opener.nesting) {
            depth++;
            i++;
            continue;
        }
        if (c === opener.closeFirst) {
            if (depth > 0) {
                depth--;
                i++;
                continue;
            }
            return i;
        }
        i++;
    }
    return -1;
}

function skipQuoted(text, start) {
    let i = start + 1;
    while (i < text.length) {
        const c = text.charAt(i);
        if (c === "\\") {
            i += 2;
            continue;
        }
        if (c === '"') {
            if (i + 1 < text.length && text.charAt(i + 1) === '"') {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i++;
    }
    return -1;
}

function matchesClose(text, index, opener) {
    if (text.charAt(index) !== opener.closeFirst)
        return false;
    if (opener.closeSecond !== "" && text.charAt(index + 1) !== opener.closeSecond)
        return false;
    return true;
}

function closeLength(opener) {
    return opener.closeSecond === "" ? 1 : 2;
}

function readEdge(text, start) {
    const rest = text.slice(start);
    let match = /^-->\|([^|]*)\|/.exec(rest);
    if (match !== null)
        return edgeResult(start, match, "solid", true);

    match = /^---\|([^|]*)\|/.exec(rest);
    if (match !== null)
        return edgeResult(start, match, "solid", false);

    match = /^-\.->\|([^|]*)\|/.exec(rest);
    if (match !== null)
        return edgeResult(start, match, "dotted", true);

    match = /^==>\|([^|]*)\|/.exec(rest);
    if (match !== null)
        return edgeResult(start, match, "thick", true);

    // 文本标签形式要求运算符后有空白：A -- label --> B
    match = /^--\s+(.+?)\s+-->/.exec(rest);
    if (match !== null)
        return edgeResult(start, match, "solid", true);

    match = /^-\.\s+(.+?)\s+\.->/.exec(rest);
    if (match !== null)
        return edgeResult(start, match, "dotted", true);

    match = /^==\s+(.+?)\s+==>/.exec(rest);
    if (match !== null)
        return edgeResult(start, match, "thick", true);

    if (rest.indexOf("-->") === 0)
        return { ok: true, next: start + 3, style: "solid", arrowEnd: true, label: "" };
    if (rest.indexOf("---") === 0)
        return { ok: true, next: start + 3, style: "solid", arrowEnd: false, label: "" };
    if (rest.indexOf("-.->") === 0)
        return { ok: true, next: start + 4, style: "dotted", arrowEnd: true, label: "" };
    if (rest.indexOf("==>") === 0)
        return { ok: true, next: start + 3, style: "thick", arrowEnd: true, label: "" };

    return { ok: false };
}

function edgeResult(start, match, style, arrowEnd) {
    return {
        ok: true,
        next: start + match[0].length,
        style: style,
        arrowEnd: arrowEnd,
        label: decodeText(match[1])
    };
}

function decodeText(raw) {
    return raw.trim()
        .replace(/#quot;/g, "\"")
        .replace(/#amp;/g, "&")
        .replace(/#lt;/g, "<")
        .replace(/#gt;/g, ">")
        .replace(/#nbsp;/g, " ")
        .replace(/<br\s*\/?>/gi, " ");
}

function upsertNode(result, node) {
    for (let i = 0; i < result.nodes.length; i++) {
        if (result.nodes[i].id !== node.id)
            continue;
        if (node.hasLabel)
            result.nodes[i].label = node.label;
        if (node.shapeDeclared)
            result.nodes[i].shape = node.shape;
        return;
    }
    result.nodes.push({ id: node.id, label: node.label, shape: node.shape });
}

function addWarnings(result, warnings) {
    for (let i = 0; i < warnings.length; i++)
        result.ignored.push({ kind: "syntax", detail: warnings[i] });
}

function skipSpace(text, index) {
    let i = index;
    while (i < text.length && /\s/.test(text.charAt(i)))
        i++;
    return i;
}
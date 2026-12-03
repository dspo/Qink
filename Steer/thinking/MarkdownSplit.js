.pragma library

// 块级 markdown 拆分（P1）：交互块（代码/引用/分隔线）独立成块交给 QML delegate，
// 其余合并成 md 块交 Text.MarkdownText（CommonMark + GFM 表格/任务列表原生）。
// 流式语义（remend 简化版）：未闭合的 ``` fence 容忍到文本末尾，按未闭合代码块出块。
// 每块带 start（块首字符在全文的偏移）——增量管线靠它做「只重解析尾块」：
// 上一版尾块起点之前的文本不可能影响之前已出块的拆分结果，故前缀块稳定。
//
// 返回 [{ type, text, lang, start }]，type ∈ md|code|math|quote|hr。
// P2 追加 math：$$ fence 块级数学（text 为 TeX 源），交 MathBlock 渲染；
// P3 追加行内数学切分 inlineSegments（md 块内 $…$/$$…$$，机制 B 消费）。
// mermaid 走 ``` fence、lang=mermaid，由 MarkdownBlocks 按 lang 分派，
// 拆分层不特殊对待。
function split(text) {
    const blocks = [];
    const lines = String(text).split("\n");
    let md = [];
    let mdStart = 0;
    let pos = 0;
    const flushMd = (endPos) => {
        if (md.length) {
            blocks.push({ type: "md", text: md.join("\n"), lang: "", start: mdStart });
            md = [];
        }
        if (endPos !== undefined)
            pos = endPos;
    };
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const fence = line.match(/^```(\w*)\s*$/);
        if (fence) {
            flushMd();
            const lang = fence[1];
            const start = pos;
            const buf = [];
            i++;
            pos += line.length + 1;
            while (i < lines.length && !/^```\s*$/.test(lines[i])) {
                buf.push(lines[i]);
                pos += lines[i].length + 1;
                i++;
            }
            if (i < lines.length) {
                pos += lines[i].length + 1;
                i++;
            }
            blocks.push({ type: "code", text: buf.join("\n"), lang: lang || "text", start: start });
            continue;
        }
        const mathFence = line.match(/^\$\$\s*$/);
        if (mathFence) {
            flushMd();
            const start = pos;
            const buf = [];
            i++;
            pos += line.length + 1;
            while (i < lines.length && !/^\$\$\s*$/.test(lines[i])) {
                buf.push(lines[i]);
                pos += lines[i].length + 1;
                i++;
            }
            if (i < lines.length) {
                pos += lines[i].length + 1;
                i++;
            }
            blocks.push({ type: "math", text: buf.join("\n"), lang: "", start: start });
            continue;
        }
        if (/^>\s?/.test(line)) {
            flushMd();
            const start = pos;
            const buf = [];
            while (i < lines.length && /^>\s?/.test(lines[i])) {
                buf.push(lines[i].replace(/^>\s?/, ""));
                pos += lines[i].length + 1;
                i++;
            }
            blocks.push({ type: "quote", text: buf.join("\n"), lang: "", start: start });
            continue;
        }
        if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
            flushMd();
            blocks.push({ type: "hr", text: "", lang: "", start: pos });
            pos += line.length + 1;
            i++;
            continue;
        }
        if (!md.length)
            mdStart = pos;
        md.push(line);
        pos += line.length + 1;
        i++;
    }
    flushMd();
    return blocks;
}

// 增量拆分：newText 以 prevSynced 为前缀时，只重解析尾块起点之后的部分，
// 前缀块原样返回（调用方据此做「尾块 setProperty、新块 append」）。
// 前缀关系不成立（回放重置/内容改写）时退化为全量拆分。
function splitIncremental(prevSynced, prevTailStart, newText) {
    if (prevSynced === "" || newText.length < prevSynced.length
            || newText.substring(0, prevSynced.length) !== prevSynced)
        return { stable: [], tail: split(newText), base: 0, full: true };
    const tail = split(newText.substring(prevTailStart));
    for (let i = 0; i < tail.length; i++)
        tail[i].start += prevTailStart;
    return { stable: [], tail: tail, base: prevTailStart, full: false };
}

// ---- 行内数学切分（P3 wave3 泳道 G）----
// md 块文本内的 $…$（行内）与 $$…$$（display）切分为段数组：
//   [{ kind, text, tex, display }]，kind ∈ "text"|"math"。
// text 段带原文（text），math 段带 TeX 源（tex）与 display 态。
// 语义（pandoc 简化版）：
//   - \$ 转义为字面 $；反引号 code span 内不识别数学定界符；
//   - 开界符后不得紧跟空白、闭界符前不得是空白（价格「$5 和 $10」不误判）；
//   - 未闭合 $/$$ 流式容忍：按字面文本出段，闭合符到达后下一拍翻转成 math。
//     增量管线只重拆尾块，块内翻转走既有 setProperty 通路（delegate 存活），
//     MathRichText.bodyMarkdown 变化即重嵌对象，无需模型层参与。
function inlineSegments(text) {
    const s = String(text);
    const segments = [];
    let plain = "";
    let i = 0;
    let inCode = false;
    const flushText = function () {
        if (plain !== "") {
            segments.push({ kind: "text", text: plain, tex: "", display: false });
            plain = "";
        }
    };
    while (i < s.length) {
        const ch = s.charAt(i);
        if (ch === "`") {
            inCode = !inCode;
            plain += ch;
            i++;
            continue;
        }
        if (inCode || ch !== "$") {
            plain += ch;
            i++;
            continue;
        }
        // \$ 转义：字面美元符
        if (i > 0 && s.charAt(i - 1) === "\\") {
            plain += ch;
            i++;
            continue;
        }
        const display = s.charAt(i + 1) === "$";
        const opener = display ? 2 : 1;
        const delim = display ? "$$" : "$";
        const end = s.indexOf(delim, i + opener);
        if (end < 0) {
            // 未闭合：流式容忍为字面文本
            plain += ch;
            i++;
            continue;
        }
        const tex = s.substring(i + opener, end);
        // 开界符后不得空白、闭界符前不得空白、内容非空（配对才认数学）
        if (tex.length === 0 || /^\s/.test(tex) || /\s$/.test(tex)) {
            plain += ch;
            i++;
            continue;
        }
        flushText();
        segments.push({ kind: "math", text: "", tex: tex, display: display });
        i = end + delim.length;
    }
    flushText();
    return segments;
}

// md 块是否含行内数学（MarkdownBlocks 分派 MathRichText 路径用）
function hasInlineMath(text) {
    const segments = inlineSegments(text);
    for (let i = 0; i < segments.length; i++) {
        if (segments[i].kind === "math")
            return true;
    }
    return false;
}

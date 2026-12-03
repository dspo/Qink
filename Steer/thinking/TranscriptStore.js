.pragma library

// Pi 事件词汇 → 转录行归约器（镜像 pi-app transcript.ts 的归约语义，P1 简化版）。
// 实时事件与回放快照同走这一条 reduce（接线篇 §6：单出口）。
// 行种类：user / userQuoted / assistant / tool / note / subagent / workflow。
// profiler 根因修正之一：每事件对本行至多一次模型更新——文本与思考合并为一次
// ListModel.set(idx, patch)（ThinkingPort 40ms 合帧把同窗 delta 并成一个事件）。

function makeRow(kind, extra) {
    const base = {
        kind: kind, rowId: "", text: "", thoughts: "",
        toolName: "", toolKind: "", toolStatus: "", output: "",
        diffText: "", metaJson: "", childrenJson: "", severity: "",
        streaming: false, open: false
    };
    const out = Object.assign(base, extra || {});
    return out;
}

function toolKindOf(name) {
    if (/bash|execute|shell/.test(name)) return "execute";
    if (/^read/.test(name)) return "read";
    if (/edit/.test(name)) return "edit";
    if (/write/.test(name)) return "write";
    if (/grep|find|ls|glob|search/.test(name)) return "search";
    return "default";
}

function draftIndex(model) {
    for (let i = model.count - 1; i >= 0; i--) {
        if (model.get(i).kind === "assistant" && model.get(i).streaming) return i;
    }
    return -1;
}

function toolIndex(model, id) {
    for (let i = model.count - 1; i >= 0; i--) {
        const r = model.get(i);
        if (r.kind === "tool" && r.rowId === id) return i;
    }
    return -1;
}

// 单一入口：ev = { type, ...Pi 事件字段 }。
function reduce(model, ev) {
    switch (ev.type) {
    case "user": {
        let quotes = [];
        try { quotes = JSON.parse(ev.quotesJson || "[]"); } catch (e) { quotes = []; }
        const quoted = Array.isArray(quotes) && quotes.length > 0;
        model.append(makeRow(quoted ? "userQuoted" : "user", {
            rowId: ev.id || ("u" + Date.now()),
            text: ev.text || "",
            metaJson: quoted ? ev.quotesJson : ""
        }));
        break;
    }
    case "message_start":
        model.append(makeRow("assistant", { rowId: ev.id || "a" + Date.now(), streaming: true }));
        break;
    case "message": {
        // JSONL v3 回放行（real 模式快照单出口的原文，ThinkingLink 附 rowSeq）：
        // 全文成行、非流式；rowId 用 rowSeq 保证确定性（回放与实时同走本归约，
        // 接线篇 §6 单出口）
        const seq = ev.rowSeq !== undefined ? String(ev.rowSeq) : String(Date.now());
        if (ev.role === "user")
            model.append(makeRow("user", { rowId: "u" + seq, text: ev.text || "" }));
        else if (ev.role === "assistant")
            model.append(makeRow("assistant", { rowId: "a" + seq, text: ev.text || "" }));
        break;
    }
    case "message_update":
    case "reasoning_update": {
        const idx = draftIndex(model);
        if (idx < 0) break;
        // 线上词汇（接线篇 §0）：message_update{delta} 为正文、reasoning_update{delta}
        // 为思考——合帧器重造 {"delta":...} 同形（ThinkingChannel 后端半边）。
        // mock 期形状是 assistantMessageEvent 包装，两形都收（总装互换零改动）
        const ae = ev.assistantMessageEvent
            || (ev.delta !== undefined
                ? {
                    type: ev.type === "reasoning_update" ? "thinking_delta" : "text_delta",
                    delta: ev.delta
                }
                : {});
        const row = model.get(idx);
        const patch = {};
        if (ae.type === "text_delta") {
            patch.text = row.text + (ae.delta || "");
            if (ae.thinkingDelta)
                patch.thoughts = row.thoughts + ae.thinkingDelta;
        } else if (ae.type === "thinking_delta") {
            patch.thoughts = row.thoughts + (ae.delta || "");
        }
        // 每 tick 每行单次模型更新：patch 可能同时含 text/thoughts，一次 set 落盘
        if (patch.text !== undefined || patch.thoughts !== undefined)
            model.set(idx, patch);
        break;
    }
    case "message_end": {
        const idx = draftIndex(model);
        if (idx >= 0) model.setProperty(idx, "streaming", false);
        break;
    }
    case "tool_execution_start":
        model.append(makeRow("tool", {
            rowId: ev.toolCallId || "t" + Date.now(), text: ev.title || ev.name || "",
            toolName: ev.name || "", toolKind: toolKindOf(ev.name || ""),
            toolStatus: "in_progress", streaming: true
        }));
        break;
    case "tool_execution_update": {
        const idx = toolIndex(model, ev.toolCallId);
        if (idx >= 0)
            model.setProperty(idx, "output", model.get(idx).output + (ev.delta || ""));
        break;
    }
    case "tool_execution_end": {
        const idx = toolIndex(model, ev.toolCallId);
        if (idx >= 0) {
            model.setProperty(idx, "toolStatus", ev.status || "completed");
            model.setProperty(idx, "streaming", false);
            if (ev.output !== undefined) model.setProperty(idx, "output", ev.output);
            if (ev.diffText !== undefined) model.setProperty(idx, "diffText", ev.diffText);
            if (ev.meta) model.setProperty(idx, "metaJson", JSON.stringify(ev.meta));
        }
        break;
    }
    case "subagent":
        model.append(makeRow("subagent", {
            rowId: ev.id || "s" + Date.now(), text: ev.name || "",
            childrenJson: JSON.stringify(ev.children || []),
            toolStatus: ev.status || "completed"
        }));
        break;
    case "workflow":
        model.append(makeRow("workflow", {
            rowId: ev.id || "w" + Date.now(), text: ev.name || "",
            childrenJson: JSON.stringify(ev.nodes || [])
        }));
        break;
    case "note":
        model.append(makeRow("note", {
            rowId: ev.id || "n" + Date.now(), text: ev.text || "",
            severity: ev.severity || "info"
        }));
        break;
    default:
        break;
    }
}

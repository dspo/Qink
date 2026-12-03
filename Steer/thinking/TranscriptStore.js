.pragma library

// Pi 事件词汇 → 转录行归约器（镜像 pi-app transcript.ts 的归约语义，P1 简化版）。
// 实时事件与回放快照同走这一条 reduce（接线篇 §6：单出口）。
// 行种类：turnHeader / user / userQuoted / assistant / tool / note / subagent / workflow。
// P2 轮分组：turn_start/turn_end 事件生成 turnHeader 行（「已工作 {duration}」
// 折叠头，UI 篇 §4）；其余行经「继承前一行 turnId」挂进当前轮——行上标签非容器。
// 折叠（folded/open）与查找命中（hit/hitSeq）都是行模型角色，复用池安全。
// profiler 根因修正之一：每事件对本行至多一次模型更新——文本与思考合并为一次
// ListModel.set(idx, patch)（ThinkingPort 40ms 合帧把同窗 delta 并成一个事件）。

function makeRow(kind, extra) {
    const base = {
        kind: kind, rowId: "", text: "", thoughts: "",
        toolName: "", toolKind: "", toolStatus: "", output: "",
        diffText: "", metaJson: "", childrenJson: "", severity: "",
        // P3a 审批面：pendingApproval = 待人工决策（审批卡三按钮）；approvalId =
        // 待决请求 id（决策回传）；approvalMode = "ask" 时工具卡隐藏 sandbox 徽标
        pendingApproval: false, approvalId: "", approvalMode: "",
        streaming: false, open: false,
        turnId: "", folded: false,
        hit: false, hitSeq: -1,
        latest: false, startAt: -1, durationMs: -1
    };
    const out = Object.assign(base, extra || {});
    return out;
}

// 事件时间戳：时间线事件带 at（mock/回放确定性）；实时裸事件用墙钟
function evAt(ev) {
    return ev.at !== undefined ? ev.at : Date.now();
}

// 前一行 turnId（行上标签非容器：普通行继承前一行归属）
function lastTurnId(model) {
    if (model.count === 0) return "";
    return model.get(model.count - 1).turnId || "";
}

// 打开新轮：显式 turn_start 或 user 行隐式开轮（sendUser 直插场景）。
// 若已有未收尾的开放轮，先按本次开轮时间补记时长。
function openTurn(model, ev, label) {
    _closeOpenTurn(model, evAt(ev));
    const headers = countHeaders(model);
    model.append(makeRow("turnHeader", {
        rowId: "turn:" + (ev.id || ("T" + (headers + 1))),
        turnId: String(ev.id || ("T" + (headers + 1))),
        text: label || ev.label || ("轮 " + (headers + 1)),
        startAt: evAt(ev),
        open: true,
        latest: true
    }));
    return model.get(model.count - 1).turnId;
}

// turn_end / 隐式收尾：给最后一个 turnHeader 补 durationMs
function closeTurn(model, ev, turnId) {
    const at = evAt(ev);
    for (let i = model.count - 1; i >= 0; i--) {
        const r = model.get(i);
        if (r.kind !== "turnHeader") continue;
        if (turnId !== undefined && turnId !== null && String(r.turnId) !== String(turnId)) continue;
        if (r.durationMs < 0) model.setProperty(i, "durationMs", Math.max(0, at - r.startAt));
        model.setProperty(i, "latest", false);
        if (turnId !== undefined && turnId !== null) break;
    }
}

function _closeOpenTurn(model, at) {
    for (let i = model.count - 1; i >= 0; i--) {
        const r = model.get(i);
        if (r.kind === "turnHeader" && r.durationMs < 0) {
            model.setProperty(i, "durationMs", Math.max(0, at - r.startAt));
            model.setProperty(i, "latest", false);
            return;
        }
    }
}

function countHeaders(model) {
    let n = 0;
    for (let i = 0; i < model.count; i++) {
        if (model.get(i).kind === "turnHeader") n++;
    }
    return n;
}

// 上一行是否已是刚开的空轮头（user 行紧跟 turn_start 时不再隐式开轮）
function lastRowIsOpenHeader(model) {
    if (model.count === 0) return false;
    const r = model.get(model.count - 1);
    return r.kind === "turnHeader" && r.durationMs < 0;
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
    case "turn_start":
        openTurn(model, ev);
        break;
    case "turn_end":
        closeTurn(model, ev, ev.id);
        break;
    case "user": {
        // 轮分组：显式 turn_start 已开轮则挂入；否则隐式开轮（sendUser 直插）
        if (!lastRowIsOpenHeader(model))
            openTurn(model, ev);
        let quotes = [];
        try { quotes = JSON.parse(ev.quotesJson || "[]"); } catch (e) { quotes = []; }
        const quoted = Array.isArray(quotes) && quotes.length > 0;
        model.append(makeRow(quoted ? "userQuoted" : "user", {
            rowId: ev.id || ("u" + Date.now()),
            text: ev.text || "",
            metaJson: quoted ? ev.quotesJson : "",
            turnId: lastTurnId(model)
        }));
        break;
    }
    case "message_start":
        model.append(makeRow("assistant", { rowId: ev.id || "a" + Date.now(), streaming: true, turnId: lastTurnId(model) }));
        break;
    case "message": {
        // JSONL v3 回放行（real 模式快照单出口的原文，ThinkingLink 附 rowSeq）：
        // 全文成行、非流式；rowId 用 rowSeq 保证确定性（回放与实时同走本归约，
        // 接线篇 §6 单出口）
        const seq = ev.rowSeq !== undefined ? String(ev.rowSeq) : String(Date.now());
        if (ev.role === "user")
            model.append(makeRow("user", { rowId: "u" + seq, text: ev.text || "", turnId: lastTurnId(model) }));
        else if (ev.role === "assistant")
            model.append(makeRow("assistant", { rowId: "a" + seq, text: ev.text || "", turnId: lastTurnId(model) }));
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
    case "tool_execution_start": {
        // P3a：审批等待行已占同 rowId（control_request 先到/后到的两种序都收敛为
        // 同一行）——命中则原行翻回执行态（清审批面），否则照旧新建行。
        const idx = toolIndex(model, ev.toolCallId);
        if (idx >= 0) {
            model.set(idx, {
                toolName: ev.name || "", toolKind: toolKindOf(ev.name || ""),
                toolStatus: "in_progress", streaming: true, pendingApproval: false
            });
            break;
        }
        model.append(makeRow("tool", {
            rowId: ev.toolCallId || "t" + Date.now(), text: ev.title || ev.name || "",
            toolName: ev.name || "", toolKind: toolKindOf(ev.name || ""),
            toolStatus: "in_progress", streaming: true,
            approvalMode: ev.approval === "ask" ? "ask" : "",
            turnId: lastTurnId(model)
        }));
        break;
    }
    case "tool_execution_update": {
        const idx = toolIndex(model, ev.toolCallId);
        if (idx >= 0)
            model.setProperty(idx, "output", model.get(idx).output + (ev.delta || ""));
        break;
    }
    case "tool_execution_end": {
        const idx = toolIndex(model, ev.toolCallId);
        if (idx >= 0) {
            // P3a：显式 status 优先（mock/回放）；业务实时事件按 isError 兜底分类
            //（deny → error 行直观可见，与 business 错误面同源）
            const status = ev.status || (ev.isError === true ? "failed" : "completed");
            model.setProperty(idx, "toolStatus", status);
            model.setProperty(idx, "streaming", false);
            // P3a：终态必收审批面（正常完成/拒绝错误/取消同形——卡不再等待）
            model.setProperty(idx, "pendingApproval", false);
            if (ev.output !== undefined) model.setProperty(idx, "output", ev.output);
            if (ev.diffText !== undefined) model.setProperty(idx, "diffText", ev.diffText);
            if (ev.meta) model.setProperty(idx, "metaJson", JSON.stringify(ev.meta));
        }
        break;
    }
    case "control_request": {
        // P3a 审批卡（接线篇 §3.3）：control_request{kind:"permission", id, tool,
        // summary} → 工具行置 pendingApproval（同 id 工具行已存在则原行翻转等待态，
        // 否则新建等待行；决策经 ToolCard → ThinkingPort.approve 回流）。
        if (ev.kind !== "permission") break;
        const idx = toolIndex(model, ev.id);
        const patch = {
            toolName: ev.tool || "", toolKind: toolKindOf(ev.tool || ""),
            toolStatus: "in_progress", streaming: true,
            pendingApproval: true, approvalId: ev.id || "", approvalMode: "ask"
        };
        if (ev.summary) patch.text = ev.summary;
        if (idx >= 0) {
            model.set(idx, patch);
        } else {
            model.append(makeRow("tool", Object.assign(patch, {
                rowId: ev.id || "t" + Date.now(), turnId: lastTurnId(model)
            })));
        }
        break;
    }
    case "subagent":
        model.append(makeRow("subagent", {
            rowId: ev.id || "s" + Date.now(), text: ev.name || "",
            childrenJson: JSON.stringify(ev.children || []),
            toolStatus: ev.status || "completed", turnId: lastTurnId(model)
        }));
        break;
    case "workflow":
        model.append(makeRow("workflow", {
            rowId: ev.id || "w" + Date.now(), text: ev.name || "",
            childrenJson: JSON.stringify(ev.nodes || []),
            turnId: lastTurnId(model)
        }));
        break;
    case "note":
        model.append(makeRow("note", {
            rowId: ev.id || "n" + Date.now(), text: ev.text || "",
            severity: ev.severity || "info", turnId: lastTurnId(model)
        }));
        break;
    default:
        break;
    }
}

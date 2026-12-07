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
        // B-2：待定轮头（user 隐式开轮，尚无业务 turn 身份）——同轮 turn_start
        // 到达时按本标记原位认领（改 turnId/标签，头下已发行行随认领改归属）
        pending: false,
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

// 最近一个开放轮头（B-2：沿轮头身份回溯，而非只看最后一行——真实发行序
// turn_start 先行、user/assistant 行夹在头与行尾之间，「最后一行是 header」
// 守卫永不命中）。返回行下标；最近头已收尾或无头 → -1（开放头至多一个）。
function openHeaderIndex(model) {
    for (let i = model.count - 1; i >= 0; i--) {
        const r = model.get(i);
        if (r.kind === "turnHeader") return r.durationMs < 0 ? i : -1;
    }
    return -1;
}

// 显式 turn_start 的轮身份：mock 携 id（"T1"/"1"…），真实业务携 turn 序号
//（N-3：turnId 直接用业务 turn 序号，退役 countHeaders 兜底与业务轮序错位）。
// 仅限显式轮事件取用——user 事件的 ev.id 是行 id，不是轮身份。
function turnIdentityOf(ev) {
    const id = ev.id !== undefined ? ev.id : ev.turn;
    return id !== undefined && id !== null && String(id) !== "" ? String(id) : "";
}

// 打开新轮：显式 turn_start（携轮身份）或 user 行隐式开轮（无身份）。
// 复用/认领语义（B-2/N-3）：
//   - 开放轮在场：user 隐式开轮直接落入（不新开）；同身份 turn_start 幂等；
//     待定头（隐式开的空身份头，drain 的 user 行先发行场景）被下一个
//     turn_start 原位认领（改身份与标签，头下已发行行随认领改挂轮归属）；
//     异身份 turn_start 结算旧开放轮后另开（评审 A3 死头守卫语义保留）。
//   - 无开放轮：新开；显式身份直接用，隐式开轮以本地序兜底身份（"T<n>"，
//     dispatch resolveTurnStart 同样解析该形态），随后可被 turn_start 认领。
function openTurn(model, ev, label) {
    const wantId = turnIdentityOf(ev);
    const at = openHeaderIndex(model);
    if (at >= 0) {
        const head = model.get(at);
        const headId = String(head.turnId);
        if (wantId === "" || headId === wantId) return;
        if (head.pending === true) {
            // 认领待定头（drain 的 user 行先于下一轮 turn_start 发行）：原位改
            // 身份与标签，头下已发行行随认领改挂轮归属
            model.setProperty(at, "turnId", wantId);
            model.setProperty(at, "rowId", "turn:" + wantId);
            model.setProperty(at, "text", label || ev.label || ("轮 " + wantId));
            model.setProperty(at, "pending", false);
            for (let i = at + 1; i < model.count; i++) {
                const r = model.get(i);
                if (r.kind === "turnHeader") break;
                model.setProperty(i, "turnId", wantId);
            }
            return;
        }
        _closeOpenTurn(model, evAt(ev)); // 异身份死头：结算后另开（评审 A3）
    }
    const id = wantId !== "" ? wantId : "T" + (countHeaders(model) + 1);
    model.append(makeRow("turnHeader", {
        rowId: "turn:" + id,
        turnId: id,
        text: label || ev.label || ("轮 " + id),
        startAt: evAt(ev),
        open: true,
        latest: true,
        pending: wantId === ""
    }));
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
        // 开合纯由用户 toggle 单一通路（_setTurnOpen）驱动：结算只补时长/latest，
        // 不动 open/folded——置 open=false 会令轮头指示与内容可见性失同步（评审三轮 E 实测）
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

function toolKindOf(name) {
    // P3-H：todo_write→TodoCard 泳道、task→SubagentCard 下钻泳道（UI 篇 §4 展开
    // 泳道按种类），须先于通配 /write/、default 判定
    if (/^todo_/.test(name)) return "todo";
    if (/^task/.test(name)) return "agent";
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

// subagent 行定位（P3-H：rowId = childSessionId，start/progress/end 同键聚合）
function subagentIndex(model, childSessionId) {
    for (let i = model.count - 1; i >= 0; i--) {
        const r = model.get(i);
        if (r.kind === "subagent" && r.rowId === childSessionId) return i;
    }
    return -1;
}

// 最近一个指定名字的工具行（P3-H：subagent_start 与 task 工具行配对——子会话事件
// 不带 toolCallId，业务 dispatch 前发 tool_execution_start，取最近 task 行即配对行）
function lastToolRowByName(model, name) {
    for (let i = model.count - 1; i >= 0; i--) {
        const r = model.get(i);
        if (r.kind === "tool" && r.toolName === name) return i;
    }
    return -1;
}

// childrenJson 步骤追加（subagent_progress / 终态摘要；上限 50 条防长会话膨胀）
function appendSubStep(model, idx, step) {
    const row = model.get(idx);
    let steps;
    try { steps = JSON.parse(row.childrenJson || "[]"); } catch (e) { steps = []; }
    if (!Array.isArray(steps)) steps = [];
    if (steps.length >= 50) steps.splice(0, steps.length - 49);
    steps.push(step);
    model.setProperty(idx, "childrenJson", JSON.stringify(steps));
}

// 单一入口：ev = { type, ...Pi 事件字段 }。
function reduce(model, ev) {
    switch (ev.type) {
    case "turn_start":
        openTurn(model, ev);
        break;
    case "turn_end":
        // N-3：真实业务 turn_end 载荷是 {turn}（mock 是 {id}）——两形都认
        closeTurn(model, ev, ev.id !== undefined ? ev.id : ev.turn);
        break;
    case "agent_end":
        // 三轮评审阻断项 7 兜底：run 落定必收尾开放轮头——pre-step reject 优雅停
        // 与任何漏发 turn_end 的路径都在此结算（否则 durationMs<0 永久「工作中」，
        // 且下一 run 同 turnId 的 turn_start 幂等并进死头）。已结算轮头幂等不重写。
        closeTurn(model, ev);
        break;
    case "aborted":
        // 评审 A3：abort 路径无 turn_end——不收尾则开放轮头永久「工作中…」，
        // 且下一轮隐式开轮复用死头、新 user 行并进上一轮
        closeTurn(model, ev);
        model.append(makeRow("note", {
            rowId: "abort:" + evAt(ev),
            text: ev.reason ? ("已中止：" + ev.reason) : "已中止",
            severity: "warn", turnId: lastTurnId(model)
        }));
        break;
    case "error":
    case "fatal":
    case "link_error":
        // 错误类事件此前被 default 丢弃（评审 A2）：收尾开放轮 + 错误便签行，
        // 失败原因在转录可见，不只靠 sheet 横幅（N-2：message 非字符串时
        // String() 兜底，不把对象直接塞 Text）
        closeTurn(model, ev);
        model.append(makeRow("note", {
            rowId: "err:" + evAt(ev),
            text: ev.message !== undefined && ev.message !== null
                ? String(ev.message) : "本轮以错误结束",
            severity: "error", turnId: lastTurnId(model)
        }));
        break;
    case "user": {
        // 轮归属（B-2）：落入开放轮（显式 turn_start 已开/待定头在场）；
        // 无开放头才隐式开轮（sendUser 直插 / drain 行先于下一轮 turn_start）。
        // 隐式开轮不带身份：传空事件避免把 user 行 id 误作轮身份。
        openTurn(model, { at: ev.at });
        let quotes = [];
        try { quotes = JSON.parse(ev.quotesJson || "[]"); } catch (e) { quotes = []; }
        const quoted = Array.isArray(quotes) && quotes.length > 0;
        model.append(makeRow(quoted ? "userQuoted" : "user", {
            // B-4：entryId（真实业务随落盘发行，与 JSONL 记录同源）优先——
            // live 行 rowId 即会话 entry id，edit/fork 立即可解析；Date.now()
            // 兜底只属 mock 直插面（无会话文件可解析）
            rowId: ev.entryId || ev.id || ("u" + Date.now()),
            text: ev.text || "",
            metaJson: quoted ? ev.quotesJson : "",
            turnId: lastTurnId(model)
        }));
        break;
    }
    case "message_start":
        model.append(makeRow("assistant", {
            rowId: ev.entryId || ev.id || "a" + Date.now(),
            streaming: true, turnId: lastTurnId(model)
        }));
        break;
    case "message": {
        // 回放行（real 模式快照单出口的原文，ThinkingLink 附 rowSeq）：全文成行、
        // 非流式；rowId 用 rowSeq 保证确定性（回放与实时同走本归约，接线篇 §6
        // 单出口）。两种形状同收（M-1）：
        //   - 扁平（fixture/qmltest 直喂）：{role, text}
        //   - JSONL v3 嵌套（真实业务 session.appendMessage 落盘原文）：
        //     {message:{role, content}}——text 块提取成行文本；toolResult 归约成
        //     工具行；system 等其余角色不入转录
        const seq = ev.rowSeq !== undefined ? String(ev.rowSeq) : String(Date.now());
        const nested = ev.message !== null && typeof ev.message === "object";
        const role = nested ? ev.message.role : ev.role;
        const text = nested ? _contentText(ev.message.content) : (ev.text || "");
        const toolName = nested && ev.message.toolName ? String(ev.message.toolName) : "";
        if (role === "user")
            model.append(makeRow("user", { rowId: "u" + seq, text: text, turnId: lastTurnId(model) }));
        else if (role === "assistant")
            model.append(makeRow("assistant", { rowId: "a" + seq, text: text, turnId: lastTurnId(model) }));
        else if (role === "toolResult")
            model.append(makeRow("tool", {
                rowId: "t" + seq, text: toolName,
                toolName: toolName, toolKind: toolKindOf(toolName),
                toolStatus: nested && ev.message.isError === true ? "failed" : "completed",
                output: text, streaming: false, turnId: lastTurnId(model)
            }));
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
        if (idx >= 0) {
            model.setProperty(idx, "streaming", false);
            // B-4：assistant 落盘后 message_end 携 entryId——live 行改挂稳定
            // 可解析 id（会话 entry id），run 落定后 fork/edit 立即可定位
            if (ev.entryId !== undefined && ev.entryId !== null && String(ev.entryId) !== "")
                model.setProperty(idx, "rowId", String(ev.entryId));
        }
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
            // P3-H todo 卡：todo_write 的整表随 result.details.todos 外发（业务
            // tools/todo.ts details 面；mock 走 ev.meta.todos）——metaJson 落
            // {todos:[...]}，TodoCard 整表替换渲染（latest-wins：每次 write 全量覆盖）。
            const details = ev.result && ev.result.details ? ev.result.details
                : (ev.meta && ev.meta.todos ? ev.meta : null);
            const todos = details && Array.isArray(details.todos) ? details.todos : null;
            if (ev.meta && !todos) model.setProperty(idx, "metaJson", JSON.stringify(ev.meta));
            if (todos !== null) model.setProperty(idx, "metaJson", JSON.stringify({ todos: todos }));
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
    case "subagent_start": {
        // P3-H 下钻卡：childSessionId 为聚合键（start/progress/end 归约成同一行）。
        // 与 task 工具行配对：双写 meta（工具行记 subagentId 供下钻泳道读取，
        // 子行记 pairToolCallId 供源头指示）。
        const childId = ev.childSessionId || ("s" + Date.now());
        const taskIdx = lastToolRowByName(model, "task");
        if (taskIdx >= 0) {
            const tr = model.get(taskIdx);
            let tm = {};
            try { tm = JSON.parse(tr.metaJson || "{}"); } catch (e2) { tm = {}; }
            tm.subagentId = childId;
            model.setProperty(taskIdx, "metaJson", JSON.stringify(tm));
        }
        model.append(makeRow("subagent", {
            rowId: childId,
            text: ev.promptExcerpt || ev.subagentType || "subagent",
            toolName: ev.subagentType || "",
            toolStatus: "in_progress",
            childrenJson: "[]",
            metaJson: taskIdx >= 0 ? JSON.stringify({ pairToolCallId: model.get(taskIdx).rowId }) : "",
            turnId: lastTurnId(model)
        }));
        break;
    }
    case "subagent_progress": {
        const idx = ev.childSessionId !== undefined ? subagentIndex(model, ev.childSessionId) : -1;
        if (idx < 0) break;
        appendSubStep(model, idx, {
            turn: ev.turn, tools: Array.isArray(ev.tools) ? ev.tools : [],
            text: ev.textExcerpt || ""
        });
        break;
    }
    case "subagent_end": {
        const idx = ev.childSessionId !== undefined ? subagentIndex(model, ev.childSessionId) : -1;
        if (idx < 0) break;
        model.setProperty(idx, "toolStatus", ev.isError === true ? "failed" : "completed");
        // 终态摘要作末步（下钻卡最后一行即子 agent 最终回传，isError 时是错误面）
        appendSubStep(model, idx, { turn: ev.turns, tools: [], text: ev.summary || "", final: true });
        // 配对 task 工具行整表同步（pairSteps 终态快照：工具行展开泳道的下钻数据源；
        // 整表替换、latest-wins）
        const subRow = model.get(idx);
        let pm = {};
        try { pm = JSON.parse(subRow.metaJson || "{}"); } catch (e3) { pm = {}; }
        const pairId = pm.pairToolCallId;
        if (pairId !== undefined) {
            const pi = toolIndex(model, pairId);
            if (pi >= 0) {
                const tr = model.get(pi);
                let tm = {};
                try { tm = JSON.parse(tr.metaJson || "{}"); } catch (e4) { tm = {}; }
                tm.pairSteps = JSON.parse(subRow.childrenJson || "[]");
                model.setProperty(pi, "metaJson", JSON.stringify(tm));
            }
        }
        break;
    }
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
    case "custom": {
        // P3-H todo 卡快照恢复（readTodos 同源数据）：JSONL custom entry
        //（customType:"todo"，data:{items}）→ 独立 todo 行 upsert；回放按落盘序
        // 逐条覆盖 = latest-wins，与业务 writeTodos 整表替换同构。resume 后清单由此
        // 重建（实时路径的工具事件不落盘，快照无 todo_write 行）。
        if (ev.customType !== "todo") break;
        const items = ev.data && Array.isArray(ev.data.items) ? ev.data.items : [];
        const tIdx = _todoRowIndex(model);
        const payload = JSON.stringify(items); // 裸数组：与 TodoCard.itemsJson 契约同形
        if (tIdx >= 0)
            model.setProperty(tIdx, "childrenJson", payload);
        else
            model.append(makeRow("todo", {
                rowId: "todo:latest", text: "", childrenJson: payload,
                turnId: lastTurnId(model)
            }));
        break;
    }
    default:
        break;
    }
}

// todo 行定位（快照恢复 upsert 键；恒单行——整表替换不追加）
function _todoRowIndex(model) {
    for (let i = model.count - 1; i >= 0; i--) {
        const r = model.get(i);
        if (r.kind === "todo" && r.rowId === "todo:latest") return i;
    }
    return -1;
}

// v3 message.content → 纯文本（string 直取；块数组取 text 块按序拼接，
// 与业务 session.messageTextOf 同语义）
function _contentText(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const texts = [];
    for (let i = 0; i < content.length; i++) {
        const b = content[i];
        if (b !== null && typeof b === "object" && b.type === "text")
            texts.push(String(b.text || ""));
    }
    return texts.join("\n");
}

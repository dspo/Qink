.pragma library

// mock 会话时间线：lab 四场景（tour/stream/stress/long）的 Pi 事件词汇重放脚本。
// 由 ThinkingPort 的 mock 后端按 {at, ev} 墙钟时间线发行，40ms 合帧在 port 侧。
// 相对 lab 实验台的两处增补：agent_start/agent_end 包络（busy 簿记）、
// tour 首条 user 事件带 quotesJson（userQuoted 行 + recap chips 槽的验收路径）。

function timeline(scenario) {
    const out = [];
    let t = 0;
    const push = (ev, gap) => { t += (gap === undefined ? 24 : gap); ev.at = t; out.push({ at: t, ev: ev }); };
    const drip = (text, chunk, gap) => {
        for (let i = 0; i < text.length; i += chunk)
            push({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text.slice(i, i + chunk) } }, gap);
    };
    const think = (text) => {
        for (let i = 0; i < text.length; i += 5)
            push({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: text.slice(i, i + 5) } }, 18);
    };

    if (scenario === "tour") {
        push({ type: "turn_start", id: "T1", label: "渲染管线审查" }, 0);
        push({ type: "user", id: "u1", text: "帮我审查这段渲染管线，顺便画个流程图和求根公式",
            quotesJson: JSON.stringify([{ text: "flush() 与 measure() 的调用顺序决定了滚动是否抖动", comment: "出处？", source: { rowId: "a0", blockId: "a0:3", start: 0, end: 24 } }]) }, 0);
        push({ type: "message_start", id: "a1" }, 300);
        think("用户要代码审查 + 流程图 + 数学公式。先读渲染管线源码，注意流式重排与缓存策略……");
        push({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "" } }, 200);
        drip("## 渲染管线审查\n\n整体结构**清晰**，但流式路径上有两处值得注意：`flush()` 与 `measure()` 的调用顺序决定了滚动是否抖动。下面按优先级列出：\n\n1. 增量合帧窗口过短，重排频率偏高\n2. 高度缓存缺少 LRU 上限\n3. 代码块高亮与原文 fallback 之间存在状态抖动\n\n| 位置 | 现状 | 建议 |\n| --- | --- | --- |\n| flush 窗口 | 16ms | 40ms 合帧 |\n| 高度缓存 | 无上限 | LRU 4000 |\n| 高亮切换 | 双态抖动 | 单态 + 占位 |\n\n> 滚动权只能被真实用户输入夺走——程序化贴底与测高补偿都不算。\n\n", 7, 24);
        drip("```js\n// 流式合帧：只更新 tail 行，解析结果按行缓存\nconst FLUSH_MS = 40;\nfunction createFlusher(apply) {\n  let pending = \"\";\n  let timer = null;\n  return function push(delta) {\n    pending += delta;\n    if (timer !== null) return;\n    timer = setTimeout(() => {\n      const batch = pending;\n      pending = \"\";\n      timer = null;\n      apply(batch); // 单帧增量 > 600 字符判定非 live，整条不动画\n    }, FLUSH_MS);\n  };\n}\n```\n\n流程如下：\n\n", 7, 24);
        drip("```mermaid\nflowchart TD\n  A[事件到达] --> B{合帧窗口内?}\n  B -->|是| C[累积 delta]\n  C --> B\n  B -->|否| D[解析 markdown 块]\n  D --> E[只更新 tail 行]\n  E --> F{跟随权在手?}\n  F -->|是| G[程序化贴底]\n  F -->|否| H[保持阅读位置]\n```\n\n求根公式：\n\n", 7, 24);
        drip("$$\nx = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}\n$$\n\n结论：合帧窗口与滚动权状态机是流式体验的两个承重墙。\n", 7, 24);
        push({ type: "message_end" }, 100);
        push({ type: "tool_execution_start", toolCallId: "t1", name: "bash", title: "bun test src/render" }, 200);
        push({ type: "tool_execution_update", toolCallId: "t1", delta: "\u001b[32m✓\u001b[0m flush 合帧 (3 ms)\n\u001b[32m✓\u001b[0m 滚动权状态机 (1 ms)\n\u001b[33m!\u001b[0m 高度缓存 LRU 缺失\n\u001b[31m✗\u001b[0m 高亮双态抖动\n" }, 400);
        push({ type: "tool_execution_end", toolCallId: "t1", status: "failed", meta: { exitCode: 1, totalLines: 4 } }, 300);
        push({ type: "tool_execution_start", toolCallId: "t2", name: "edit", title: "src/render/flush.ts" }, 200);
        push({ type: "tool_execution_end", toolCallId: "t2", status: "completed", diffText: "--- a/src/render/flush.ts\n+++ b/src/render/flush.ts\n@@ -12,7 +12,7 @@\n const WINDOW = 16;\n-const cache = new Map();\n+const cache = new LruCache(4000);\n function flush(batch) {\n-  highlight(batch).then(render);\n+  render(highlightSync(batch));\n}\n" }, 500);
        push({ type: "tool_execution_start", toolCallId: "t3", name: "read", title: "src/render/anchor.ts" }, 200);
        push({ type: "tool_execution_end", toolCallId: "t3", status: "completed", output: "export const EPSILON_PX = 48;\nexport function canFollow(userIntent, distance) {\n  return userIntent ? distance <= EPSILON_PX : true;\n}\n" }, 400);
        push({ type: "subagent", id: "s1", name: "Explore：高度缓存方案调研", status: "completed", children: [
            { kind: "tool", text: "grep -r \"heightCache\" src/" },
            { kind: "assistant", text: "找到 3 处引用，均无上限约束；建议以 turnId 为键做 LRU。" },
            { kind: "tool", text: "read src/render/timeline.tsx:80-140" }
        ] }, 300);
        push({ type: "workflow", id: "w1", name: "渲染修复流水线", nodes: [
            { label: "解析", status: "completed" },
            { label: "合帧", status: "completed" },
            { label: "高亮", status: "running" },
            { label: "贴底", status: "pending" },
            { label: "验收", status: "pending" }
        ] }, 300);
        push({ type: "note", id: "n1", severity: "info", text: "上下文已压缩：保留最近 60 行窗口，历史冻结可回捞。" }, 200);
        push({ type: "turn_end", id: "T1" }, 0);
    } else if (scenario === "stream") {
        push({ type: "turn_start", id: "T1", label: "流式长文" }, 0);
        push({ type: "user", id: "u1", text: "慢慢写一篇流式长文，我要观察滚动与重排" }, 0);
        push({ type: "message_start", id: "a1" }, 200);
        const para = "流式渲染的本质是**增量布局**：每一次 delta 都只应触碰 tail 行的文本与高度，其余行的几何必须保持不变。Qt Quick 的 ListView 以 implicitHeight 驱动滚动范围，因此高度变化天然会推动 contentHeight；跟随权状态机要做的，是在内容生长时决定「贴底」还是「原地」。所谓贴底，不是每帧调用 positionViewAtEnd，而是在确认跟随权在手时，把新增高度换算成 contentY 的补偿。用户的一次真实滚轮、一次拖拽，才是夺走跟随权的唯一合法来源；程序化贴底、测高补偿、delegate 复用回收，都不具备这个资格。离底超过 48 像素，「回到底部」按钮浮现；点它，跟随权归还，视图平滑吸底。这段文字会持续生长，用来观察合帧窗口、重排频率与滚动补偿三者是否协调。中日韩混排 English words 与标点，检验断行与字距。";
        for (let round = 0; round < 4; round++) {
            drip(para + "\n\n", 3, 24);
            if (round === 1) drip("```python\ndef anchor(following, distance, user_intent):\n    if user_intent:\n        return distance <= 48\n    return following  # 程序化移动不夺权\n```\n\n", 5, 24);
        }
        push({ type: "message_end" }, 100);
        push({ type: "turn_end", id: "T1" }, 0);
    } else if (scenario === "stress") {
        for (let i = 0; i < 60; i++) {
            push({ type: "turn_start", id: "T" + i, label: "第 " + i + " 轮" }, 0);
            push({ type: "user", id: "u" + i, text: "第 " + i + " 轮：检查模块 " + i + " 的边界条件" }, 0);
            push({ type: "message_start", id: "a" + i }, 0);
            push({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "模块 " + i + " 的边界条件已检查：空输入、单元素、满缓存三种路径均覆盖。\n\n```js\nconst edge" + i + " = (n) => n <= 1 ? base(n) : recurse(n - 1);\n```\n" } }, 0);
            push({ type: "message_end" }, 0);
            push({ type: "tool_execution_start", toolCallId: "t" + i, name: "bash", title: "test module " + i }, 0);
            push({ type: "tool_execution_end", toolCallId: "t" + i, status: i % 7 === 0 ? "failed" : "completed", output: "pass " + (i * 3) + " / fail " + (i % 7 === 0 ? 1 : 0) + "\n" }, 0);
            push({ type: "turn_end", id: "T" + i }, 0);
        }
    } else if (scenario === "long") {
        push({ type: "turn_start", id: "T1", label: "超长压测" }, 0);
        push({ type: "user", id: "u1", text: "给我一份超长代码与长文，压测单行高度" }, 0);
        push({ type: "message_start", id: "a1" }, 100);
        let code = "```cpp\n";
        for (let i = 0; i < 250; i++)
            code += "auto line" + i + "(int n) -> std::expected<int, Error> { if (n < 0) return std::unexpected(Error::range); return n * " + i + " }\n";
        code += "```\n\n";
        let prose = "";
        for (let i = 0; i < 30; i++)
            prose += "第 " + i + " 段：长文档用于检验单条消息内部的块拆分与高度测量。每一段都足够长，能够触发换行与多行布局，从而让 delegate 复用池在快速滚动时会回收这些重型 delegate，重新挂载时必须依靠缓存的解析结果避免重复解析 markdown 与重复着色代码块。中日韩混排与 English prose 交替出现，检验字体回退与断行策略在不同书写系统下的一致性。\n\n";
        push({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: prose + code } }, 0);
        push({ type: "message_end" }, 0);
        push({ type: "turn_end", id: "T1" }, 0);
    } else if (scenario === "wave3h") {
        // P3-H 验收场景：todo 卡三态 + task 工具行配对 + 子会话下钻事件流（业务
        // 事件词汇：todo_write 的 details 面以 meta.todos 承载 mock；子会话
        // start/progress/end 携 childSessionId 聚合）
        push({ type: "turn_start", id: "T1", label: "P3-H 验收" }, 0);
        push({ type: "user", id: "u1", text: "调研高度缓存方案，把计划列成清单，并派子代理核对引用点" }, 0);
        push({ type: "message_start", id: "a1" }, 200);
        drip("先建清单，再派子代理核对 `heightCache` 的引用点，最后汇总结论。\n\n", 6, 20);
        push({ type: "message_end" }, 100);
        push({ type: "tool_execution_start", toolCallId: "tw1", name: "todo_write", title: "更新任务清单" }, 200);
        push({ type: "tool_execution_end", toolCallId: "tw1", status: "completed", meta: { todos: [
            { content: "列出渲染管线审查要点", status: "completed" },
            { content: "核对 heightCache 引用点（子代理）", status: "in_progress", activeForm: "正在核对 heightCache 引用点" },
            { content: "汇总缓存策略建议", status: "pending" }
        ] } }, 300);
        push({ type: "tool_execution_start", toolCallId: "tk1", name: "task", title: "委派：核对 heightCache 引用点" }, 200);
        push({ type: "subagent_start", childSessionId: "child-1", subagentType: "explore",
            promptChars: 96, promptExcerpt: "在 src/render 下核对 heightCache 的全部引用点，评估无上限 Map 的风险" }, 200);
        push({ type: "subagent_progress", childSessionId: "child-1", turn: 1,
            tools: ["grep"], textChars: 0, textExcerpt: "" }, 300);
        push({ type: "subagent_progress", childSessionId: "child-1", turn: 2,
            tools: ["read"], textChars: 84,
            textExcerpt: "找到 3 处引用，均无上限约束；flush 路径每次插入不淘汰，长会话内存线性增长。" }, 300);
        push({ type: "subagent_end", childSessionId: "child-1", subagentType: "explore",
            turns: 2, isError: false, usage: { inputTokens: 1200, outputTokens: 210 },
            summary: "3 处引用均无上限；建议以 turnId 为键做 LRU（4000 上限），flush 路径插入时惰性淘汰。" }, 400);
        push({ type: "tool_execution_end", toolCallId: "tk1", status: "completed",
            output: "3 处引用均无上限；建议以 turnId 为键做 LRU（4000 上限）。" }, 200);
        push({ type: "turn_end", id: "T1" }, 0);
    }
    return out;
}

// 回放快照（接线篇 §6：JSONL entries → 归约器同一 reduce 路径重放）。
// mock 侧把时间线去掉 at 直接作为 entries 输出。todo-restore 特例：模拟 resume 后
// 的 JSONL 快照（消息行 + todo custom entry），覆盖 P3-H todo 卡的快照恢复路径。
function entries(scenario) {
    if (scenario === "todo-restore") {
        return [
            { type: "turn_start", id: "T1", label: "恢复的会话", at: 0 },
            { type: "user", id: "u1", text: "调研高度缓存方案，把计划列成清单", at: 0 },
            { type: "message", role: "assistant", rowSeq: 3, text: "已把调研计划整理为任务清单。", at: 0 },
            { type: "custom", customType: "todo", rowSeq: 4, data: { items: [
                { content: "列出渲染管线审查要点", status: "completed" },
                { content: "核对 heightCache 引用点（子代理）", status: "in_progress", activeForm: "正在核对 heightCache 引用点" },
                { content: "汇总缓存策略建议", status: "pending" }
            ] }, at: 0 }
        ]
    }
    const tl = timeline(scenario);
    const out = [];
    for (let i = 0; i < tl.length; i++)
        out.push(tl[i].ev);
    return out;
}

// 手动发消息（sendUser）后的 canned 应答轮：证明 composer→port→转录链路活通。
function replyTurn(text) {
    const out = [];
    let t = 0;
    const push = (ev, gap) => { t += (gap === undefined ? 24 : gap); ev.at = t; out.push({ at: t, ev: ev }); };
    const drip = (body, chunk, gap) => {
        for (let i = 0; i < body.length; i += chunk)
            push({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: body.slice(i, i + chunk) } }, gap);
    };
    push({ type: "message_start", id: "r" + Date.now() }, 120);
    for (let i = 0; i < 6; i++)
        push({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "收到「" + text + "」，组织要点…" } }, 18);
    drip("已收到你的消息（mock 应答）：" + text + "\n\nP1 阶段这是 mock 后端的固定回声；总装后由真后端接手。", 6, 24);
    push({ type: "message_end" }, 100);
    return out;
}

// SuggestSources.js — suggest 触发形状 + 模糊排序内核 + mock 源（bench 回退用）。
// 接口契约（生产同形）：每个触发符一个源对象，源自持「触发形状」与数据；
// widget 只负责锚定/高度帽/键盘/防闪空。形状分支（参考实现决策 #1）：
// `/` 的命令领地与参数领地在同一源内按 query 形状分支——双源会导致任一源
// pending 时弹层每键闪空（参考实现 composer-editor 注记）。
//
// 生产模式（ThinkingPort.mockMode=false）下数据来自真后端
// （requestCommands→commandsReady / requestFiles→filesReady），经本文件
// commandItemsFrom / fileItemsFrom 走同一模糊排序内核；mock 表仅 bench 使用。
.pragma library

// 匹配高亮：默认实验深色 info；生产 SuggestTriggers 以 Theme.info 调 init 现取
var _hlOpen = "<font color=\"#7ea8ff\"><b>"
var _hlClose = "</b></font>"

/** 生产入口：高亮色随主题（Theme.info 等）注入，供 richLabel 现取 */
function init(highlightColor) {
    _hlOpen = "<font color=\"" + highlightColor + "\"><b>"
    _hlClose = "</b></font>"
}

function escapeHtml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

/** ranges: 合并后的 [start,end) 升序对 → StyledText 富串 */
function richLabel(label, ranges) {
    if (!ranges || ranges.length === 0) return escapeHtml(label)
    let out = ""
    let pos = 0
    for (let i = 0; i < ranges.length; i++) {
        const s = ranges[i][0]
        const e = ranges[i][1]
        out += escapeHtml(label.slice(pos, s)) + _hlOpen + escapeHtml(label.slice(s, e)) + _hlClose
        pos = e
    }
    return out + escapeHtml(label.slice(pos))
}

/**
 * 子序列模糊 + 前缀加权（对齐 CM autocomplete 内核的 boost 方向）：
 * 词首 +6、连续 +5、逐字 +8、整串前缀 +42、长名轻微降权。命中返回
 * {score, ranges}，失配返回 null。
 */
function fuzzy(text, query) {
    if (!query) return { score: 0, ranges: [] }
    const t = text.toLowerCase()
    const q = query.toLowerCase()
    let ti = 0
    let prev = -2
    let score = 0
    const idx = []
    for (let qi = 0; qi < q.length; qi++) {
        let found = (q[qi] === t[ti]) ? ti : t.indexOf(q[qi], ti)
        if (found < 0) return null
        idx.push(found)
        score += 8
        if (found === prev + 1) score += 5
        if (found === 0 || /[^a-z0-9]/.test(t[found - 1])) score += 6
        prev = found
        ti = found + 1
    }
    if (t.startsWith(q)) score += 42
    score -= Math.floor(text.length / 8)
    const ranges = []
    let s = idx[0]
    let e = idx[0] + 1
    for (let i = 1; i < idx.length; i++) {
        if (idx[i] === e) { e++ } else { ranges.push([s, e]); s = idx[i]; e = idx[i] + 1 }
    }
    ranges.push([s, e])
    return { score: score, ranges: ranges }
}

// ---- 命令源底表：宿主本地五条（slash 语义）+ 会话广告若干（prompt 类）----
const COMMANDS = [
    { label: "model", detail: "切换会话模型（provider/id）", icon: "\u25C6", local: true },
    { label: "thinking", detail: "循环 thinking 档位（off…max）", icon: "\u25C6", local: true },
    { label: "compact", detail: "压缩当前会话上下文", icon: "\u25C6", local: true },
    { label: "quit", detail: "关闭本 sheet", icon: "\u25C6", local: true },
    { label: "rename", detail: "重命名当前会话", icon: "\u25C6", local: true },
    { label: "review", detail: "对当前 diff 做一次代码评审", icon: "\u25C7", local: false },
    { label: "explain", detail: "解释选中的报错或概念", icon: "\u25C7", local: false },
    { label: "todos", detail: "列出并勾画本会话的任务", icon: "\u25C7", local: false },
    { label: "export", detail: "导出会话为 Markdown 文件", icon: "\u25C7", local: false },
    { label: "vim", detail: "切换 vim 键位模式", icon: "\u25C7", local: false },
]

/** 命令领地候选（通用形，真源合并表同走此入口）。apply：接受后保留
 * `/name ` 进入参数领地（连续补全的关键） */
function commandItemsFrom(table, query) {
    const list = []
    for (let i = 0; i < table.length; i++) {
        const c = table[i]
        const m = fuzzy(c.label, query)
        if (!m) continue
        list.push({
            label: c.label, detail: c.detail, icon: c.icon,
            kind: c.local ? "local" : "prompt", seq: i,
            ranges: m.ranges, rich: richLabel(c.label, m.ranges), score: m.score,
            // 接受替换 [斜杠位, 光标) → 必须自带斜杠；尾空格进参数领地
            apply: (label) => "/" + label + " ",
        })
    }
    // QV4 的 sort 不稳定：同分保序必须显式给 tie-break（seq=注册表序，本地五条在前）
    list.sort((a, b) => b.score - a.score || a.seq - b.seq)
    return list
}

function commandItems(query) {
    return commandItemsFrom(COMMANDS, query)
}

// ---- 参数领地：/model 的 provider/id 目录、/thinking 的档位梯（mock）----
const PROVIDERS = [
    { label: "anthropic/claude-opus-4-6", detail: "Anthropic · 旗舰推理" },
    { label: "anthropic/claude-sonnet-4-6", detail: "Anthropic · 均衡" },
    { label: "openai/gpt-5.3", detail: "OpenAI · 旗舰" },
    { label: "zhipu/glm-5.3", detail: "Zhipu · 旗舰" },
    { label: "zhipu/glm-5.3-air", detail: "Zhipu · 轻量" },
    { label: "deepseek/deepseek-v4", detail: "DeepSeek · 推理" },
    { label: "moonshot/kimi-k3", detail: "Moonshot · 长上下文" },
]

const THINKING_LADDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

function simpleItems(table, query, icon) {
    const list = []
    for (let i = 0; i < table.length; i++) {
        const row = table[i]
        const m = fuzzy(row.label, query)
        if (!m) continue
        list.push({
            label: row.label, detail: row.detail, icon: icon, kind: "argument", seq: i,
            ranges: m.ranges, rich: richLabel(row.label, m.ranges), score: m.score,
        })
    }
    list.sort((a, b) => b.score - a.score || a.seq - b.seq)
    return list
}

/** 参数领地分支：query 含空格 → 首词是命令名，余下是参数查询 */
function argumentItems(query) {
    const space = query.indexOf(" ")
    if (space < 0) return null // 仍是命令领地（不该到这，防御返回空）
    const cmd = query.slice(0, space)
    const argq = query.slice(space + 1)
    if (cmd === "model") return simpleItems(PROVIDERS, argq, "\u25C8")
    if (cmd === "thinking") {
        const rows = THINKING_LADDER.map((l) => ({ label: l, detail: "thinking 档位" }))
        return simpleItems(rows, argq, "\u25C8")
    }
    return []
}

// ---- 文件源：mock workspace 树（≈200 条，虚拟化验收用）----
const NAMED = [
    "src/session/composer-editor.ts", "src/session/slash.ts", "src/session/thinking-port.ts",
    "src/ui/app.tsx", "src/ui/composer.tsx", "src/store/sessions.ts", "src/store/settings.ts",
    "lab/suggest/SuggestWidget.qml", "lab/suggest/SuggestLab.qml", "lab/suggest/SuggestSources.js",
    "lab/Theme.qml", "lab/Composer.qml", "docs/pi-harness-frontend.md", "docs/suggest-widget.md",
    "docs/thinking-sheet-ui.md", "package.json", "AGENTS.md", "README.md",
]
const FILE_DIRS = [
    "src/core", "src/bridge", "src/render", "src/tools", "src/i18n", "src/icons",
    "lab/math", "lab/annotate", "lab/hl", "lab/mermaid", "tests/session", "tests/ui",
    "script", "contracts", "resources/theme",
]
const FILE_LEAVES = [
    "index.ts", "store.ts", "types.ts", "render.ts", "state.ts", "util.ts", "main.ts",
    "test.ts", "view.ts", "model.ts", "port.ts", "link.ts", "cache.ts", "theme.ts",
    "panel.ts", "card.ts",
]

function buildFiles() {
    const out = NAMED.slice()
    for (let d = 0; d < FILE_DIRS.length; d++)
        for (let i = 0; i < FILE_LEAVES.length; i++)
            out.push(FILE_DIRS[d] + "/" + FILE_LEAVES[i])
    out.sort()
    return out
}
const FILES = buildFiles()

/** 文件源候选（通用形，真源 rows 同走此入口）：全路径模糊（子序列跨目录段
 * 命中），rows = [{label, detail}]，cap 限行数（≤200 虚拟化预算） */
function fileItemsFrom(rows, query, cap) {
    const limit = cap || 200
    const list = []
    for (let i = 0; i < rows.length && list.length < limit; i++) {
        const f = rows[i]
        const m = fuzzy(f.label, query)
        if (!m) continue
        list.push({
            label: f.label,
            detail: f.detail,
            icon: "\u25AA", kind: "file",
            ranges: m.ranges, rich: richLabel(f.label, m.ranges), score: m.score,
        })
    }
    // 同分按字母序 tie-break（QV4 sort 不稳定，比较器必须全序）
    list.sort((a, b) => b.score - a.score
        || (a.label === b.label ? 0 : (a.label < b.label ? -1 : 1)))
    return list
}

/** 文件源候选（mock 表）：全路径模糊，detail 给种类 */
function fileItems(query, limit) {
    const rows = []
    for (let i = 0; i < FILES.length && rows.length < (limit || 200); i++) {
        const f = FILES[i]
        rows.push({ label: f, detail: f.includes(".") ? "文件" : "目录" })
    }
    return fileItemsFrom(rows, query, limit)
}

// ---- 触发形状（match(before) → {tokenStart, query} | null）----

/**
 * `/`：行首（或换行后）的斜杠词；空格后进参数领地（同一源内部分支）。
 * replaceFrom 分领地：命令领地替换整段含斜杠（apply 自带 "/name "）；
 * 参数领地只替换参数词（保留 "/cmd " 前缀）——参考实现连续补全的关键。
 */
function matchSlash(before) {
    const re = /(^|\n)\/([A-Za-z0-9_\-]*)([ \t]([^\n]*))?$/
    const m = re.exec(before)
    if (!m) return null
    const base = m.index + m[1].length
    if (m[3] !== undefined) {
        return {
            tokenStart: base,
            query: m[2] + m[3],
            replaceFrom: base + 1 + m[2].length + 1, // 参数词首（跳过 "/cmd "）
        }
    }
    return { tokenStart: base, query: m[2], replaceFrom: base }
}

/** `@`：空白后的 @ 词（含路径字符）；`#` 位注册表预留同构 */
function matchFile(before) {
    const re = /(^|\s)@([\w.\-\/]*)$/
    const m = re.exec(before)
    if (!m) return null
    return { tokenStart: m.index + m[1].length, query: m[2] }
}

.pragma library

// P1 词法着色器（lab 词法器移植）：索引式扫描 → 彩色 span HTML（Text.RichText 消费）。
// 生产路线是 P2 的 tree-sitter（MIT）；本文件只到 P1 交接。
// profiler 根因修正之四：结果 HTML 按 (code hash, lang, theme) 缓存——
// 流式期间尾块反复 set 文本，只有内容真变才重着色；主题切换以调色板主色入键。
// 不做逐字符 slice（避免 O(n²)）。

const CONFIG = {
    js: {
        line: "//", block: ["/*", "*/"],
        keywords: ["const", "let", "var", "function", "return", "if", "else", "for", "while", "class", "new", "import", "export", "from", "default", "async", "await", "try", "catch", "throw", "typeof", "instanceof", "this", "null", "undefined", "true", "false", "of", "in", "switch", "case", "break", "continue", "extends", "super", "yield", "delete", "void", "static", "get", "set"]
    },
    python: {
        line: "#", block: null,
        keywords: ["def", "return", "if", "elif", "else", "for", "while", "class", "import", "from", "as", "with", "try", "except", "finally", "raise", "lambda", "yield", "pass", "break", "continue", "and", "or", "not", "in", "is", "None", "True", "False", "self", "async", "await", "global", "nonlocal", "assert", "del", "print"]
    },
    cpp: {
        line: "//", block: ["/*", "*/"],
        keywords: ["auto", "const", "constexpr", "static", "struct", "class", "template", "typename", "namespace", "using", "return", "if", "else", "for", "while", "switch", "case", "break", "continue", "new", "delete", "nullptr", "true", "false", "public", "private", "protected", "virtual", "override", "final", "include", "define", "pragma", "int", "float", "double", "char", "bool", "void", "unsigned", "signed", "long", "short", "std", "string", "vector", "map", "expected", "optional", "concept", "requires", "co_await", "co_return", "noexcept", "explicit", "inline", "enum", "union", "typedef", "sizeof", "throw", "try", "catch"]
    },
    bash: {
        line: "#", block: null,
        keywords: ["if", "then", "else", "elif", "fi", "for", "while", "do", "done", "case", "esac", "function", "return", "exit", "echo", "cd", "ls", "grep", "find", "cat", "sed", "awk", "export", "source", "local", "readonly", "set", "unset", "shift", "in", "select", "until", "time", "eval", "exec", "trap", "wait"]
    },
    json: { line: null, block: null, keywords: ["true", "false", "null"] }
};
CONFIG.ts = CONFIG.js;
CONFIG.sh = CONFIG.bash;
CONFIG.zsh = CONFIG.bash;
CONFIG.c = CONFIG.cpp;
CONFIG.h = CONFIG.cpp;

// FNV-1a：缓存键足够，且对长代码块线性
function hashOf(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = (h * 0x01000193) >>> 0;
    }
    return h.toString(16);
}

function escapeHtml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// RichText 会折叠 HTML 空白：代码缩进与换行必须显式实体化。
function esc(s) {
    return escapeHtml(s).replace(/\t/g, "    ").replace(/ /g, "&nbsp;").replace(/\n/g, "<br/>");
}

function isWordChar(c) {
    return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_" || c === "$";
}

function lex(code, lang, palette) {
    const cfg = CONFIG[lang] || null;
    if (!cfg)
        return esc(code);
    const kw = new Set(cfg.keywords);
    const n = code.length;
    let out = "";
    let i = 0;
    const push = (cls, text) => {
        out += '<span style="color:' + palette[cls] + '">' + esc(text) + "</span>";
    };
    while (i < n) {
        const ch = code[i];
        if (cfg.line && code.startsWith(cfg.line, i)) {
            let end = code.indexOf("\n", i);
            if (end === -1)
                end = n;
            push("comment", code.slice(i, end));
            i = end;
            continue;
        }
        if (cfg.block && code.startsWith(cfg.block[0], i)) {
            let end = code.indexOf(cfg.block[1], i + cfg.block[0].length);
            end = end === -1 ? n : end + cfg.block[1].length;
            push("comment", code.slice(i, end));
            i = end;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            let j = i + 1;
            while (j < n && code[j] !== ch) {
                if (code[j] === "\\")
                    j++;
                j++;
            }
            j = Math.min(j + 1, n);
            push("string", code.slice(i, j));
            i = j;
            continue;
        }
        if (ch >= "0" && ch <= "9" && (i === 0 || !isWordChar(code[i - 1]))) {
            let j = i + 1;
            while (j < n && /[0-9a-fA-FxX._]/.test(code[j]))
                j++;
            push("number", code.slice(i, j));
            i = j;
            continue;
        }
        if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$") {
            let j = i + 1;
            while (j < n && isWordChar(code[j]))
                j++;
            const word = code.slice(i, j);
            let k = j;
            while (k < n && (code[k] === " " || code[k] === "\t"))
                k++;
            if (kw.has(word))
                push("keyword", word);
            else if (k < n && code[k] === "(")
                push("func", word);
            else
                out += esc(word);
            i = j;
            continue;
        }
        out += esc(ch);
        i++;
    }
    return out;
}

// (hash, lang, theme) 缓存：themeKey 取调色板任一稳定色字符串。
// 上限 256 条（超了整体清空——LRU 精细化留给 P2 tree-sitter 路线）。
const CACHE_LIMIT = 256;
const cache = new Map();

function highlight(code, lang, palette, themeKey) {
    const key = hashOf(code) + "|" + lang + "|" + themeKey;
    if (cache.has(key))
        return cache.get(key);
    const html = lex(code, lang, palette);
    if (cache.size >= CACHE_LIMIT)
        cache.clear();
    cache.set(key, html);
    return html;
}

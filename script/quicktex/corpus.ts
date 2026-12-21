/**
 * QuickTeX 差分金测语料：确定性收集 TeX 用例（固定顺序、固定种子，不读环境、
 * 不读时间）。六个来源：
 *   1. 上游 screenshotter 语料（tests/fixtures/quicktex/ss_data.yaml，KaTeX v0.19.1）
 *   2. 项目台架 QML 里的公式（MathShots / FixBShots / MathVisualShots / Render2Shots）
 *   3. 精选 LLM 常用公式（~150 条，含预期报错项）
 *   4. 上游注册表全名单扫描（functions / macros / symbols / environments）
 *   5. 种子模糊（mulberry32，seed 20261221）：随机 token 串 + 有效式变异
 *   6. 鲁棒性：不平衡括号、自递归宏、深嵌套（上限 1000，JS 栈行为不属契约）
 *
 * 用法：bun script/quicktex/gen-golden.ts 消费 buildCorpus()；本文件不直接运行。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

export interface Case {
  source: string;
  tex: string;
  display: boolean;
}

function makeCase(source: string, tex: string, display = false): Case {
  return { source, tex, display };
}

// ---- 上游注册表（import 即最终状态；与 gen-tables.ts 同一事实源）----

interface StringMap {
  [key: string]: unknown;
}

const katexSrc = join(repoRoot, "pi-app/node_modules/katex/src");
const functions = (
  (await import(pathToFileURL(join(katexSrc, "functions.ts")).href)) as {
    default: StringMap;
  }
).default;
const macros = (
  (await import(pathToFileURL(join(katexSrc, "macros.ts")).href)) as {
    default: StringMap;
  }
).default;
const symbols = (
  (await import(pathToFileURL(join(katexSrc, "symbols.ts")).href)) as {
    default: { math: StringMap; text: StringMap };
  }
).default;
const environments = (
  (await import(pathToFileURL(join(katexSrc, "environments.ts")).href)) as {
    default: StringMap;
  }
).default;

// ---- 1. 上游 screenshotter 语料 ----

/**
 * 解析 ss_data.yaml 的受限形状：顶层 `Name:` 后跟同行标量，或缩进 mapping
 * （`tex:` 同行标量或 `tex: |` 块标量、可选 `display: 1`；其余键跳过）。
 * 只支持本文件实际用到的语法：单引号标量、`|` 块标量，无锚点/多文档/注释尾随。
 */
export function parseSsData(text: string): Case[] {
  const cases: Case[] = [];
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    i += 1;
    if (line === "" || line.startsWith("#")) continue;
    const top = /^([^ \t#][^:]*):(.*)$/.exec(line);
    if (!top) continue; // 不认识的顶层行（理论不存在）跳过
    const name = top[1].trim();
    const rest = top[2];
    if (rest.trim() === "|") {
      // 顶层 `Name: |`：块标量直接挂在键下（如 AccentsText / Arrays）
      const block = readBlockScalar(lines, i, 0);
      i = block.next;
      cases.push(makeCase("screenshotter", block.value));
      continue;
    }
    if (rest.trim() !== "") {
      cases.push(makeCase("screenshotter", unquoteYamlScalar(rest.trim())));
      continue;
    }
    // 缩进块：要么是 mapping（tex/display/pre/post/styles/nolatex），要么是
    // 跨行 plain 标量（如 ColorImplicit），换行按 YAML 折叠规则并成空格。
    let tex: string | undefined;
    let display = false;
    const plain: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (cur === "") {
        i += 1;
        continue;
      }
      if (!/^[ \t]/.test(cur)) break; // 下一个顶层键
      const map = /^([ \t]+)(tex|pre|post|display|styles|nolatex):(?:[ \t]*(.*))?$/.exec(cur);
      if (!map) {
        plain.push(cur.trim());
        i += 1;
        continue;
      }
      if (plain.length > 0) {
        // plain 标量先收尾（理论上不会与 mapping 混排）
        tex = plain.join(" ");
        plain.length = 0;
      }
      const key = map[2].trim();
      let value = (map[3] ?? "").trim();
      let isBlock = false;
      if (value === "|") {
        isBlock = true;
        const block = readBlockScalar(lines, i + 1, map[1].length);
        i = block.next;
        value = block.value;
      }
      if (key === "tex") tex = isBlock ? value : unquoteYamlScalar(value);
      else if (key === "display") display = value !== "" && value !== "0" && value !== "false";
      if (!isBlock) i += 1; // 块标量路径已推进到下一条，同行标量在此推进
    }
    if (tex === undefined && plain.length > 0) tex = plain.join(" ");
    if (tex === undefined) {
      throw new Error(`ss_data.yaml 条目 ${name} 缺 tex`);
    }
    cases.push(makeCase("screenshotter", tex, display));
  }
  return cases;
}

/** 单引号 YAML 标量：'' → '；其余原样。 */
function unquoteYamlScalar(value: string): string {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

/** 读 `|` 块标量：内容缩进以首个非空行为准（须深于 keyIndent），末尾空行丢弃。 */
function readBlockScalar(
  lines: string[],
  start: number,
  keyIndent: number,
): { value: string; next: number } {
  const body: string[] = [];
  let blockIndent = -1;
  let i = start;
  while (i < lines.length) {
    const bl = lines[i];
    if (bl.trim() === "") {
      body.push("");
      i += 1;
      continue;
    }
    const ind = bl.match(/^[ \t]*/)![0].length;
    if (ind <= keyIndent) break;
    if (blockIndent < 0) blockIndent = ind;
    body.push(bl.length >= blockIndent ? bl.slice(blockIndent) : bl.trimStart());
    i += 1;
  }
  while (body.length > 0 && body[body.length - 1] === "") body.pop();
  return { value: body.join("\n"), next: i };
}

// ---- 2. 项目台架 QML 里的公式 ----

/** 极简 QML 字符串字面量扫描：跳过行注释与块注释，解出双引号字面量。 */
function scanQmlStrings(text: string): { value: string; before: string; offset: number }[] {
  const out: { value: string; before: string; offset: number }[] = [];
  let lineStart = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n") {
      i += 1;
      lineStart = i;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (ch !== '"') {
      i += 1;
      continue;
    }
    // 字面量：读原始内容并解码转义；before 为引号前的同行文本（赋值点上下文）
    const quoteStart = i;
    let raw = "";
    i += 1;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\" && i + 1 < text.length) {
        raw += text[i] + text[i + 1];
        i += 2;
        continue;
      }
      raw += text[i];
      i += 1;
    }
    i += 1;
    const value = raw.replace(/\\(.)/g, (m, esc: string) => {
      if (esc === "n") return "\n";
      if (esc === "t") return "\t";
      if (esc === "r") return "\r";
      if (esc === '"' || esc === "'" || esc === "\\" || esc === "/") return esc;
      return m; // 未认识的转义原样保留
    });
    out.push({ value, before: text.slice(lineStart, quoteStart), offset: quoteStart });
  }
  return out;
}

function looksLikeTex(text: string): boolean {
  return /[\\^_]|[{]/.test(text);
}

/** cases 数组字面量区域：`cases: [` 起到配对 `]` 止（串内括号不参与配对）。 */
function casesArrayRange(text: string): { start: number; end: number } | undefined {
  const marker = text.indexOf("cases:");
  if (marker < 0) return undefined;
  const open = text.indexOf("[", marker);
  if (open < 0) return undefined;
  let i = open + 1;
  let depth = 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i += 1;
        i += 1;
      }
    } else if (ch === "[") depth += 1;
    else if (ch === "]") depth -= 1;
    i += 1;
  }
  return { start: open, end: i };
}

/** 从台架 QML 提取数学串：tex 赋值点直取；正文扫 $…$ 与 data-tex="…"。 */
function qmlCases(
  relPath: string,
  source: string,
  mode: "cases-array" | "tex-and-spans",
): Case[] {
  const text = readFileSync(join(repoRoot, relPath), "utf8");
  const range = mode === "cases-array" ? casesArrayRange(text) : undefined;
  const cases: Case[] = [];
  for (const { value, before, offset } of scanQmlStrings(text)) {
    if (mode === "cases-array") {
      // 只取 cases 数组内的元素，避免把日志串、路径串误当公式
      if (range && offset > range.start && offset < range.end && looksLikeTex(value)) {
        cases.push(makeCase(source, value));
      }
      continue;
    }
    if (/tex:\s*$|\.tex\s*=\s*$/.test(before.trimEnd())) {
      cases.push(makeCase(source, value));
      continue;
    }
    // $$…$$（display）与 $…$（行内）：只收纯 ASCII 的数学片段，
    // 避免把「$5 与 $10」这类货币字面量误当公式
    const spans = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;
    for (const m of value.matchAll(spans)) {
      const tex = (m[1] ?? m[2] ?? "").trim();
      if (/^[\x20-\x7e]+$/.test(tex)) {
        cases.push(makeCase(source, tex, m[1] !== undefined));
      }
    }
    for (const m of value.matchAll(/data-tex="([^"]*)"/g)) {
      if (m[1] !== "") cases.push(makeCase(source, m[1]));
    }
  }
  return cases;
}

// ---- 3. 精选公式 ----

// LLM 在 markdown 里高频产出的公式形态（含预期报错项：\ce/\pu、\unicode、
// \svg、\vspace 等，报错输出同样进金测）。
const CURATED_INLINE: string[] = [
  // 分式与二项式
  "\\frac{a}{b}",
  "\\dfrac{a}{b}",
  "\\tfrac{a}{b}",
  "\\frac{1}{2+\\frac{3}{4}}",
  "\\frac{\\frac{a}{b}}{c}",
  "{a \\over b}",
  "{a \\atop b}",
  "\\binom{n}{k}",
  "\\dbinom{n}{k}",
  "\\tbinom{n}{k}",
  "\\genfrac{(}{)}{0pt}{}{a}{b}",
  "\\left(\\frac{a}{b}\\right]",
  // 求和/求积/积分与上下限
  "\\sum_{i=1}^{n} i^2",
  "\\prod_{k=0}^{\\infty} a_k",
  "\\int_0^1 x^2 \\, dx",
  "\\int\\limits_0^{\\pi} \\sin x \\, dx",
  "\\sum\\nolimits_{i=1}^{n} a_i",
  "\\iint_D f(x,y) \\, dA",
  "\\iiint_V \\rho \\, dV",
  "\\oint_C \\vec{F} \\cdot d\\vec{r}",
  "\\oiint_S \\vec{B} \\cdot d\\vec{S}",
  "\\int\\!\\!\\!\\int_D f \\, dx \\, dy",
  // 导数与偏导
  "\\frac{dy}{dx}",
  "\\frac{\\partial f}{\\partial x}",
  "\\frac{\\partial^2 u}{\\partial x^2} + \\frac{\\partial^2 u}{\\partial y^2} = 0",
  "\\nabla^2 f = 0",
  "\\nabla \\times \\vec{E} = -\\frac{\\partial \\vec{B}}{\\partial t}",
  // 极限与算子
  "\\lim_{x \\to \\infty} f(x)",
  "\\lim_{n \\to \\infty} \\left(1 + \\frac{1}{n}\\right)^n",
  "\\limsup_{n \\to \\infty} a_n",
  "\\liminf_{n \\to \\infty} a_n",
  "\\max_{x \\in D} f(x)",
  "\\arg\\max_\\theta",
  "\\operatorname{sgn}(x)",
  "\\operatorname*{asin}_y x",
  // 矩阵与行列式
  "\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}",
  "\\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}",
  "\\begin{vmatrix} x & y \\\\ z & w \\end{vmatrix}",
  "\\begin{Bmatrix} a \\end{Bmatrix}",
  "\\begin{Vmatrix} a \\end{Vmatrix}",
  "\\begin{smallmatrix} a & b \\\\ c & d \\end{smallmatrix}",
  "\\begin{matrix*}[r] 1 & 2 \\\\ 3 & 4 \\end{matrix*}",
  "\\begin{pmatrix} \\frac{a}{b} & 0 \\\\ 0 & \\frac{c}{d} \\end{pmatrix}^{T}",
  "\\sum_{\\substack{0<i<m \\\\ 0<j<n}} a_{ij}",
  "\\begin{subarray}{c} a \\\\ b \\end{subarray}",
  // 分支与多行对齐
  "\\begin{cases} x^2 & x \\ge 0 \\\\ 0 & x < 0 \\end{cases}",
  "\\begin{dcases} x & x > 0 \\\\ -x & x \\le 0 \\end{dcases}",
  "\\begin{rcases} a \\\\ b \\end{rcases}",
  "\\begin{aligned} a &= 1 \\\\ b &= 2 \\end{aligned}",
  "\\begin{align} a &= b \\\\ c &= d \\end{align}",
  "\\begin{align*} x &= y \\end{align*}",
  "\\begin{gather} a \\\\ b \\end{gather}",
  "\\begin{gathered} a \\\\ b \\end{gathered}",
  "\\begin{split} a &= b \\\\ &= c \\end{split}",
  "\\begin{alignedat}{2} a &= b & c &= d \\end{alignedat}",
  "\\begin{equation} e^{i\\pi} + 1 = 0 \\end{equation}",
  "\\begin{equation*} x \\end{equation*}",
  "\\begin{array}{|c|c:c|} a & b & c \\\\ \\hline d & e & f \\end{array}",
  "\\begin{array}{cc} a & b \\\\ c & d \\end{array}",
  "\\left\\{ \\begin{array}{l} a \\\\ b \\end{array} \\right.",
  "\\begin{CD} A @>a>> B \\\\ @VbVV @AAcA \\\\ D @= E \\end{CD}",
  // 上下标记与括号
  "\\overset{\\text{def}}{=}",
  "\\underset{x>0}{\\to}",
  "\\stackrel{?}{=}",
  "\\stackrel{\\text{read}}{\\to}",
  "\\xrightarrow{\\text{next}}",
  "\\xrightarrow[\\text{to}]{}",
  "\\xleftarrow[n]{x}",
  "\\overbrace{a+b+c}^{\\text{total}}",
  "\\underbrace{a+b+c}_{\\text{sum}}",
  "\\overline{x+y}",
  "\\underline{x+y}",
  "\\lvert x \\rvert",
  "\\lVert x \\rVert",
  "\\left. \\frac{a}{b} \\right|_0^1",
  "\\left\\langle \\psi \\middle| \\phi \\right\\rangle",
  "\\left(-\\infty, +\\infty\\right)",
  "\\Bigl( \\Bigr)",
  "\\big\\{ \\big\\}",
  "\\Bigg< x \\Bigg>",
  "\\Bigl\\{ a \\Bigr\\}",
  "\\left| \\right.",
  // 定界符尺寸
  "\\bigl( x \\bigr)",
  "\\Big[ \\Big]",
  "\\bigg\\lfloor x \\bigg\\rfloor",
  "\\left( \\sum_i a_i \\right)^2",
  // 省略号与推论符号
  "\\cdots",
  "\\ldots",
  "\\vdots",
  "\\ddots",
  "\\therefore a = b",
  "\\because a = b",
  "\\begin{matrix} 1 & \\cdots & n \\\\ \\vdots & \\ddots & \\vdots \\end{matrix}",
  "\\hline",
  // 盒子与划线
  "\\boxed{x^2 + y^2 = z^2}",
  "\\boxed{\\frac{a}{b}}",
  "\\cancel{x+y}",
  "\\bcancel{x}",
  "\\xcancel{x}",
  "\\sout{deleted}",
  "\\not=",
  "\\neq",
  // 关系与常用符号
  "\\colon",
  "f\\colon \\mathbb{R} \\to \\mathbb{R}",
  "\\mid",
  "a \\mid b",
  "\\nmid",
  "\\setminus",
  "A \\setminus B",
  "\\emptyset",
  "\\varnothing",
  "\\infty",
  "\\partial",
  "\\hbar",
  "\\pm",
  "\\mp",
  "\\cdot",
  "\\times",
  "\\div",
  "\\leqslant",
  "\\geqslant",
  "\\approx",
  "\\equiv",
  "\\sim",
  "\\propto",
  "\\to",
  "\\rightarrow",
  "\\Rightarrow",
  "\\Leftrightarrow",
  "\\mapsto",
  "\\leftarrow",
  "\\iff",
  "\\implies",
  // 字体
  "\\mathcal{ABC}",
  "\\mathbb{R}^n",
  "\\boldsymbol{\\alpha + \\beta}",
  "\\mathrm{d}x",
  "\\mathbf{v}",
  "\\mathnormal{abc}",
  "\\bold{b}",
  "\\bm{b}",
  "\\frak{g}",
  "\\mathscr{L}",
  "\\Bbb{Z}",
  "\\textbf{bold}",
  "\\textit{italic}",
  "\\textrm{roman}",
  "\\textsf{sans}",
  "\\texttt{mono}",
  "\\mathchoice{D}{T}{S}{SS}",
  "\\text{中文}",
  "\\text{ with spaces }",
  "\\text{a \\emph{b} c}",
  "\\text{$x$}",
  "\\text{©}",
  "\\text{速度 $v = 5\\,$m/s}",
  "\\text{面积 25 m²}",
  // 转义字符
  "\\%",
  "\\$",
  "\\&",
  "\\_",
  "\\#",
  "\\{",
  "\\}",
  "\\text{100\\%}",
  "a\\_b",
  // 空白与间距
  "\\,",
  "\\;",
  "\\:",
  "\\!",
  "\\quad",
  "\\qquad",
  "a\\,b\\;c\\:d\\!e",
  "\\hspace{1em}",
  "\\vspace{1em}",
  "\\kern1em",
  "\\kern{1em}",
  "\\mkern3mu",
  // 重音与文本变音符
  "é",
  "e\u0301",
  "\\'e",
  "\\`a",
  "\\~n",
  "\\c{c}",
  "\\H o",
  "\\u{a}",
  "\\v{s}",
  "\\={o}",
  "\\.x",
  "\\r{a}",
  "\\'A",
  "\\hat{a}",
  "\\widehat{abc}",
  "\\tilde{n}",
  "\\widetilde{xy}",
  "\\vec{v}",
  "\\dot{x}",
  "\\ddot{y}",
  "\\breve{a}",
  "\\check{a}",
  "\\mathring{a}",
  "\\bar{x}",
  "\\hat{\\hat{x}}",
  // 撇号与上下标
  "f'",
  "f''",
  "f'''",
  "x'_1",
  "x²",
  "Mₙ",
  "xⁿ",
  "x² + yₐ",
  // 根号
  "\\sqrt{x}",
  "\\sqrt[3]{x}",
  "\\sqrt[3]{x^2 + y^2}",
  "\\sqrt{\\frac{a}{b}}",
  // 原样文本
  "\\verb|x|",
  "\\verb*| x |",
  "\\verb|x_y^z|",
  "\\verb|\\frac{a}{b}|",
  // 幻影与盒子
  "\\phantom{x}",
  "\\phantom{-}",
  "\\hphantom{abc}",
  "\\vphantom{\\frac{a}{b}}",
  "\\smash{x^2}",
  "\\smash{\\frac{a}{b}}_{\\text{low}}",
  "\\vcenter{\\hbox{x}}",
  "\\raisebox{1em}{x}",
  "\\raisebox{-0.5em}{$\\frac{a}{b}$}",
  "\\llap{x}",
  "\\rlap{x}",
  "\\mathclap{x}",
  "\\mathllap{x}",
  "\\mathrlap{x}",
  "\\mbox{mbox}",
  "\\hbox{hbox}",
  "\\mathstrut",
  "\\strut",
  // 样式切换
  "\\displaystyle \\sum_{i=1}^n",
  "\\textstyle \\sum_{i=1}^n",
  "\\scriptstyle x^2",
  "\\scriptscriptstyle x^2",
  "\\int\\limits_a^b",
  "\\sum\\limits_{i} a_i",
  // 定义类（展开能力）
  "\\newcommand{\\foo}[1]{#1^2}\\foo{x}",
  "\\def\\bar#1{[#1]}\\bar{y}",
  "\\gdef\\baz{z}\\baz",
  "\\let\\a=\\alpha \\a",
  "\\global\\def\\ga{q}\\ga",
  "\\edef\\ed{a + b}\\ed",
  "\\newcommand{\\dup}{x}\\renewcommand{\\dup}{y}\\dup",
  "\\providecommand{\\pc}{a}\\pc",
  "\\newcommand{\\withopt}[1][x]{<#1>}\\withopt[y]",
  "\\char65",
  "\\@ifnextchar{x}{y}{z}",
  "\\@firstoftwo{a}{b}",
  "\\TextOrMath{\\text{t}}{\\math{m}}",
  // 不可信 / 不在核心（捕获上游行为）
  "\\ce{H2O}",
  "\\pu{kg}",
  "\\unicode{x1F600}",
  "\\includegraphics[width=1em]{x.png}",
  "\\href{https://example.com}{x}",
  "\\url{https://example.com}",
  "\\svg{icon}",
  // 空组与杂项
  "{}",
  "x{}",
  "{{}}",
  "{a}{b}",
  " x^2 ",
  "\n\nx^2\n",
  "a\\\\",
  "\\\\",
  "\\%\\$\\&\\_\\#",
  "f(x) = \\begin{cases} \\frac{x}{y} & x \\ge 0 \\\\ 0 & \\text{otherwise} \\end{cases}",
  // 覆盖审计补漏：成功路径只在特定写法下成立的名字（display 专属的
  // 环境见 CURATED_DISPLAY 与 sweepEnvCases 的双模式扫描）
  "\\text{\\(x\\)}",
  "a\\hskip 1em b",
  "a\\mskip 3mu b",
  "a\\hskip-2ptb",
  "\\long\\def\\x{y}\\x",
  "{\\long\\gdef\\x{y}}\\x",
  "\\@char 65",
  "\\text{\\@char 65}",
  "\\@char\"41",
  "\\def\\x{\\@char 65}\\x",
  "\\def\\x{\\@hspace{1em}}\\x",
  "\\def\\x{a\\@hspace{1em}b}\\x",
  "\\def\\x{\\@hspacer{1em}{x}}\\x",
  "\\def\\x{\\egroup}\\bgroup\\x",
  "\\bra{\\phi}\\ket{\\psi}",
  "\\begin{darray}{cc} a & b \\end{darray}",
];

const CURATED_DISPLAY: string[] = [
  "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}",
  "\\int_{-\\infty}^{\\infty} e^{-x^2} \\, dx = \\sqrt{\\pi}",
  "\\begin{align} a &= b \\\\ c &= d \\end{align}",
  "\\begin{align} f(x) &= x^2 \\tag{1} \\\\ g(x) &= x^3 \\nonumber \\end{align}",
  "\\begin{gather} a \\\\ b \\end{gather}",
  "\\begin{equation} e^{i\\pi} + 1 = 0 \\end{equation}",
  // display 专属与带必选参数的环境
  "\\begin{align*} a &= b \\\\ c &= d \\end{align*}",
  "\\begin{alignat}{2} a &= b & c &= d \\end{alignat}",
  "\\begin{alignat*}{2} a &= b & c &= d \\end{alignat*}",
  "\\begin{gather*} a \\\\ b \\end{gather*}",
  "\\begin{equation*} e^{i\\pi} + 1 = 0 \\end{equation*}",
  "\\begin{darray}{cc} a & b \\\\ c & d \\end{darray}",
  "\\begin{aligned} a &= 1 \\\\ b &= 2 \\end{aligned}",
  "\\begin{gathered} a \\\\ b \\end{gathered}",
  "\\begin{split} a &= b \\\\ c &= d \\end{split}",
  "\\begin{CD} A @>a>> B \\\\ @VbVV @AAcA \\\\ C @>>> D \\end{CD}",
  "\\begin{subarray}{c} a \\\\ b \\end{subarray}",
  "\\begin{smallmatrix} a & b \\\\ c & d \\end{smallmatrix}",
  "x \\tag*{1}",
  "x \\tag{1}",
  "x \\tag*{\\text{note}}",
  "x \\label{eq:main}",
  "\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1",
  "\\begin{cases} 1 & x \\in \\mathbb{Q} \\\\ 0 & x \\notin \\mathbb{Q} \\end{cases}",
  "\\left( \\int_0^1 x^2 \\, dx \\right)^2",
];

// ---- 4. 注册表全名单扫描 ----

const FN_NAMES = Object.keys(functions);
const MACRO_NAMES = Object.keys(macros);
const MATH_SYMBOL_NAMES = Object.keys(symbols.math);
const TEXT_SYMBOL_NAMES = Object.keys(symbols.text);
const ENV_NAMES = Object.keys(environments);

function sweepFunctionCases(): Case[] {
  const cases: Case[] = [];
  for (const name of FN_NAMES) {
    cases.push(makeCase("sweep-function", name));
    cases.push(makeCase("sweep-function", `${name}{x}`));
    cases.push(makeCase("sweep-function", `${name}{x}{y}`));
    cases.push(makeCase("sweep-function", `${name}{x}{y}{z}`));
    cases.push(makeCase("sweep-function", `${name}[o]{x}`));
    cases.push(makeCase("sweep-function", `${name}{a & b \\\\ c & d}`));
    // display 对全部函数生效（\tag、环境等有 display 专属行为）
    cases.push(makeCase("sweep-function", `${name}{x}{y}`, true));
    if (nameIndex(name, FN_NAMES) % 5 === 0) {
      cases.push(makeCase("sweep-function", name, true));
    }
  }
  return cases;
}

function sweepMacroCases(): Case[] {
  const cases: Case[] = [];
  for (const name of MACRO_NAMES) {
    cases.push(makeCase("sweep-macro", name));
    cases.push(makeCase("sweep-macro", `${name}{x}`));
    cases.push(makeCase("sweep-macro", `${name}{x}{y}`));
    cases.push(makeCase("sweep-macro", `${name}{x}{y}{z}`));
    cases.push(makeCase("sweep-macro", `${name}[o]{x}`));
    cases.push(makeCase("sweep-macro", `${name}{a & b \\\\ c & d}`));
    if (nameIndex(name, MACRO_NAMES) % 5 === 0) {
      cases.push(makeCase("sweep-macro", name, true));
    }
  }
  return cases;
}

function sweepEnvCases(): Case[] {
  const cases: Case[] = [];
  const body = "a & b \\\\ c & d";
  const forms = [body, "a", `{cc} ${body}`, "{2} a &= b \\\\ c &= d"];
  for (const name of ENV_NAMES) {
    // 全部环境行内、display 双模式：align 族、equation、gather 等只在
    // display 下成立，行内用例锁定其报错
    for (const form of forms) {
      for (const display of [false, true]) {
        cases.push(makeCase("sweep-env", `\\begin{${name}} ${form} \\end{${name}}`, display));
      }
    }
  }
  return cases;
}

function sweepSymbolCases(mode: "math" | "text"): Case[] {
  const names = mode === "math" ? MATH_SYMBOL_NAMES : TEXT_SYMBOL_NAMES;
  const source = mode === "math" ? "sweep-symbol-math" : "sweep-symbol-text";
  const cases: Case[] = [];
  for (const name of names) {
    cases.push(makeCase(source, name));
    if (nameIndex(name, names) % 5 === 0) cases.push(makeCase(source, name, true));
  }
  return cases;
}

function nameIndex(name: string, names: string[]): number {
  return names.indexOf(name);
}

// ---- 5. 种子模糊 ----

/** mulberry32：确定性 PRNG（固定 seed，跨运行一致）。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FUZZ_SEED = 20261221;

function fuzzVocabulary(): string[] {
  // 控制词（每 5 个取 1）+ 非 ASCII 符号样例（每 37 个取 1）+ 结构 token
  const words = [...FN_NAMES, ...MACRO_NAMES].filter((_, i) => i % 5 === 0);
  const unicodeNames = [...MATH_SYMBOL_NAMES, ...TEXT_SYMBOL_NAMES].filter(
    (name) => !name.startsWith("\\"),
  );
  const unicodeSample = unicodeNames.filter((_, i) => i % 37 === 0);
  return [
    ...words,
    "{",
    "}",
    "^",
    "_",
    "&",
    "\\\\",
    "%",
    "$",
    "a",
    "b",
    "x",
    "y",
    "f",
    "1",
    "2",
    "+",
    "=",
    "\\begin{array}{cc}",
    "\\end{array}",
    "\\left",
    "\\right",
    "\\middle",
    "\\text{",
    "\\frac",
    "\\sqrt[",
    "]",
    "\\verb|x|",
    "#1",
    "#",
    "~",
    ...unicodeSample,
    "́",
    "̈",
    "中",
    "文",
  ];
}

function fuzzCases(): Case[] {
  const rand = mulberry32(FUZZ_SEED);
  const vocab = fuzzVocabulary();
  const cases: Case[] = [];
  for (let n = 0; n < 1500; n++) {
    const len = 1 + Math.floor(rand() * 40);
    const parts: string[] = [];
    for (let i = 0; i < len; i++) {
      parts.push(vocab[Math.floor(rand() * vocab.length)]);
    }
    cases.push(makeCase("fuzz-random", parts.join(" ")));
  }
  return cases;
}

/** token 化：控制词成组，其余逐码元。 */
function tokenize(tex: string): string[] {
  return tex.match(/\\[a-zA-Z]+|\\[\s\S]|[\s\S]/gu) ?? [];
}

function mutationCases(): Case[] {
  const rand = mulberry32(FUZZ_SEED + 1);
  const bases = CURATED_INLINE.filter(looksLikeTex).slice(0, 120);
  const vocab = fuzzVocabulary();
  const cases: Case[] = [];
  for (let n = 0; n < 1000; n++) {
    const base = bases[Math.floor(rand() * bases.length)];
    const tokens = tokenize(base);
    if (tokens.length === 0) continue;
    const at = Math.floor(rand() * tokens.length);
    const kind = Math.floor(rand() * 5);
    const next = [...tokens];
    if (kind === 0) next.splice(at, 1); // 删除
    else if (kind === 1) next.splice(at, 0, vocab[Math.floor(rand() * vocab.length)]); // 插入
    else if (kind === 2) next.splice(at, 0, tokens[at]); // 重复
    else if (kind === 3 && next.length >= 2) {
      const other = (at + 1) % next.length;
      [next[at], next[other]] = [next[other], next[at]]; // 交换
    } else next[at] = vocab[Math.floor(rand() * vocab.length)]; // 替换
    cases.push(makeCase("fuzz-mutation", next.join("")));
  }
  return cases;
}

// ---- 6. 鲁棒性 ----

function robustnessCases(): Case[] {
  const cases: Case[] = [
    makeCase("robustness", "{"),
    makeCase("robustness", "}"),
    makeCase("robustness", "\\frac{a}{b"),
    makeCase("robustness", "\\left(a"),
    makeCase("robustness", "a\\right)"),
    makeCase("robustness", "\\begin{array}{c} a"),
    makeCase("robustness", "\\def\\x{\\x}\\x"),
    makeCase("robustness", "\\newcommand{\\a}{\\a}\\a"),
    makeCase("robustness", "\\gdef\\x{\\x}\\x"),
    makeCase("robustness", "\\edef\\x{\\x}\\x"),
    makeCase("robustness", "\\newcommand{\\a}{\\b}\\newcommand{\\b}{\\a}\\a"),
    makeCase("robustness", "\\char"),
    makeCase("robustness", "\\char`\\alpha"),
    makeCase("robustness", "\\char\"41"),
    makeCase("robustness", "\\@ifstar{x}{y}"),
    makeCase("robustness", "\\text{\\rule{1em}{1em}}"),
  ];
  // 嵌套深度只到 1000：JS 引擎栈上限是引擎相关行为，不属移植契约
  for (const depth of [10, 100, 500, 1000]) {
    cases.push(makeCase("robustness", "{".repeat(depth)));
  }
  return cases;
}

// ---- 汇总 ----

export function buildCorpus(): Case[] {
  const ssPath = join(repoRoot, "tests/fixtures/quicktex/ss_data.yaml");
  const cases: Case[] = [
    ...parseSsData(readFileSync(ssPath, "utf8")),
    ...qmlCases("Steer/thinking/math/MathShots.qml", "math-shots", "cases-array"),
    ...qmlCases("script/fixb/FixBShots.qml", "fixb-shots", "tex-and-spans"),
    ...qmlCases("script/mathvisual/MathVisualShots.qml", "math-visual", "tex-and-spans"),
    ...qmlCases("script/render2/Render2Shots.qml", "render2-shots", "tex-and-spans"),
    ...CURATED_INLINE.map((tex) => makeCase("curated", tex)),
    ...CURATED_DISPLAY.map((tex) => makeCase("curated", tex, true)),
    ...sweepFunctionCases(),
    ...sweepMacroCases(),
    ...sweepSymbolCases("math"),
    ...sweepSymbolCases("text"),
    ...sweepEnvCases(),
    ...fuzzCases(),
    ...mutationCases(),
    ...robustnessCases(),
  ];
  // 全局按 (tex, display) 去重，保序取首个：同形输入只留一份金测行
  const seen = new Set<string>();
  const unique: Case[] = [];
  for (const c of cases) {
    const key = `${c.display ? "D" : "I"}\u0000${c.tex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(c);
  }
  return unique;
}

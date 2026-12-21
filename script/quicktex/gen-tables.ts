/**
 * QuickTeX 数据表生成器：对 KaTeX 0.19.1 上游源码求值（pi-app 的 katex），
 * 生成 src/backend/quicktex/tables/*_table.cpp。值一律取 import 后的最终
 * 对象状态（defineSymbol / defineMacro 循环、String.fromCharCode 宽字符、
 * unicodeSymbols 的运行时 NFC 全部已算完），绝不手抄。
 *
 * 用法：bun script/quicktex/gen-tables.ts [输出目录]
 *   缺省输出到 src/backend/quicktex/tables；check-tables.sh 传临时目录比对。
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const katexSrc = join(repoRoot, "pi-app/node_modules/katex/src");
const defaultOut = join(repoRoot, "src/backend/quicktex/tables");

function fail(message: string): never {
  console.error(`[gen-tables] ${message}`);
  process.exit(1);
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) fail(`断言失败：${message}`);
}

// ---- 上游模块求值（动态 import，取最终对象状态）----

interface SymbolDef {
  font: string;
  group: string;
  replace: string | null | undefined;
}
type SymbolTable = Record<string, Record<string, SymbolDef>>;

const pkg = JSON.parse(
  readFileSync(join(repoRoot, "pi-app/node_modules/katex/package.json"), "utf8"),
) as { version: string };
assert(pkg.version === "0.19.1", `katex 版本须钉 0.19.1，实为 ${pkg.version}`);

const symbols = (
  (await import(pathToFileURL(join(katexSrc, "symbols.ts")).href)) as {
    default: SymbolTable;
  }
).default;
const macros = (
  (await import(pathToFileURL(join(katexSrc, "macros.ts")).href)) as {
    default: Record<string, unknown>;
  }
).default;
const fontMetricsData = (
  (await import(pathToFileURL(join(katexSrc, "fontMetricsData.js")).href)) as {
    default: Record<string, Record<string, number[]>>;
  }
).default;
const unicodeAccents = (
  (await import(pathToFileURL(join(katexSrc, "unicodeAccents.js")).href)) as {
    default: Record<string, { text: string; math?: string }>;
  }
).default;
const unicodeSymbols = (
  (await import(pathToFileURL(join(katexSrc, "unicodeSymbols.js")).href)) as {
    default: Record<string, string>;
  }
).default;

// macros.ts 经 ./functions 拉起全部函数模块，其中 phantom/operatorname/array
// 也注册宏；本仓宏名互不冲突，最终状态与生产 import 序一致。再断言符号表
// 未被这条 import 链额外改动（symbols.ts 自含全部 defineSymbol）。
assert(Object.keys(symbols.math).length === 1488, "symbols.math 条数漂移");
assert(Object.keys(symbols.text).length === 750, "symbols.text 条数漂移");

// ---- 字符串字面量转义：u"..."（UTF-16 码元）----

/** 导入上游模块的「解锁副本」：模块级表未导出时（如 stretchy.ts 的 stretchyCodePoint），
 * 把源码复制到临时目录、相对导入改写为绝对路径并追加导出，再求值。不触碰 node_modules。 */
async function importUnlocked(file: string, extraExport: string): Promise<Record<string, unknown>> {
  const dirURL = `${pathToFileURL(dirname(file)).href}/`;
  const source = readFileSync(file, "utf8").replace(
    /(from\s+")(\.{1,2}\/)/g,
    `$1${dirURL}$2`,
  );
  const copy = join(mkdtempSync(join(tmpdir(), "quicktex-gen-")), basename(file));
  writeFileSync(copy, `${source}\nexport {${extraExport}};\n`);
  return (await import(pathToFileURL(copy).href)) as Record<string, unknown>;
}

const ASCII_MIN = 0x20;
const ASCII_MAX = 0x7e;

/** 可打印 ASCII 原样（\\ \" \? 除外），其余 BMP 逐码元 \uXXXX，星面整码点 \U000XXXXX。 */
function cppU16(text: string): string {
  let out = 'u"';
  for (let i = 0; i < text.length; ) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = text.charCodeAt(i + 1);
      assert(
        low >= 0xdc00 && low <= 0xdfff,
        `孤立高代理 U+${unit.toString(16)}（输入码点越界）`,
      );
      const cp = (unit - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
      out += `\\U${cp.toString(16).toUpperCase().padStart(8, "0")}`;
      i += 2;
      continue;
    }
    assert(!(unit >= 0xdc00 && unit <= 0xdfff), `孤立低代理 U+${unit.toString(16)}`);
    if (unit >= ASCII_MIN && unit <= ASCII_MAX) {
      if (unit === 0x5c) out += "\\\\";
      else if (unit === 0x22) out += '\\"';
      else if (unit === 0x3f) out += "\\?";
      else out += String.fromCharCode(unit);
    } else {
      out += `\\u${unit.toString(16).toUpperCase().padStart(4, "0")}`;
    }
    i += 1;
  }
  return `${out}"`;
}

/** JS Number::toString 文本直写 C++ double 字面量（十进制文本精确回读）。 */
function cppDouble(x: number): string {
  assert(Number.isFinite(x), "度量值须为有限数");
  return String(x);
}

// ---- 排序 / 唯一性 ----

/** UTF-16 码元字典序（与 C++ char16_t 比较一致）。 */
function byUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertUnique(names: string[], what: string): void {
  const sorted = [...names].sort(byUtf16);
  for (let i = 1; i < sorted.length; i++) {
    assert(sorted[i] !== sorted[i - 1], `${what} 键重复：${sorted[i]}`);
  }
}

// ---- 文件排版 ----

const INDENT = "    ";
const WIDTH = 96; // ~100 列上限内贪心并排；短条目自然落到 6–8 个/行

/** 短条目贪心并排装行，超宽条目独占一行。 */
function wrapEntries(entries: string[]): string[] {
  const lines: string[] = [];
  let cur = "";
  const flush = () => {
    if (cur !== "") lines.push(cur);
    cur = "";
  };
  for (const entry of entries) {
    const joined = cur === "" ? entry : `${cur} ${entry}`;
    if (INDENT.length + joined.length <= WIDTH) {
      cur = joined;
      continue;
    }
    flush();
    cur = entry;
    if (INDENT.length + entry.length > WIDTH) flush();
  }
  flush();
  return lines.map((line) => INDENT + line);
}

function emitArray(name: string, typeName: string, entries: string[]): string {
  return [
    "// clang-format off",
    `constexpr ${typeName} ${name}[] = {`,
    ...wrapEntries(entries),
    "};",
    "// clang-format on",
  ].join("\n");
}

function tableFile(bodies: string[], functions: string[]): string {
  return [
    "// GENERATED by script/quicktex/gen-tables.ts from KaTeX 0.19.1 (MIT, Khan Academy and other contributors). DO NOT EDIT.",
    // 数值是上游度量的原值：script/lint-cpp.sh 的选文件阶段整体跳过本目录
    // （clang-format off/on 只管排版）
    '#include "quicktex/tables/Tables.h"',
    "",
    "namespace quicktex::tables {",
    "namespace {",
    "",
    ...bodies,
    "",
    "}  // namespace",
    "",
    ...functions,
    "",
    "}  // namespace quicktex::tables",
    "",
  ].join("\n");
}

// ---- symbols_table.cpp ----

function symbolEntry(name: string, def: SymbolDef): string {
  const replace = def.replace ?? "";
  return `{${cppU16(name)}, {${cppU16(def.font)}, ${cppU16(def.group)}, ${cppU16(replace)}}},`;
}

function symbolTable(mode: "math" | "text"): string[] {
  const map = symbols[mode];
  const names = Object.keys(map).sort(byUtf16);
  assertUnique(names, `symbols.${mode}`);
  return names.map((name) => symbolEntry(name, map[name]));
}

const symbolsFile = tableFile(
  [
    "// symbols.math 最终对象状态，按 name（char16_t 字典序）升序",
    emitArray("kMathSymbols", "SymbolEntry", symbolTable("math")),
    "",
    "// symbols.text 同上",
    emitArray("kTextSymbols", "SymbolEntry", symbolTable("text")),
  ],
  [
    "std::span<const SymbolEntry> mathSymbols() { return kMathSymbols; }",
    "std::span<const SymbolEntry> textSymbols() { return kTextSymbols; }",
  ],
);

// ---- macros_table.cpp ----

const macroNames = Object.keys(macros).sort(byUtf16);
assertUnique(macroNames, "macros");
const stringMacroNames = macroNames.filter((name) => typeof macros[name] === "string");
const codeMacroNames = macroNames.filter((name) => typeof macros[name] === "function");
const oddMacros = macroNames.filter(
  (name) => typeof macros[name] !== "string" && typeof macros[name] !== "function",
);
assert(oddMacros.length === 0, `宏值既非 string 也非 function：${oddMacros.join(", ")}`);

const macrosFile = tableFile(
  [
    "// 字符串体宏（值即上游 _macros 中的 string），按 name 升序",
    emitArray(
      "kStringMacros",
      "MacroEntry",
      stringMacroNames.map((name) => `{${cppU16(name)}, ${cppU16(macros[name] as string)}},`),
    ),
    "",
    "// 函数体宏的名字（值即上游 _macros 中的 function），按 name 升序；由代码逐一移植",
    emitArray("kCodeMacroNames", "Text", codeMacroNames.map((name) => `${cppU16(name)},`)),
  ],
  [
    "std::span<const MacroEntry> stringMacros() { return kStringMacros; }",
    "std::span<const Text> codeMacroNames() { return kCodeMacroNames; }",
  ],
);

// ---- font_metrics_table.cpp ----

const fontNames = Object.keys(fontMetricsData); // 上游对象键序（插入序）
assertUnique(fontNames, "fontMetricsData 字体名");
const fontArrayName = (font: string): string =>
  `k${font.replace(/[^A-Za-z0-9]+/g, "")}Metrics`;

const fontBodies: string[] = [];
const fontListEntries: string[] = [];
for (const font of fontNames) {
  const perFont = fontMetricsData[font];
  const codes = Object.keys(perFont).map((key) => {
    const code = Number.parseInt(key, 10);
    assert(
      Number.isInteger(code) && code >= 0 && code <= 0x10ffff && String(code) === key,
      `字体 ${font} 的键不是十进制 UTF-16 码元串：${JSON.stringify(key)}`,
    );
    assert(perFont[key].length === 5, `字体 ${font} 码 ${key} 度量须为 5 元组`);
    return code;
  });
  assertUnique(codes.map(String), `字体 ${font} 码点`);
  const parsed = Object.keys(perFont)
    .map((key) => ({
      code: Number.parseInt(key, 10),
      text: `{${Number.parseInt(key, 10)}, {${perFont[key].map(cppDouble).join(", ")}}},`,
    }))
    .sort((a, b) => a.code - b.code)
    .map((e) => e.text);
  fontBodies.push(
    [
      `// 上游 fontMetricsData["${font}"]，按 code 升序`,
      emitArray(fontArrayName(font), "FontMetricEntry", parsed),
    ].join("\n"),
  );
  fontListEntries.push(`{${cppU16(font)}, ${fontArrayName(font)}},`);
}

const fontMetricsFile = tableFile(
  [
    ...fontBodies,
    "",
    "// 字体顺序同上游对象键序",
    emitArray("kFontMetrics", "FontMetrics", fontListEntries),
  ],
  ["std::span<const FontMetrics> fontMetrics() { return kFontMetrics; }"],
);

// ---- unicode_table.cpp ----

const unicodeEntries = Object.keys(unicodeSymbols)
  .map((key) => {
    const cp = key.codePointAt(0);
    assert(cp !== undefined && [...key].length === 1, `unicodeSymbols 键非单码点：${key}`);
    return { ch: cp, tex: unicodeSymbols[key] };
  })
  .sort((a, b) => a.ch - b.ch);
for (let i = 1; i < unicodeEntries.length; i++) {
  assert(unicodeEntries[i].ch !== unicodeEntries[i - 1].ch, "unicodeSymbols 码点重复");
}

const accentKeys = Object.keys(unicodeAccents); // 上游对象键序
assertUnique(accentKeys, "unicodeAccents 码点");
const accentEntries = accentKeys.map((key) => {
  const cp = key.codePointAt(0);
  assert(cp !== undefined && [...key].length === 1, `unicodeAccents 键非单码点：${key}`);
  const def = unicodeAccents[key];
  return `{0x${cp.toString(16).toUpperCase().padStart(4, "0")}, ${cppU16(def.text)}, ${cppU16(def.math ?? "")}},`;
});

const hexCode = (ch: number): string => `0x${ch.toString(16).toUpperCase().padStart(4, "0")}`;

const unicodeFile = tableFile(
  [
    "// unicodeSymbols（unicodeSymbols.js 运行时 NFC 求值结果），按 ch 升序",
    emitArray(
      "kUnicodeSymbols",
      "UnicodeSymbolEntry",
      unicodeEntries.map((e) => `{${hexCode(e.ch)}, ${cppU16(e.tex)}},`),
    ),
    "",
    "// unicodeAccents，顺序同上游对象键序；math 为空表示仅文本模式",
    emitArray("kUnicodeAccents", "UnicodeAccent", accentEntries),
  ],
  [
    "std::span<const UnicodeSymbolEntry> unicodeSymbols() { return kUnicodeSymbols; }",
    "std::span<const UnicodeAccent> unicodeAccents() { return kUnicodeAccents; }",
  ],
);

// ---- misc_table.cpp ----

const subSup = (await import(pathToFileURL(join(katexSrc, "unicodeSupOrSub.ts")).href)) as {
  uSubsAndSups: Record<string, string>;
  unicodeSubRegEx: RegExp;
};
const subSupEntries = Object.keys(subSup.uSubsAndSups)
  .map((key) => {
    const ch = key.codePointAt(0);
    assert(ch !== undefined && [...key].length === 1, `uSubsAndSups 键非单码点：${key}`);
    return {ch, isSub: subSup.unicodeSubRegEx.test(key), value: subSup.uSubsAndSups[key]};
  })
  .sort((a, b) => a.ch - b.ch);
for (let i = 1; i < subSupEntries.length; i++) {
  assert(subSupEntries[i].ch !== subSupEntries[i - 1].ch, "uSubsAndSups 码点重复");
}

const stretchy = (await importUnlocked(
  join(katexSrc, "stretchy.ts"),
  "stretchyCodePoint",
)) as {stretchyCodePoint: Record<string, string>};
const stretchyKeys = Object.keys(stretchy.stretchyCodePoint).sort(byUtf16); // 键已去掉首部反斜杠
assertUnique(stretchyKeys, "stretchyCodePoint 标签");

const scripts = (await importUnlocked(
  join(katexSrc, "unicodeScripts.ts"),
  "scriptData",
)) as { scriptData: { name: string; blocks: number[][] }[] };
const scriptBlocks = scripts.scriptData
  .flatMap((script) =>
    script.blocks.map((block) => {
      const [from, to] = block;
      assert(
        from !== undefined && to !== undefined && block.length === 2,
        `scriptData[${script.name}] 区段非二元`,
      );
      return { from, to };
    }),
  )
  .sort((a, b) => a.from - b.from);
for (let i = 1; i < scriptBlocks.length; i++) {
  assert(
    scriptBlocks[i - 1].to < scriptBlocks[i].from,
    `scriptData 区段重叠：U+${scriptBlocks[i].from.toString(16)}`,
  );
}

const miscFile = tableFile(
  [
    "// scriptData 各文种区段拍平（含两端），按 from 升序且互不重叠",
    emitArray(
      "kScriptBlocks",
      "ScriptBlock",
      scriptBlocks.map((b) => `{${hexCode(b.from)}, ${hexCode(b.to)}},`),
    ),
    "",
    "// uSubsAndSups，按 ch 升序；isSub 标记 unicodeSubRegEx 列出的下标字符",
    emitArray(
      "kSubsAndSups",
      "SubSupEntry",
      subSupEntries.map((e) => `{${hexCode(e.ch)}, ${e.isSub}, ${cppU16(e.value)}},`),
    ),
    "",
    "// stretchyCodePoint，按 label 的 UTF-16 码元序升序（标签不含首部反斜杠）",
    emitArray(
      "kStretchyCodePoint",
      "StretchyEntry",
      stretchyKeys.map((k) => `{${cppU16(k)}, ${cppU16(stretchy.stretchyCodePoint[k])}},`),
    ),
  ],
  [
    "std::span<const ScriptBlock> scriptBlocks() { return kScriptBlocks; }",
    "std::span<const SubSupEntry> subsAndSups() { return kSubsAndSups; }",
    "std::span<const StretchyEntry> stretchyCodePoint() { return kStretchyCodePoint; }",
  ],
);

// ---- 落盘 ----

const outDir = resolve(process.argv[2] ?? defaultOut);
mkdirSync(outDir, { recursive: true });
const files: Record<string, string> = {
  "symbols_table.cpp": symbolsFile,
  "macros_table.cpp": macrosFile,
  "font_metrics_table.cpp": fontMetricsFile,
  "unicode_table.cpp": unicodeFile,
  "misc_table.cpp": miscFile,
};
for (const [name, content] of Object.entries(files)) {
  writeFileSync(join(outDir, name), content);
}

console.log(
  `[gen-tables] math ${symbolTable("math").length} / text ${symbolTable("text").length} 符号，` +
    `${stringMacroNames.length} 字符串宏 + ${codeMacroNames.length} 函数体宏，` +
    `${fontNames.length} 字体 / ${fontListEntries.length} 表，` +
    `${unicodeEntries.length} unicodeSymbols + ${accentEntries.length} unicodeAccents，` +
    `${subSupEntries.length} subsAndSups + ${stretchyKeys.length} stretchyCodePoint + ` +
    `${scriptBlocks.length} scriptBlocks → ${outDir}`,
);

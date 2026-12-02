// 内置 FS 工具（M2-b）：Read / Write / Edit / Ls / Grep / Glob。
// 机制来自 engine:fs / engine:edit（同步 C 原语）；遍历策略、格式化、截断、错误面全在本文件
// （业务层策略）。M8-b 访问模式：Full Access（缺省，无约束）| Sandbox（Write/Edit 落盘目标
// 必须落在 writable roots 之内，见 ../sandbox.ts；Read/Ls/Grep/Glob 读取面不设围栏）。
// 路径相对进程 cwd 解析（engine:fs 语义），对外统一绝对路径。Edit 为 hashline patch（行锚定 + TAG 校验，机制在 engine:edit，M2-b）；
// Grep/Glob 不尊重 gitignore（后续）。
// 遍历协程化（每若干文件 / 每层目录 await sleep(0)）：切续体重置引擎 200ms 中断 SLA 时钟。
import * as fs from "engine:fs";
import type { FileInfo, DirEntry } from "engine:fs";
import * as edit from "engine:edit";
import { sleep } from "engine:runtime";
import { checkWrite, isSandbox } from "../sandbox.js";
import { defineTool, type ToolResult } from "../tools.js";

// 错误结果（isError 由 dispatch 透传，agent loop 据此打 tool_result.is_error）。
function err(message: string): ToolResult {
  return { output: message, isError: true };
}

// 绝对化 + 归一（weakly_canonical）：显示与拼装统一用绝对路径。
function abs(p: string): string {
  return fs.absolute_path(p);
}

// UTF-8 字节数（引擎无 TextEncoder，手写编码长度统计；代理对计 4 字节）。
function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

// 人类可读大小（B/K/M/G/T， 风格）。
function formatSize(bytes: number): string {
  const UNITS = ["B", "K", "M", "G", "T"];
  let size = bytes;
  let u = 0;
  while (size >= 1024 && u < UNITS.length - 1) { size /= 1024; u++; }
  return u === 0 ? bytes + "B" : size.toFixed(1) + UNITS[u];
}

// ---- Read：[path#tag] 头 + 编号行读取 + head 连续截断（编号行 1..N 必须可信，不掏中间）----
// 首行 [绝对路径#TAG] 由 engine:edit.hash 对整文件内容铸造：模型把头原样复制进 Edit patch
// 即完成 tag 校验闭环（Edit 侧对同一文件算同一 tag——结尾换行不参与指纹）。
// 调度 hints（M3-b2）：只读 + 单路径 → 与其它读任意并发，与同路径变异串行。

const READ_MAX_LINES = 2000;
const READ_MAX_BYTES = 128 * 1024;

interface ReadArgs {
  path: string;
  offset?: number;
  limit?: number;
}

defineTool({
  name: "Read",
  description:
    "Read a file. The FIRST output line is a `[<abs-path>#<tag>]` header — paste it verbatim " +
    "into the Edit patch to anchor edits on this snapshot. Remaining rows are `N:TEXT` " +
    "(1-indexed). offset is the 1-based first line; limit caps returned lines. " +
    "Output caps at 2000 lines / 128KiB (head-contiguous); when truncated a note names the " +
    "next offset to continue from.",
  input_schema: {
    type: "object",
    properties: {
      path: { type: "string" },
      offset: { type: "integer", description: "1-based first line (default 1)" },
      limit: { type: "integer", description: "max lines to return (default all)" },
    },
    required: ["path"],
  },
  isReadOnly: true,
  extractPaths: (args: ReadArgs) => [args.path],
  async execute(args: ReadArgs): Promise<ToolResult> {
    const path = abs(args.path);
    const start = args.offset === undefined ? 1 : args.offset;
    if (!Number.isInteger(start) || start < 1) {
      return err("Read: offset is 1-based line number, got " + args.offset);
    }
    // 整文件一次读入（engine:fs getline 语义）：tag 指纹与行切片共用，
    // 引擎 read_file 的 skip/limit 切片语义在 JS 里等价复现（split + slice）。
    let text: string;
    try {
      text = fs.read_file(path);
    } catch (e) {
      return err("Read: cannot read " + path + ": " + e);
    }
    if (text === "") {
      return { output: start > 1 ? "[no content: " + path + " from line " + start + "]" : "[empty file: " + path + "]" };
    }
    const header = "[" + path + "#" + edit.hash(text) + "]";
    const allLines = text.split("\n");
    const from = start - 1;
    if (from >= allLines.length) {
      return { output: header + "\n[no content: " + path + " from line " + start + "]" };
    }
    const lines = allLines.slice(from, args.limit === undefined ? undefined : from + args.limit);
    const rows: string[] = [];
    let bytes = 0;
    let truncated = false;
    for (let i = 0; i < lines.length; i++) {
      const row = start + i + ":" + lines[i];
      const rowBytes = utf8Bytes(row) + 1; // 行尾分隔符
      if (rows.length >= READ_MAX_LINES || bytes + rowBytes > READ_MAX_BYTES) {
        truncated = true;
        break;
      }
      rows.push(row);
      bytes += rowBytes;
    }
    let out = header + "\n" + rows.join("\n");
    if (truncated) {
      const next = start + rows.length;
      out +=
        "\n\n[read truncated: showing " + rows.length + " of " + allLines.length +
        " lines from line " + start + " — continue with offset " + next +
        "; everything above it was shown in full]";
    }
    return { output: out };
  },
});

// ---- Write：覆盖写（父目录自动创建）。调度 hints：变异 + 单路径（同路径写互斥/串行）----

interface WriteArgs {
  path: string;
  content: string;
}

defineTool({
  name: "Write",
  description:
    "Write content to a file, overwriting it (parent dirs auto-created). " +
    "Output confirms the absolute path and byte count.",
  input_schema: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  },
  isReadOnly: false,
  extractPaths: (args: WriteArgs) => [args.path],
  async execute(args: WriteArgs): Promise<ToolResult> {
    // 访问围栏（M8-b）：Sandbox 模式下目标（canonical）必须在 writable roots 内；
    // 越界 → isError 且不做任何写（父目录也不会被创建）。Full Access 走原 abs 路径
    // （错误面/归一语义与 M2 逐位一致）。
    let path = abs(args.path);
    if (isSandbox()) {
      const verdict = checkWrite(path);
      if (!verdict.ok) return err(verdict.message ?? "Write: file access denied");
      path = verdict.path;
    }
    try {
      fs.write_file(path, args.content);
    } catch (e) {
      return err("Write: cannot write " + path + ": " + e);
    }
    return { output: "Wrote file: " + path + " (" + utf8Bytes(args.content) + " bytes)" };
  },
});

// ---- Edit：hashline patch（行锚定 + TAG 校验；机制在 engine:edit，本文件只管策略与错误面） ----
// patch 的 [path#TAG] 头来自最新 Read（或上一次 Edit 自身返回的头）；行号引用该次读取的
// 原始文件、跨 hunk 不漂移；引擎全量校验通过才原子落盘。输出新 [path#newtag] 头 + diff，
// 模型据此直接连编下一发编辑（RE-GROUND AFTER EVERY EDIT）。

interface EditArgs {
  path: string;
  patch: string;
}

// patch 字段文档 = 模型可见的 hashline 文法参考（与 engine:edit 实现的 CORE 子集同步）。
const PATCH_DOC =
  "Hashline patch text. Each file section starts with a header `[<abs-path>#<tag>]` — paste " +
  "the exact path and 6-hex tag returned by your latest Read of that file (or by the last " +
  "Edit's own response header); do NOT write the literal word PATH. Example: " +
  "`[/Users/me/proj/main.py#A55789]`. " +
  "Operations: `SWAP N.=M:` replace lines N..=M (inclusive) with the `+TEXT` body rows that " +
  "start on the NEXT line; `DEL N.=M` delete lines N..=M (no body); " +
  "`INS.PRE N:` / `INS.POST N:` / `INS.HEAD:` / `INS.TAIL:` insert body rows before line N / " +
  "after line N / at file start / at file end. " +
  "Body rows are `+TEXT` (`+` alone = a blank line; `+-x`/`++x` escape a literal leading " +
  "`-`/`+`). Never put body rows on the same line as the directive. " +
  "Line numbers reference the ORIGINAL file from Read and do NOT shift across hunks. Ranges " +
  "cover only the changed lines; pure additions use INS, never a widened SWAP. " +
  "Format gotchas: the range separator is `.=` not `:` — write `SWAP 37.=38:`; " +
  "anti-patterns: WRONG: empty SWAP to delete — RIGHT: `DEL N.=M`. WRONG: range sized to the " +
  "post-edit content — RIGHT: range covers only the ORIGINAL touched lines; body length is " +
  "irrelevant. WRONG: pure insertion as a widened SWAP — RIGHT: `INS.POST N:`. " +
  "WRONG: pasting Read output rows (`N:TEXT`) as the body — RIGHT: plain `+TEXT` rows. " +
  "Critical: RE-GROUND AFTER EVERY EDIT — each edit renumbers lines and changes the #TAG; " +
  "take the next line numbers and tag from the edit's own `[path#newtag]` response, or " +
  "re-Read. On a stale-TAG rejection, re-Read the file and retry with a fresh header.\n" +
  "Example:\n" +
  "[/Users/me/proj/main.py#A55789]\n" +
  "SWAP 37.=38:\n" +
  '+    if args.command == "add":\n' +
  "+        handler.add(args.title)";

defineTool({
  name: "Edit",
  description:
    "Edit an existing file via a hashline patch (line-anchored ops + content-TAG validation; " +
    "all-or-nothing, crash-atomic write). See the patch field docs for the grammar. Output is " +
    "a fresh `[<abs-path>#<newtag>]` header (the anchor for your next edit) followed by a " +
    "unified diff.",
  input_schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "absolute target file path" },
      patch: { type: "string", description: PATCH_DOC },
    },
    required: ["path", "patch"],
  },
  isReadOnly: false,
  extractPaths: (args: EditArgs) => [args.path],
  async execute(args: EditArgs): Promise<ToolResult> {
    // 访问围栏（M8-b）：Edit 的落盘文件以 path 参数为准（patch 头仅展示），
    // 故围栏判定 path；越界 → isError 且不解析/不落盘。Full Access 走原 abs 路径。
    let path = abs(args.path);
    if (isSandbox()) {
      const verdict = checkWrite(path);
      if (!verdict.ok) return err(verdict.message ?? "Edit: file access denied");
      path = verdict.path;
    }
    let r: { tag: string; diff: string; warnings?: string[] };
    try {
      r = edit.edit(path, args.patch);
    } catch (e) {
      // stale / 解析 / IO 错误（engine:edit 抛可捕获 PlainError）→ 工具错误面。
      return err("Edit: " + e);
    }
    let out =
      "[" + path + "#" + r.tag + "]\n" +
      (r.diff === ""
        ? "(no changes — the targeted lines already match the body; re-read before another edit)"
        : r.diff);
    if (r.warnings !== undefined && r.warnings.length > 0) {
      out += "\n\nWarnings:\n" + r.warnings.join("\n");
    }
    return { output: out };
  },
});

// ---- Ls：目录枚举（engine 已按名排序）。调度 hints：只读；缺省 path = cwd（"."） ----

interface LsArgs {
  path?: string;
  long?: boolean;
}

defineTool({
  name: "Ls",
  description:
    "List directory entries (sorted by name; dirs suffixed '/'). " +
    "long=true adds kind/size/mtime columns. Default path is the process cwd.",
  input_schema: {
    type: "object",
    properties: { path: { type: "string" }, long: { type: "boolean" } },
  },
  isReadOnly: true,
  extractPaths: (args: LsArgs) => [args.path === undefined ? "." : args.path],
  async execute(args: LsArgs): Promise<ToolResult> {
    const dir = abs(args.path === undefined ? "." : args.path);
    let entries: DirEntry[];
    try {
      entries = fs.list_dir(dir);
    } catch (e) {
      return err("Ls: cannot list " + dir + ": " + e);
    }
    if (entries.length === 0) return { output: "Directory is empty: " + dir };
    const rows = entries.map((e) => {
      const name = e.isDir ? e.name + "/" : e.name;
      if (!args.long) return name;
      const size = e.isDir ? "-" : formatSize(e.size);
      const mtime = new Date(e.mtimeMs).toISOString();
      return (e.isDir ? "d" : "f") + " " + String(size).padStart(8) + "  " + mtime + "  " + name;
    });
    return { output: rows.join("\n") };
  },
});

// ---- Grep：递归走树 + JS RegExp 逐行匹配 ----

const GREP_MAX_FILE_BYTES = 512 * 1024; // 大文件跳过
const GREP_BINARY_PROBE = 8192;         // 头部 NUL 探测窗口
const GREP_DEFAULT_LIMIT = 100;
const GREP_MAX_COLS = 512;              // 单行摘录上限

interface GrepArgs {
  pattern: string;
  path?: string;
  ignoreCase?: boolean;
  limit?: number;
}

// 递归遍历普通文件，逐个 visit({rel, text})；visit 返回 "stop" 即剪枝。
// 协程化：每层目录与每 16 个文件 await sleep(0)，重置中断 SLA 时钟。
async function walkFiles(
  dir: string,
  rel: string,
  visit: (f: { rel: string; text: string }) => "stop" | undefined
): Promise<"stop" | undefined> {
  let entries: DirEntry[];
  try {
    entries = fs.list_dir(dir);
  } catch {
    return; // 不可读目录跳过
  }
  let n = 0;
  for (const e of entries) {
    const childAbs = dir + "/" + e.name;
    const childRel = rel === "" ? e.name : rel + "/" + e.name;
    if (e.isDir) {
      await sleep(0);
      if ((await walkFiles(childAbs, childRel, visit)) === "stop") return "stop";
    } else if (e.isFile) {
      if (e.size > GREP_MAX_FILE_BYTES) continue;
      if ((++n & 15) === 0) await sleep(0);
      let text: string;
      try {
        text = fs.read_file(childAbs);
      } catch {
        continue;
      }
      if (text.slice(0, GREP_BINARY_PROBE).indexOf("\u0000") !== -1) continue; // 疑似二进制
      if (visit({ rel: childRel, text }) === "stop") return "stop";
    }
  }
}

defineTool({
  name: "Grep",
  description:
    "Search file contents with a JS RegExp (per-line). Recursively walks path (default cwd); " +
    "a file path searches that file only. Output rows are `file:line:content` (1-based). " +
    "Skips large (>512KiB) and binary-ish files; default limit 100 matches. gitignore not respected.",
  input_schema: {
    type: "object",
    properties: {
      pattern: { type: "string" },
      path: { type: "string", description: "directory or file (default cwd)" },
      ignoreCase: { type: "boolean" },
      limit: { type: "integer" },
    },
    required: ["pattern"],
  },
  isReadOnly: true,
  extractPaths: (args: GrepArgs) => [args.path === undefined ? "." : args.path],
  async execute(args: GrepArgs): Promise<ToolResult> {
    let re: RegExp;
    try {
      re = new RegExp(args.pattern, args.ignoreCase ? "i" : "");
    } catch (e) {
      return err("Grep: invalid regex: " + e);
    }
    const root = abs(args.path === undefined ? "." : args.path);
    const limit = args.limit === undefined ? GREP_DEFAULT_LIMIT : args.limit;
    let info: FileInfo | null = null;
    try {
      info = fs.file_info(root);
    } catch { /* 下面统一报错 */ }
    if (info === null) return err("Grep: no such path: " + root);

    const rows: string[] = [];
    let limited = false;
    const visit = ({ rel, text }: { rel: string; text: string }): "stop" | undefined => {
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        const content = lines[i].length > GREP_MAX_COLS ? lines[i].slice(0, GREP_MAX_COLS) + "…" : lines[i];
        rows.push(rel + ":" + (i + 1) + ":" + content);
        if (rows.length >= limit) {
          limited = true;
          return "stop";
        }
      }
    };

    if (info.isFile) {
      let text: string;
      try {
        text = fs.read_file(root);
      } catch (e) {
        return err("Grep: cannot read " + root + ": " + e);
      }
      visit({ rel: root.slice(root.lastIndexOf("/") + 1), text });
    } else {
      await walkFiles(root, "", visit);
    }

    if (rows.length === 0) return { output: "No matches found" };
    let out = rows.join("\n");
    if (limited) out += "\n[results limited to " + limit + " matches — refine pattern or raise limit]";
    return { output: out };
  },
});

// ---- Glob：glob → RegExp 匹配相对路径 ----

const GLOB_MAX_RESULTS = 1000;

interface GlobArgs {
  pattern: string;
  path?: string;
}

// glob 转 RegExp：`**`（跨目录；`**/` 允许零层目录）、`*`（单段内任意）、`?`（单字符），
// 其余字符正则转义。
function globToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        let j = i + 2;
        while (pattern[j] === "*") j++;
        if (pattern[j] === "/") { j++; re += "(?:.*/)?"; }
        else re += ".*";
        i = j - 1;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp("^" + re + "$");
}

defineTool({
  name: "Glob",
  description:
    "Find files/dirs by glob pattern (supports **, *, ?). A pattern without '/' matches " +
    "basenames at any depth; with '/' it matches paths relative to the search root. " +
    "Output is sorted relative paths (cap 1000). Default root is the process cwd.",
  input_schema: {
    type: "object",
    properties: {
      pattern: { type: "string" },
      path: { type: "string", description: "root directory (default cwd)" },
    },
    required: ["pattern"],
  },
  isReadOnly: true,
  extractPaths: (args: GlobArgs) => [args.path === undefined ? "." : args.path],
  async execute(args: GlobArgs): Promise<ToolResult> {
    let re: RegExp;
    try {
      re = globToRegExp(args.pattern);
    } catch (e) {
      return err("Glob: invalid pattern: " + e);
    }
    const root = abs(args.path === undefined ? "." : args.path);
    try {
      fs.file_info(root);
    } catch {
      return err("Glob: no such path: " + root);
    }
    const hasSlash = args.pattern.indexOf("/") !== -1;
    const matches: string[] = [];
    let truncated = false;

    // 递归收集（文件+目录），协程化：每层目录 await sleep(0) 重置中断 SLA 时钟。
    async function collect(dir: string, rel: string): Promise<void> {
      let entries: DirEntry[];
      try {
        entries = fs.list_dir(dir);
      } catch {
        return; // 不可读目录跳过
      }
      for (const e of entries) {
        const childRel = rel === "" ? e.name : rel + "/" + e.name;
        if (re.test(hasSlash ? childRel : e.name)) {
          if (matches.length >= GLOB_MAX_RESULTS) {
            truncated = true;
            return;
          }
          matches.push(childRel);
        }
        if (e.isDir) {
          await sleep(0);
          await collect(dir + "/" + e.name, childRel);
          if (truncated) return;
        }
      }
    }
    await collect(root, "");

    if (matches.length === 0) return { output: "No matches" };
    matches.sort();
    let out = matches.join("\n");
    if (truncated) out += "\n[results capped at " + GLOB_MAX_RESULTS + " paths]";
    return { output: out };
  },
});

// 内置 FS 工具（M2-b）：Read / Write / Edit / Ls / Grep / Glob。
// 机制来自 engine:fs / engine:edit（同步 C 原语）；遍历策略、格式化、截断、错误面全在本文件
// （业务层策略）。M8-b 访问模式：Full Access（缺省，无约束）| Sandbox（Write/Edit 落盘目标
// 必须落在 writable roots 之内，见 ../sandbox.ts；Read/Ls/Grep/Glob 读取面不设围栏）。
// 路径相对进程 cwd 解析（engine:fs 语义），对外统一绝对路径。Edit 为 hashline patch（对齐
// oh-my-pi：行锚定 + TAG 校验 + seen-lines 出处 + stale Recovery；机制在 engine:edit）。
// 每个展示文件的工具都铸造 tag 并登记出处：Read 登记展示过的行（部分读取只许可那些行），
// Write 整文件（Authored，不设限），Grep 只登记命中行；Edit 的响应行同样登记。
// Grep/Glob 不尊重 gitignore（后续）。
// 遍历协程化（每若干文件 / 每层目录 await sleep(0)）：切续体重置引擎 200ms 中断 SLA 时钟。
import * as fs from "engine:fs";
import type { FileInfo, DirEntry } from "engine:fs";
import * as edit from "engine:edit";
import { sleep } from "engine:runtime";
import { checkWrite, isSandbox, writableRoots } from "../sandbox.js";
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
// 首行 [绝对路径#TAG] 由 engine:edit.record 对整文件内容铸造并登记「展示过的行」：模型把头
// 原样复制进 Edit patch 即完成 tag 校验闭环；Edit 侧对同一文件算同一 tag（结尾换行不参与
// 指纹）。部分读取（offset/limit/截断）只许可展示过的行——Edit 锚定到未展示的行会被拒绝并
// 回赠那些行的真实内容（见 engine:edit）。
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
    "next offset to continue from. Only the rows you were shown may be anchored by an Edit under " +
    "this tag: touch undisplayed lines and the edit is rejected with their real content revealed.",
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
    const allLines = text.split("\n");
    const from = start - 1;
    // 先切行再铸 tag：登记的 seen = 真正会展示的行。
    const lines = allLines.slice(from, args.limit === undefined ? undefined : from + args.limit);
    const rows: string[] = [];
    const seen: number[] = [];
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
      seen.push(start + i);
      bytes += rowBytes;
    }
    // 什么都没展示（offset 越界 / 首行即超字节上限）：登记哨兵行 0（无任何可锚定行，与
    // oh-my-pi 的 NO_FULL_LINE 同义），而不是把整文件当作「无出处记录」放行。
    if (seen.length === 0) seen.push(0);
    const tag = edit.record(path, seen);  // 引擎读盘登记（与编辑侧同一读取语义）
    const header = tag === null ? "[" + path + "]" : "[" + path + "#" + tag + "]";
    if (rows.length === 0) {
      return { output: header + "\n[no content: " + path + " from line " + start + "]" };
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
// 响应首行返回新内容的 [path#tag] 头（Authored：整文件都是模型写的，之后可编辑任意行）。

interface WriteArgs {
  path: string;
  content: string;
}

defineTool({
  name: "Write",
  description:
    "Write content to a file, overwriting it (parent dirs auto-created). " +
    "Output's first line is the fresh `[<abs-path>#<tag>]` header (usable by Edit), followed by " +
    "the absolute path and byte count.",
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
    // 铸 tag 并登记为 Authored（整文件由模型写入）。
    let header = "";
    try {
      const tag = edit.record(path, null, args.content);
      if (tag !== null) header = "[" + path + "#" + tag + "]\n";
    } catch {
      header = "";  // 铸 tag 失败不影响已完成的写入
    }
    return { output: header + "Wrote file: " + path + " (" + utf8Bytes(args.content) + " bytes)" };
  },
});

// ---- Edit：hashline patch（对齐 oh-my-pi；机制在 engine:edit，本文件只管策略与错误面） ----
// input 是整个 patch：每个文件一个 `[<abs-path>#<tag>]` section（可多文件），tag 来自最新
// read/write/grep 的头。路径与 tag 只在头里（没有可漏的顶层字段）。响应是每个文件的
// `[path#newtag]` + 以新行号编号的预览行（`N:text`，被删行 `-N:text`），模型据此直接连编
// 下一发编辑（RE-GROUND AFTER EVERY EDIT）。

interface EditArgs {
  input: string;
}

const HEADER_RE = /^\[([^#\]]+)#([0-9A-Fa-f]{6})\]\s*$/;
const MV_RE = /^MV\s+(.+?)\s*$/;

// patch 里的全部落盘目标（section 路径 + MV 目标），供调度与 Sandbox 围栏用。
function patchTargets(input: string): string[] {
  const out: string[] = [];
  for (const raw of input.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    const h = HEADER_RE.exec(line);
    if (h) {
      out.push(h[1].replace(/^["']|["']$/g, ""));
      continue;
    }
    const mv = MV_RE.exec(line);
    if (mv) out.push(mv[1].replace(/^["']|["']$/g, ""));
  }
  return out;
}

// 模型可见的文法参考（与 oh-my-pi hashline 紧凑版同步；6-hex tag；无块操作）。
const PATCH_DOC =
  "Hashline patch. Use only lines visible in the latest `read`/`write`/`grep` output; elisions " +
  "(`…`) and undisplayed lines are UNSEEN and will be rejected.\n" +
  "Each file: a `[PATH#TAG]` section header (paste the exact header from that file's latest " +
  "read/write/grep; TAG is a 6-hex snapshot, REQUIRED; new files: `write`), then hunks:\n" +
  "- `PUT N.=M:` replace original inclusive lines N–M with `+TEXT` body rows (`N.=N` for one line).\n" +
  "- `PUT <N:` insert body before line N (`PUT <1:` = file head); `PUT >N:` insert after line N; " +
  "`PUT >$:` append.\n" +
  "- `CUT N.=M` delete lines N–M and capture them, optionally as `@name`; `PUT <N @name` / " +
  "`PUT >N @name` / `PUT N.=M @name` paste a register (named registers persist across calls; " +
  "an unlabeled `CUT` feeds the next bare `PUT <N` / `PUT >N` in the same patch). Register " +
  "pastes have NO body.\n" +
  "- `MV DEST` (after line hunks) writes the result to DEST and removes the source; `REM` deletes " +
  "the file.\n" +
  "Body rows: `+TEXT` verbatim including indent; a lone `+` is a blank line. Never `-old`, bare, " +
  "or `N:text` read rows. Literal leading `-`/`+`: `+- item` / `++ item`; a line that itself " +
  "looks like an op must be escaped `+\\PUT …` (an unescaped `+PUT …` is REJECTED, never written " +
  "as text).\n" +
  "Rules: numbers are original lines and never shift across hunks; tight ranges (changed lines " +
  "only, split nonadjacent changes, pure additions use gap PUT); after EVERY edit the tag and " +
  "numbers change — take the next numbers from the edit response (numbered rows) or a fresh " +
  "read; on a stale tag the engine re-anchors through unchanged lines, otherwise it rejects " +
  "with the current tag and the rows around your anchors.\n" +
  "Example:\n" +
  "[/Users/me/proj/main.py#A55789]\n" +
  "PUT 37.=38:\n" +
  "+    if args.command == \"add\":\n" +
  "+        handler.add(args.title)\n" +
  "PUT >40:\n" +
  "+    return handler.result()";

defineTool({
  name: "Edit",
  description:
    "Edit existing files via a hashline patch (line-anchored ops + content-tag validation + " +
    "seen-line guard + stale-tag recovery; all-or-nothing across files, crash-atomic writes). " +
    "See the input field docs for the grammar. Output per file: a fresh `[<abs-path>#<newtag>]` " +
    "header (the anchor for your next edit) followed by preview rows numbered with the NEW line " +
    "numbers (`N:text`; removed rows as `-N:text`).",
  input_schema: {
    type: "object",
    properties: {
      input: { type: "string", description: PATCH_DOC },
    },
    required: ["input"],
  },
  isReadOnly: false,
  extractPaths: (args: EditArgs) => patchTargets(args.input),
  async execute(args: EditArgs): Promise<ToolResult> {
    let input = args.input;
    if (typeof input !== "string" || input === "") {
      return err("Edit: `input` (the hashline patch text) is required");
    }
    // 访问围栏（M8-b）：Sandbox 模式把 writable roots 交给引擎——围栏按解析后的真实落盘目标
    // （含按 tag 重绑定的源路径、MV 目标）在引擎侧判定，JS 侧对 patch 字面路径的检查不能替代
    // （字面路径可能被重绑定改变）。越界 → 引擎抛拒绝文案，不解析/不落盘。
    const opts = isSandbox() ? { writableRoots: writableRoots() } : undefined;
    let r: { text: string };
    try {
      r = edit.edit(input, opts);
    } catch (e) {
      // 拒绝 / 解析 / IO 错误（engine:edit 抛可捕获 PlainError，文案面向模型）→ 工具错误面。
      return err("Edit: " + e);
    }
    return { output: r.text };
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
// 输出按文件分组：`[<abs-path>#<tag>]` 头 + 命中行 `N:content`（与 Read 同形，可直接作为 Edit
// 的锚头）。每个命中文件在快照库登记为「只看过命中行」（列截断的行不算看过）——之后 Edit
// 锚定到未命中的行会被 seen 守卫拒绝并回赠内容。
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

interface WalkFile {
  absPath: string;
  rel: string;
  text: string;
}

// 递归遍历普通文件，逐个 visit(file)；visit 返回 "stop" 即剪枝。
// 协程化：每层目录与每 16 个文件 await sleep(0)，重置中断 SLA 时钟。
async function walkFiles(
  dir: string,
  rel: string,
  visit: (f: WalkFile) => "stop" | undefined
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
      if (visit({ absPath: childAbs, rel: childRel, text }) === "stop") return "stop";
    }
  }
}

defineTool({
  name: "Grep",
  description:
    "Search file contents with a JS RegExp (per-line). Recursively walks path (default cwd); " +
    "a file path searches that file only. Output is grouped per file: a `[<abs-path>#<tag>]` " +
    "header (usable as an Edit anchor) followed by the hit rows `N:content` (1-based). Only hit " +
    "lines count as seen for Edit. Skips large (>512KiB) and binary-ish files; default limit " +
    "100 matches. gitignore not respected.",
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

    let limited = false;
    const sections: string[] = [];
    const visit = ({ absPath, text }: WalkFile): "stop" | undefined => {
      const lines = text.split("\n");
      const rows: string[] = [];
      const seen: number[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        const cut = lines[i].length > GREP_MAX_COLS;
        const content = cut ? lines[i].slice(0, GREP_MAX_COLS) + "…" : lines[i];
        rows.push((i + 1) + ":" + content);
        if (!cut) seen.push(i + 1);  // 列截断的行未完整展示，不登记为 seen
        if (rows.length >= limit) {
          limited = true;
          break;
        }
      }
      if (rows.length === 0) return;
      let header = "[" + absPath + "]";
      try {
        header = "[" + absPath + "#" + edit.record(absPath, seen) + "]";
      } catch { /* 铸 tag 失败只影响头的 anchor 价值 */ }
      sections.push(header + "\n" + rows.join("\n"));
      return limited ? "stop" : undefined;
    };

    if (info.isFile) {
      let text: string;
      try {
        text = fs.read_file(root);
      } catch (e) {
        return err("Grep: cannot read " + root + ": " + e);
      }
      visit({ absPath: root, rel: root.slice(root.lastIndexOf("/") + 1), text });
    } else {
      await walkFiles(root, "", visit);
    }

    if (sections.length === 0) return { output: "No matches found" };
    let out = sections.join("\n");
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

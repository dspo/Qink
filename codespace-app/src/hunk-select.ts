/**
 * hunk 行级选择的补丁构造（纯函数，bun test 直测，不碰 React / 桥）。
 *
 * DiffView 的工作树/暂存 diff 里，用户可展开一个 hunk 勾选要暂存的 +/- 行
 * （context 行不可选）。buildLineSelectionHunk 把原始 raw hunk（extractRawHunks
 * 的段，含 @@ 头）裁剪成「仅含选中行」的合法 hunk 补丁，透传 gitStageHunk：
 *  - 选中的 + / - 行原样保留；
 *  - 未选中的 + 行删除（不进暂存区）；
 *  - 未选中的 - 行转 context（旧侧内容保留，删除不进暂存区）；
 *  - context 行原样保留（防御性补空格前缀）；
 *  - "\ No newline at end of file" note 行只在其前一源行按原前缀保留时才保留
 *    （前一行被删 / 转 context 后 note 的归属已失真，丢弃防 apply 误判）；
 *  - @@ 行数从 body 重算（宿主 git apply --recount 也会重算，双保险）：
 *    旧侧 = context + 全部 - 行（未选 - 转 context 仍占旧侧，恒等原值）；
 *    新侧 = context + 未选 -（转 context）+ 选中 +；新侧空且原非空时按
 *    unified 约定起点前移一行（纯删除补丁 +a,0）。
 * 无任何选中 +/- 行 → null（无可暂存内容，调用方不发请求）。
 */
import { HUNK_HEADER } from "./git";

export type HunkBodyKind = "add" | "del" | "context" | "note";

export interface HunkBodyLine {
  /** body 内 0-based 序号（@@ 头之后，含 context/add/del/note；与 DiffBody 的行对齐） */
  index: number;
  kind: HunkBodyKind;
  /** 原始行（含 +/-/空格/反斜杠前缀） */
  raw: string;
}

export interface SplitHunk {
  /** 原始 @@ 头行 */
  header: string;
  body: HunkBodyLine[];
}

/** 拆 raw hunk 为头 + body 行；非 @@ 头开头 → null（与 gitStageHunk 契约一致） */
export function splitHunk(rawHunk: string): SplitHunk | null {
  if (!rawHunk) return null;
  const lines = rawHunk.split("\n");
  // 末尾换行产生的空尾巴不是补丁行（与 extractRawHunks 同纪律）
  if (lines[lines.length - 1] === "") lines.pop();
  const header = lines[0];
  if (header === undefined || !HUNK_HEADER.test(header)) return null;
  const body: HunkBodyLine[] = [];
  for (let index = 0; index < lines.length - 1; index += 1) {
    const raw = lines[index + 1]!;
    const kind: HunkBodyKind = raw.startsWith("+")
      ? "add"
      : raw.startsWith("-")
        ? "del"
        : raw.startsWith("\\")
          ? "note"
          : "context";
    body.push({ index, kind, raw });
  }
  return { header, body };
}

/** hunk 内可勾选的行（+/- 行；context/note 不可选） */
export function selectableHunkLines(rawHunk: string): HunkBodyLine[] {
  return splitHunk(rawHunk)?.body.filter((line) => line.kind === "add" || line.kind === "del") ?? [];
}

/**
 * 构造「仅含选中行」的 hunk 补丁。selected 是 body 行序号集合（splitHunk 的
 * index，只对 +/- 行有意义）。无选中 +/- 行 / 非法 hunk → null。
 * 返回文本以 \n 结尾（git apply 要求补丁以换行结束）。
 */
export function buildLineSelectionHunk(rawHunk: string, selected: ReadonlySet<number>): string | null {
  const split = splitHunk(rawHunk);
  if (!split) return null;
  const hasSelection = split.body.some(
    (line) => (line.kind === "add" || line.kind === "del") && selected.has(line.index),
  );
  if (!hasSelection) return null;
  const header = HUNK_HEADER.exec(split.header);
  if (!header) return null;
  const oldStart = Number(header[1]);
  const oldCountOrig = header[2] === undefined ? 1 : Number(header[2]);
  const newStart = Number(header[3]);
  const newCountOrig = header[4] === undefined ? 1 : Number(header[4]);
  // 头行闭合 @@ 之后的函数上下文注记原样保留（git apply 忽略）
  const suffix = split.header.slice(header[0].length);
  const out: string[] = [];
  let oldCount = 0;
  let newCount = 0;
  // 前一源行是否按原前缀保留（note 行的去留依据）
  let prevKeptOriginal = false;
  for (const line of split.body) {
    if (line.kind === "note") {
      if (prevKeptOriginal) out.push(line.raw);
      continue;
    }
    if (line.kind === "context") {
      // 防御：有些工具剥掉 context 的空格前缀（空行），补回合法前缀
      out.push(line.raw.startsWith(" ") ? line.raw : ` ${line.raw}`);
      oldCount += 1;
      newCount += 1;
      prevKeptOriginal = true;
      continue;
    }
    const isSelected = selected.has(line.index);
    if (line.kind === "add") {
      if (isSelected) {
        out.push(line.raw);
        newCount += 1;
        prevKeptOriginal = true;
      } else {
        prevKeptOriginal = false;
      }
      continue;
    }
    // del：选中保留删除；未选转 context（旧侧内容保留）
    oldCount += 1;
    if (isSelected) {
      out.push(line.raw);
      prevKeptOriginal = true;
    } else {
      out.push(` ${line.raw.slice(1)}`);
      newCount += 1;
      prevKeptOriginal = false;
    }
  }
  // 旧侧行数恒等于原值（未选 - 转 context 仍占旧侧）；新侧空且原非空时
  // 按 unified 约定起点前移一行（此时必无 context / 转 context 行，起点即头值）
  const newStartOut = newCount === 0 && newCountOrig > 0 ? newStart - 1 : newStart;
  const headerOut = `@@ -${oldStart},${oldCount} +${newStartOut},${newCount} @@${suffix}`;
  return [headerOut, ...out].join("\n") + "\n";
}

/**
 * Git 合并冲突的纯解析 / 拼接（clean-room 自实现，不认识 React / 桥，
 * bun test 直接测）：
 *  - parseConflicts：把含冲突标记的文件文本切成 text / conflict 段。
 *    标记按**整行**判定（行首 7 个标记字符 + 行尾或空格后缀）：
 *    `<<<<<<< label` / `||||||| label`（diff3 base，可选）/ `=======`
 *    （分隔行无后缀）/ `>>>>>>> label`。label（分支名 / 标签）原样保留
 *    供 UI 展示。各段保留原始行（含行尾 \n / \r\n），拼接可无损还原。
 *    残缺块（EOF 前未闭合）防御性回落为普通文本——原文一字不损。
 *  - buildResolved：按每个冲突块的选择拼接解决后全文。both = ours +
 *    theirs 顺序（ours 无尾换行时补一个 \n 再接 theirs）；manual = 用户
 *    编辑文本原样；未选择（null）= 保留原始冲突块（含标记），UI 据此
 *    在全部选完前禁用「应用」。
 */

export interface TextSegment {
  type: "text";
  text: string;
}

export interface ConflictSegment {
  type: "conflict";
  /** 当前侧（<<<<<<< 与 ||||||| / ======= 之间）原始行 */
  ours: string;
  /** 传入侧（======= 与 >>>>>>> 之间）原始行 */
  theirs: string;
  /** diff3 base 段（||||||| 与 ======= 之间）；非 diff3 风格为 null */
  base: string | null;
  /** <<<<<<< 标记行后缀（分支名 / 标签）；无后缀为空串 */
  oursLabel: string;
  /** >>>>>>> 标记行后缀 */
  theirsLabel: string;
  /** 冲突块原文（含全部标记行）：未选择时的保底拼接 */
  raw: string;
}

export type MergeSegment = TextSegment | ConflictSegment;

/** 一个冲突块的解决选择；manual 携带用户编辑文本 */
export type MergeChoice =
  | { kind: "ours" }
  | { kind: "theirs" }
  | { kind: "both" }
  | { kind: "manual"; text: string };

/** 行内容（剥掉行尾 \n / \r\n，标记判定用；原始行另存保留换行） */
function bareLine(raw: string): string {
  const noLf = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  return noLf.endsWith("\r") ? noLf.slice(0, -1) : noLf;
}

/** 标记行判定：7 个标记字符整行，或后跟空格 + 标签（======= 分隔行无后缀） */
function markerLabel(line: string, marker: string): string | null {
  if (line === marker) return "";
  if (line.startsWith(`${marker} `)) return line.slice(marker.length + 1);
  return null;
}

function isSeparator(line: string): boolean {
  return line === "=======";
}

/**
 * 切分文件文本。无冲突（含空文本）→ 单 text 段（原文）。
 * 冲突块内再遇 <<<<<<< 视为内容行（git 不产生嵌套；残缺时整块回落文本，
 * 内层标记行在后续扫描中还有机会自行成块）。
 */
export function parseConflicts(text: string): MergeSegment[] {
  // 按行切且保留各行行尾（\n / \r\n / EOF 无换行），拼接可无损还原
  const lines = text.match(/[^\n]*\n|[^\n]+/g) ?? [];
  const segments: MergeSegment[] = [];
  let pending: string[] = [];
  const flushText = () => {
    if (pending.length > 0) {
      segments.push({ type: "text", text: pending.join("") });
      pending = [];
    }
  };
  let index = 0;
  while (index < lines.length) {
    const startLabel = markerLabel(bareLine(lines[index]!), "<<<<<<<");
    if (startLabel === null) {
      pending.push(lines[index]!);
      index += 1;
      continue;
    }
    // 试解析一个完整冲突块：ours → (||||||| base)? → ======= → theirs → >>>>>>>
    const ours: string[] = [];
    const base: string[] = [];
    const theirs: string[] = [];
    let inBase = false;
    let inTheirs = false;
    let theirsLabel: string | null = null;
    let cursor = index + 1;
    while (cursor < lines.length) {
      const line = bareLine(lines[cursor]!);
      if (!inTheirs) {
        if (isSeparator(line)) {
          inTheirs = true;
          cursor += 1;
          continue;
        }
        if (!inBase && markerLabel(line, "|||||||") !== null) {
          inBase = true;
          cursor += 1;
          continue;
        }
        (inBase ? base : ours).push(lines[cursor]!);
        cursor += 1;
        continue;
      }
      const endLabel = markerLabel(line, ">>>>>>>");
      if (endLabel !== null) {
        theirsLabel = endLabel;
        break;
      }
      theirs.push(lines[cursor]!);
      cursor += 1;
    }
    if (theirsLabel === null) {
      // 未闭合（EOF）：标记行回落普通文本，从下一行继续扫描
      pending.push(lines[index]!);
      index += 1;
      continue;
    }
    flushText();
    segments.push({
      type: "conflict",
      ours: ours.join(""),
      theirs: theirs.join(""),
      base: inBase ? base.join("") : null,
      oursLabel: startLabel,
      theirsLabel,
      raw: lines.slice(index, cursor + 1).join(""),
    });
    index = cursor + 1;
  }
  flushText();
  if (!segments.some((segment) => segment.type === "conflict")) return [{ type: "text", text }];
  return segments;
}

/** 冲突块数（choices 数组长度 / UI 计数） */
export function conflictCount(segments: readonly MergeSegment[]): number {
  return segments.filter((segment) => segment.type === "conflict").length;
}

/** both 拼接：ours + theirs 顺序；ours 非空且无尾换行时补 \n 分隔 */
function joinBoth(ours: string, theirs: string): string {
  if (!ours) return theirs;
  if (!theirs || ours.endsWith("\n")) return ours + theirs;
  return `${ours}\n${theirs}`;
}

/**
 * 按选择拼接解决后全文。choices 按冲突块序号对齐（第 N 个冲突取
 * choices[N]）；null / 越界 = 未选择，保留该块原文（含标记）。
 * 非冲突 text 段原样保留。
 */
export function buildResolved(segments: readonly MergeSegment[], choices: readonly (MergeChoice | null)[]): string {
  let out = "";
  let conflictIndex = 0;
  for (const segment of segments) {
    if (segment.type === "text") {
      out += segment.text;
      continue;
    }
    const choice = choices[conflictIndex] ?? null;
    conflictIndex += 1;
    if (choice === null) {
      out += segment.raw;
      continue;
    }
    switch (choice.kind) {
      case "ours":
        out += segment.ours;
        break;
      case "theirs":
        out += segment.theirs;
        break;
      case "both":
        out += joinBoth(segment.ours, segment.theirs);
        break;
      case "manual":
        out += choice.text;
        break;
    }
  }
  return out;
}

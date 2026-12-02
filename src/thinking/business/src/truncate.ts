// 工具输出截断（业务层，M14-a）：模型上下文预算护栏。dispatch 在 execute/post-hook
// 之后对最终 output 做一次有界截断（details 不截断；isError 原样保留）；纯函数、确定性、
// 对空/短输入零开销（原样返回，truncated=false）。
//
// 预算语义：
//   maxChars（缺省 30000）— 保留内容的 UTF-16 字符预算；marker 额外计入（不占预算）。
//   maxLines（可选）      — 保留内容的行数上限；与 maxChars 同时生效时取更小者。
//   mode（缺省 "middle"）— head 保头（行序语义：调用开头/文件头）、tail 保尾（错误/结论
//                          通常在末尾）、middle 保头尾并在中间放 omission marker。
// marker："[... N characters truncated ...]"（N = 被省略的字符数），按 mode 置于头后/尾前/
// 头尾之间（单独成行）。切点避免劈开 UTF-16 代理对（不产生孤立代理）。
//
// 该模块不依赖 engine:*（纯 TS 子strate），可直接在沙箱内跑。

/** 缺省字符预算（行数无缺省上限）。 */
export const DEFAULT_MAX_CHARS = 30000;

export interface TruncateOptions {
  /** 保留内容字符预算（缺省 30000；非法值回退缺省）。 */
  maxChars?: number;
  /** 保留内容行数上限（可选；非法值忽略）。 */
  maxLines?: number;
  /** 保留策略（缺省 middle）。 */
  mode?: "head" | "tail" | "middle";
}

export interface TruncateResult {
  /** 截断后文本（未截断时 === 原文本）。 */
  text: string;
  /** 是否发生截断。 */
  truncated: boolean;
  /** 原文本字符数（未截断也给出）。 */
  originalChars: number;
}

type Mode = "head" | "tail" | "middle";

// 预算归一：正有限数向下取整；否则回退（maxLines 缺省 = Infinity）。
function normalizeBudget(raw: number | undefined, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : fallback;
}

// 行数（按 '\n' 切分；空串计 0 行，其余含末尾换行产生的空行）。
function countLines(text: string): number {
  if (text === "") return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

// 保留头 keepLines 行时的字符切点（返回该行之后换行符的下标，即 head 的半开区间上界）。
// keepLines >= 总行数 → text.length。
function headLineEnd(text: string, keepLines: number): number {
  let seen = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      seen++;
      if (seen === keepLines) return i;
    }
  }
  return text.length;
}

// 保留尾 keepLines 行时的字符切点（返回尾部首行起始下标）。keepLines <= 0 → text.length；
// keepLines >= 总行数 → 0。
function tailLineStart(text: string, keepLines: number): number {
  if (keepLines <= 0) return text.length;
  const skip = countLines(text) - keepLines;
  if (skip <= 0) return 0;
  let seen = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      seen++;
      if (seen === skip) return i + 1;
    }
  }
  return 0; // 不可达：skip < 行数 ⇒ 至少存在 skip 个换行
}

// 切点不劈开代理对：end 落在高低代理之间 → 前移一位；start 落在中间 → 后移一位。
function safeEnd(text: string, end: number): number {
  if (end > 0 && end < text.length) {
    const hi = text.charCodeAt(end - 1);
    const lo = text.charCodeAt(end);
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) return end - 1;
  }
  return end;
}

function safeStart(text: string, start: number): number {
  if (start > 0 && start < text.length) {
    const hi = text.charCodeAt(start - 1);
    const lo = text.charCodeAt(start);
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) return start + 1;
  }
  return start;
}

function omissionMarker(omitted: number): string {
  return "[... " + omitted + " characters truncated ...]";
}

/**
 * 按预算截断文本（确定性；空/短输入原样返回且 truncated=false）。
 * 不变式：返回 text 的保留内容不超过 maxChars 字符 / maxLines 行；marker 额外。
 */
export function truncateText(text: string, opts?: TruncateOptions): TruncateResult {
  const originalChars = text.length;
  if (originalChars === 0) return { text, truncated: false, originalChars };

  const maxChars = normalizeBudget(opts?.maxChars, DEFAULT_MAX_CHARS);
  const maxLines = normalizeBudget(opts?.maxLines, Infinity);
  const mode: Mode =
    opts?.mode === "head" || opts?.mode === "tail" || opts?.mode === "middle" ? opts.mode : "middle";

  const lines = countLines(text);
  const overChars = originalChars > maxChars;
  const overLines = lines > maxLines;
  if (!overChars && !overLines) return { text, truncated: false, originalChars };

  // 字符预算切点。
  let headCharEnd = originalChars;
  let tailCharStart = 0;
  if (overChars) {
    if (mode === "head") {
      headCharEnd = safeEnd(text, maxChars);
    } else if (mode === "tail") {
      tailCharStart = safeStart(text, originalChars - maxChars);
    } else {
      const headChars = Math.floor(maxChars / 2);
      const tailChars = maxChars - headChars;
      headCharEnd = safeEnd(text, headChars);
      tailCharStart = safeStart(text, originalChars - tailChars);
    }
  }

  // 行预算切点（未超行预算时保持上面的字符切点）。
  let lineHeadEnd = originalChars;
  let lineTailStart = 0;
  if (overLines) {
    if (mode === "head") {
      lineHeadEnd = headLineEnd(text, maxLines);
    } else if (mode === "tail") {
      lineTailStart = tailLineStart(text, maxLines);
    } else {
      const headLines = Math.ceil(maxLines / 2);
      const tailLines = maxLines - headLines;
      lineHeadEnd = headLineEnd(text, headLines);
      lineTailStart = tailLineStart(text, tailLines);
    }
  }

  let headEnd: number;
  let tailStart: number;
  if (mode === "head") {
    headEnd = Math.min(headCharEnd, lineHeadEnd);
    tailStart = originalChars;
  } else if (mode === "tail") {
    headEnd = 0;
    tailStart = Math.max(tailCharStart, lineTailStart);
  } else {
    headEnd = Math.min(headCharEnd, lineHeadEnd);
    tailStart = Math.max(tailCharStart, lineTailStart);
    // 极端预算下头尾切点可能相遇/交叉：保证不重叠（宁可少保留）。
    if (tailStart < headEnd) tailStart = headEnd;
  }

  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const omitted = originalChars - head.length - tail.length;
  const marker = omissionMarker(omitted);

  const parts: string[] = [];
  if (head !== "") parts.push(head);
  parts.push(marker);
  if (tail !== "") parts.push(tail);
  return { text: parts.join("\n"), truncated: true, originalChars };
}

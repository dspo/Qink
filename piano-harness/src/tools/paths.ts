/**
 * read 工具的路径选择器（oh-my-pi `read` 语义的移植，见 src/tools/README.md）：
 * 行范围写在 `path` 的后缀里，不设独立的 offset/limit 参数——模型重复读同一个
 * 「裸路径」不会在文件里推进，带选择器才会。
 *
 *   notes.txt:50          第 50 行
 *   notes.txt:50-         第 50 行起到文件尾
 *   notes.txt:50-200      第 50–200 行（含）
 *   notes.txt:50+150      第 50 行起 150 行
 *   notes.txt:-60         最后 60 行
 *   notes.txt:5-16,960-973  逗号连接多个范围
 *   notes.txt:19,59       逗号连接的单行
 *   notes.txt:raw         逐字文本：无行号前缀、不设显示宽度上限
 *   notes.txt:2-4:raw / :raw:2-4   两者可组合，顺序不限
 *
 * 解析规则：从右往左剥掉形如选择器的 `:` 段，剩下的是路径；首个 `:` 前是单个字母
 * 且其后是 `\` 或 `/`（Windows 盘符 `C:\…`）不是选择器。任何不像选择器的段都
 * 停止剥离并归回路径——所以含 `:` 的文件名只要尾部不像选择器就原样成立。
 */

export interface LineSpec {
  /** 1-based 起始行。 */
  readonly start: number;
  /** 1-based 结束行（含）；缺省到文件尾。 */
  readonly end?: number;
  /** 从文件尾倒数：`-60` 为最后 60 行；与 start 互斥（此时 start 为 0）。 */
  readonly tail?: number;
  /** `50+150`：start 起 150 行（解析成 end = start + count - 1）。 */
  readonly count?: number;
}

export interface ReadSelector {
  /** 去掉选择器后的路径（原拼写）。 */
  readonly path: string;
  readonly raw: boolean;
  /** 空 = 整个文件。 */
  readonly lines: readonly LineSpec[];
}

const RANGE = /^(?:\d+|\d+-|\d+-\d+|\d+\+\d+|-\d+)$/;
const isRangeToken = (token: string): boolean => token.length > 0 && token.split(",").every((part) => RANGE.test(part));

function parseRange(part: string): LineSpec {
  if (part.startsWith("-")) return { start: 0, tail: Number(part.slice(1)) };
  const plus = part.indexOf("+");
  if (plus !== -1) return { start: Number(part.slice(0, plus)), count: Number(part.slice(plus + 1)) };
  const dash = part.indexOf("-");
  if (dash === -1) return { start: Number(part), end: Number(part) };
  const start = Number(part.slice(0, dash));
  const rest = part.slice(dash + 1);
  return rest === "" ? { start } : { start, end: Number(rest) };
}

/** 解析 `path` 的选择器；没有任何选择器时 `lines` 为空、`raw` 为 false。 */
export function parseReadSelector(input: string): ReadSelector {
  const tokens = input.split(":");
  // Windows 盘符：`C:\path` / `C:/path` 的首两个段归回路径
  const driveLetter = tokens.length >= 2 && /^[A-Za-z]$/.test(tokens[0] ?? "") && /^[\\/]/.test(tokens[1] ?? "");
  const firstFree = driveLetter ? 2 : 1;
  let raw = false;
  const lines: LineSpec[] = [];
  let cut = tokens.length;
  while (cut > firstFree) {
    const token = tokens[cut - 1] ?? "";
    if (token === "raw") {
      raw = true;
      cut -= 1;
      continue;
    }
    if (!isRangeToken(token)) break;
    lines.unshift(...token.split(",").map(parseRange));
    cut -= 1;
  }
  return { path: tokens.slice(0, cut).join(":"), raw, lines };
}

/**
 * 把行规格对齐到 `totalLines` 行的文件：返回 1-based 的 `[start, end]`（含）区间，
 * 升序、去重叠。一个规格也不落（空文件）时为空数组。
 */
export function resolveLineSpecs(specs: readonly LineSpec[], totalLines: number): Array<{ start: number; end: number }> {
  const resolved: Array<{ start: number; end: number }> = [];
  for (const spec of specs) {
    let start = spec.start;
    let end = spec.end;
    if (spec.tail !== undefined) {
      start = Math.max(1, totalLines - spec.tail + 1);
      end = totalLines;
    } else if (spec.count !== undefined) {
      end = start + spec.count - 1;
    }
    start = Math.max(1, start);
    end = Math.min(end ?? totalLines, totalLines);
    if (start <= end) resolved.push({ start, end });
  }
  resolved.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of resolved) {
    const last = merged.at(-1);
    if (last !== undefined && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

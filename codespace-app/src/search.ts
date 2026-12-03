/**
 * 跨文件搜索的数据层：SearchApi（RPC 之上的类型化封装，与 git.ts 同纪律）
 * 与纯函数辅助（结果按文件分组、匹配片段分段高亮）。纯函数不碰 React / 桥，
 * bun test 直接测；dev 夹具的行匹配也复用 searchRegExp（两侧同一语义）。
 */
import type { Rpc } from "./bridge/rpc";
import type { SearchMatch } from "./bridge/types";

// --- SearchApi ---------------------------------------------------------------

export interface SearchOptions {
  /** true = 扩展正则；false = fixed-string（宿主 git grep -F/-E） */
  regex: boolean;
  /** true = 忽略大小写（宿主 git grep -i） */
  caseInsensitive: boolean;
}

export interface SearchOutcome {
  matches: SearchMatch[];
  /** 命中数超 limit 被截断 */
  truncated: boolean;
}

/** gitReplace 成功落账：实际写盘文件数与替换的匹配总数 */
export interface ReplaceOutcome {
  filesChanged: number;
  occurrences: number;
}

export interface SearchApi {
  /** 跨文件搜索（跟踪 + 未跟踪，跳过二进制）；空查询 / 无匹配 = 空 matches；
   * 非法正则等真错误抛 Error */
  search(query: string, options: SearchOptions, limit?: number): Promise<SearchOutcome>;
  /** 跨文件替换（宿主 gitReplace：读→替换→原子写）；replacement 允许空串
   * （删除匹配）；paths 缺省 = 全仓库匹配文件。空 query / 非法正则抛 Error。
   * 写侧不可撤销，调用方须先二次确认 */
  replace(query: string, replacement: string, options: SearchOptions, paths?: string[]): Promise<ReplaceOutcome>;
}

/** ok:false 抛 Error；形状不对抛 Error（与 git.ts 的 checked 同语义） */
function checked(result: unknown, method: string): Record<string, unknown> {
  if (!result || typeof result !== "object") throw new Error(`${method}：应答形状不对`);
  const record = result as Record<string, unknown>;
  if (record.ok === false) throw new Error(String(record.error ?? "未知错误"));
  if (record.ok !== true) throw new Error(`${method}：应答缺少 ok 字段`);
  return record;
}

export function createSearchApi(rpc: Rpc): SearchApi {
  return {
    async search(query, options, limit = 500) {
      const result = checked(
        await rpc.request("search", {
          query,
          regex: options.regex,
          caseInsensitive: options.caseInsensitive,
          limit,
        }),
        "search",
      );
      const matches = Array.isArray(result.matches)
        ? (result.matches as SearchMatch[]).filter(
            (match) =>
              match &&
              typeof match.path === "string" &&
              match.path !== "" &&
              Number.isInteger(match.line) &&
              match.line >= 1 &&
              typeof match.text === "string",
          )
        : [];
      return { matches, truncated: result.truncated === true };
    },
    async replace(query, replacement, options, paths) {
      const params: Record<string, unknown> = {
        query,
        replacement,
        regex: options.regex,
        caseInsensitive: options.caseInsensitive,
      };
      // paths 缺省不发（宿主契约：空 = 全仓库匹配文件）
      if (paths && paths.length > 0) params.paths = paths;
      const result = checked(await rpc.request("gitReplace", params), "gitReplace");
      return {
        filesChanged: typeof result.filesChanged === "number" ? result.filesChanged : 0,
        occurrences: typeof result.occurrences === "number" ? result.occurrences : 0,
      };
    },
  };
}

// --- 结果分组 ----------------------------------------------------------------

export interface SearchGroup {
  path: string;
  matches: SearchMatch[];
}

/** 按文件分组：组序 = 文件首次出现序（宿主 git grep 已按路径排序），
 * 组内按行号升序（稳定排序，同行多条保持原序） */
export function groupSearchResults(matches: readonly SearchMatch[]): SearchGroup[] {
  const byPath = new Map<string, SearchMatch[]>();
  for (const match of matches) {
    const list = byPath.get(match.path);
    if (list) list.push(match);
    else byPath.set(match.path, [match]);
  }
  return [...byPath.entries()].map(([path, list]) => ({
    path,
    matches: [...list].sort((a, b) => a.line - b.line),
  }));
}

// --- 匹配片段高亮 --------------------------------------------------------------

/** 正则元字符转义（fixed-string 查询走正则引擎时的字面量化） */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 查询 → 全局正则（高亮分段与 dev 夹具行匹配共用）。空查询 / 非法正则
 * 返回 null——调用方按「无高亮 / 无匹配」降级，不抛异常。
 */
export function searchRegExp(query: string, regex: boolean, caseInsensitive: boolean): RegExp | null {
  if (!query) return null;
  try {
    return new RegExp(regex ? query : escapeRegExp(query), caseInsensitive ? "gi" : "g");
  } catch {
    return null;
  }
}

export interface MatchSegment {
  text: string;
  /** true = 命中片段（渲染为 <mark>） */
  match: boolean;
}

/** 单行高亮的命中片段上限：病态长行（压缩产物）不至于炸出海量 DOM 节点 */
const MAX_HIGHLIGHTS = 200;

/**
 * 命中行 → 高亮分段（覆盖整行，match:true 的片段是查询命中）。
 * 空行 → []；空查询 / 非法正则 → 整行单段不高亮。零长匹配（如 `a*`）
 * 跳过——没有可高亮的字符，也防分段死循环。
 */
export function highlightMatch(text: string, query: string, regex: boolean, caseInsensitive: boolean): MatchSegment[] {
  if (!text) return [];
  const pattern = searchRegExp(query, regex, caseInsensitive);
  if (!pattern) return [{ text, match: false }];
  const out: MatchSegment[] = [];
  let last = 0;
  let hits = 0;
  for (const found of text.matchAll(pattern)) {
    const hit = found[0];
    if (hit.length === 0) continue;
    const index = found.index ?? 0;
    if (index > last) out.push({ text: text.slice(last, index), match: false });
    out.push({ text: hit, match: true });
    last = index + hit.length;
    hits += 1;
    if (hits >= MAX_HIGHLIGHTS) break;
  }
  if (last < text.length) out.push({ text: text.slice(last), match: false });
  return out;
}

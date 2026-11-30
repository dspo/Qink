/**
 * 会话标题：词汇、派生与仲裁（ 同款：权威状态条目 + 派生投影）。
 *
 * 标题是会话的身份状态，不是字节流装饰：harness 是唯一写者，权威以
 * `zu.session_title` 自定义条目持久在会话文件里（带 source），原生
 * sessionName 只是镜像。四个来源一条优先级链——
 * custom > generated > first_input > default（无条目）：
 *
 * - first_input：首条用户消息的截断，首个 prompt 到达即写，页签立刻有名字；
 * - generated：首轮并发的独立小请求（sidecar.ts），一次会话一次，写回 CAS
 *   只许覆盖 default/first_input；
 * - custom：用户改名，永远赢，此后自动生成永久短路。
 *
 * 中途话题漂移不触发重生成——标题是会话第一印象的持久快照，宁可过时也
 * 不自动变；修正交给显式改名。
 */

export type SessionTitleSource = "default" | "first_input" | "generated" | "custom";

export interface SessionTitleState {
  title: string;
  source: SessionTitleSource;
}

/** 权威条目在会话文件里的 customType */
export const TITLE_ENTRY_TYPE = "zu.session_title";

/** 权威条目的 data 形状（v:1，与 TodoFile 同一惯例） */
export interface SessionTitleEntryData {
  v: 1;
  title: string;
  source: SessionTitleSource;
}

/** generated 可覆盖的来源：generated/custom 一旦落定，窗口永久关闭 */
export const GENERATED_EXPECTED_SOURCES: readonly SessionTitleSource[] = ["default", "first_input"];

const SOURCES: readonly SessionTitleSource[] = ["default", "first_input", "generated", "custom"];

/** 首条消息截断：trim + 空白折叠 + 60 字符（57+省略号）。空输入回空串。
 * 按 code point 计数切片——UTF-16 slice 会切断代理对（emoji 变替换符）。 */
export function titleFromInput(text: string): string {
  const collapsed = text.trim().replace(/\s+/g, " ");
  if (!collapsed) return "";
  const chars = Array.from(collapsed);
  return chars.length <= 60 ? collapsed : `${chars.slice(0, 57).join("")}...`;
}

/** 生成标题净化：trim + 空白折叠 + ≤100 字符；纯空白回 null（保留上一标题）。
 * 同样按 code point 计数，不切代理对。 */
export function sanitizeGeneratedTitle(raw: string): string | null {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed) return null;
  const chars = Array.from(collapsed);
  return chars.length <= 100 ? collapsed : chars.slice(0, 100).join("");
}

/** 解析 sidecar 应答：只认 {"title":"…"} JSON（容忍 ``` 围栏），其余回 null。 */
export function parseGeneratedTitle(text: string): string | null {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const title = (parsed as Record<string, unknown>).title;
  return typeof title === "string" ? sanitizeGeneratedTitle(title) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 不可信条目 data 先验形状：v:1 + 非空标题 + source 在词汇内；宁缺毋滥。 */
export function titleStateOf(data: unknown): SessionTitleState | null {
  if (!isRecord(data) || data.v !== 1) return null;
  const { title, source } = data;
  if (typeof title !== "string" || !title.trim()) return null;
  if (typeof source !== "string" || !SOURCES.includes(source as SessionTitleSource)) return null;
  return { title, source: source as SessionTitleSource };
}

/** 扫会话条目取最新权威状态（最后一条形状合法的赢）。 */
export function latestTitleState(entries: readonly unknown[]): SessionTitleState | null {
  let latest: SessionTitleState | null = null;
  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== TITLE_ENTRY_TYPE) continue;
    const state = titleStateOf(entry.data);
    if (state) latest = state;
  }
  return latest;
}

/**
 * CAS 仲裁：next 来源能否覆盖 current。custom 永远赢；first_input 只在尚无
 * 标题时写；generated 只在 default/first_input 窗口内。写回前必须重查——
 * sidecar 在途期间用户可能已改名。
 */
export function acceptsSource(current: SessionTitleState | null, next: SessionTitleSource): boolean {
  if (next === "custom") return true;
  if (next === "first_input") return current === null;
  if (next === "generated") return current === null || GENERATED_EXPECTED_SOURCES.includes(current.source);
  return false;
}

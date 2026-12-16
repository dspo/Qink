// 流式工具参数 JSON 容错层（业务层，M20）：模型 tool_use 的参数以 input_json_delta
// 分片到达，累积串可能因输出截断、传输丢字节或 provider 方言差异而在尾部残缺。
// 本模块提供三个纯函数（无 engine:* 依赖，可直接在沙箱内跑）：
//   repairPartialJson — 把残缺尾部**结构性地**补成合法 JSON：闭合未完成的字符串
//                       （处理转义）、按逆序闭合未闭合的数组/对象、丢弃尾部半截
//                       token（悬空逗号 / 半截键 / 无值键值对 / 裸垃圾）；
//   parseToolArgs     — 严格 JSON.parse 优先；失败后退回修复解析；仍不可救则返回
//                       错误面（调用方据此**不执行**工具，绝不带垃圾参数执行）；
//   previewToolArgs   — 流式预览：对**仍在累积**的参数串做尽力解析（同上但失败 → undefined），
//                       仅供 UI/观测展示，**绝不**参与执行决策（执行只认收束后的 parseToolArgs）。
// 安全边界：修复不猜测缺失语义（丢掉的 fragment 不会被虚构），且修复层自身绝不上抛
// （任何输入都返回确定性字符串或空串）；是否执行由 agent loop 依据 parseToolArgs 决定。
// 注意：工具参数属于 assistant 内容，不是请求前缀（§20），修复不影响已缓存前缀。

/** parseToolArgs 的结果：ok=false 时不携带任何 value（调用方必须拒绝执行）。 */
export type ToolArgsParse =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

/** 一条仍在流式累积或已闭合的工具调用（按 contentIndex 配对块身份）。 */
export interface ToolCallDraft {
  contentIndex: number;
  id: string;
  name: string;
  argsJson: string;
}

/** 流式参数预览快照（只读观察面，ToolCallAccumulator.preview 返回）：此刻累积串的尽力解析结果。 */
export interface ToolCallPreview {
  contentIndex: number;
  id: string;
  name: string;
  /** 当前可解析的 JSON 值（结构修复后 JSON.parse 的值，**通常为对象**；空串/尚无键值对为 `{}`）。 */
  args: unknown;
}

/**
 * 流式工具调用累积器：按 contentIndex 归并 start/delta/end。
 * 事件块可以交错（OpenAI Chat 并行 tool_calls：start0…start1…end0…end1），
 * 不能假设单游标嵌套；finish() 按 contentIndex 升序返回，未闭合块兜底追加不静默丢失。
 */
export class ToolCallAccumulator {
  private readonly open = new Map<number, ToolCallDraft>();
  private readonly done: ToolCallDraft[] = [];

  start(contentIndex: number, id: string, name: string): void {
    this.open.set(contentIndex, { contentIndex, id, name, argsJson: "" });
  }

  delta(contentIndex: number, text: string): void {
    const cur = this.open.get(contentIndex);
    if (cur !== undefined) cur.argsJson += text;
  }

  end(contentIndex: number): void {
    const cur = this.open.get(contentIndex);
    if (cur === undefined) return;
    this.done.push(cur);
    this.open.delete(contentIndex);
  }

  /**
   * 流式参数预览（观察/展示用，绝不参与执行决策）：对 contentIndex 对应的块（在飞或已闭合）做
   * 当前累积串的最佳努力解析（previewToolArgs）。未知块或当前前缀不可解析 → undefined。
   * 每次调用对**当前**累积串做一遍修复解析（O(len)）——调用方应按需调用（如新字节跨过阈值、
   * 或块收束时）；逐 delta 全量重解析是 O(n²)，长参数流上会拖慢事件循环（QuickJS interrupt SLA）。
   * 收束后的最终值仍以 parseToolArgs 为准（完整合法 JSON 上两者一致；片段上是尽力而为的中间态）。
   */
  preview(contentIndex: number): ToolCallPreview | undefined {
    const cur = this.open.get(contentIndex) ?? this.done.find((d) => d.contentIndex === contentIndex);
    if (cur === undefined) return undefined;
    const args = previewToolArgs(cur.argsJson);
    if (args === undefined) return undefined;
    return { contentIndex: cur.contentIndex, id: cur.id, name: cur.name, args };
  }

  /** 收束：未闭合块（异常/非标网关）按 index 兜底追加，整体按 contentIndex 排序。 */
  finish(): ToolCallDraft[] {
    for (const [index, cur] of [...this.open.entries()].sort((a, b) => a[0] - b[0])) {
      this.done.push(cur);
      this.open.delete(index);
    }
    return [...this.done].sort((a, b) => a.contentIndex - b.contentIndex);
  }
}

/** 嵌套深度护栏：超深输入按「丢弃该层尾部」收敛，避免递归栈耗尽。 */
const MAX_DEPTH = 256;

/** JSON 字符串内合法的单字符转义（不含 \uXXXX，后者单独校验）。 */
const SIMPLE_ESCAPES = '"\\/bfnrt';

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

/**
 * 尽力把残缺 JSON 尾部补成可解析文本。确定性、不抛异常。
 * 已合法（JSON.parse 成功）的输入原样返回；无法救回任何结构时返回 ""（调用方的
 * JSON.parse("") 会失败 → 拒绝，而不是把垃圾当参数）。输出不含多余空白。
 */
export function repairPartialJson(partial: string): string {
  if (partial === "") return "";
  try {
    JSON.parse(partial);
    return partial; // 已平衡：原样返回（保留空白/数字写法）
  } catch {
    // 进入容错修复
  }
  try {
    const repairer = new Repairer(partial);
    return repairer.parseDocument() ? repairer.output : "";
  } catch {
    return ""; // 容错层兜底：自身缺陷也不得让调用方拿到异常
  }
}

/**
 * 解析一条工具调用最终累积的参数串。
 * - 空/纯空白 → {ok:true, value:{}}（模型未给参数，等价于空对象）；
 * - 严格 JSON 成功 → 原值；
 * - 否则修复后再解析，成功 → 修复后的值；
 * - 仍失败 → {ok:false, error}（agent loop 合成失败 tool_result，不执行工具）。
 */
export function parseToolArgs(accumulated: string): ToolArgsParse {
  if (accumulated.trim() === "") return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(accumulated) };
  } catch (strictError) {
    try {
      return { ok: true, value: JSON.parse(repairPartialJson(accumulated)) };
    } catch {
      const detail = strictError instanceof Error ? strictError.message : String(strictError);
      return { ok: false, error: "malformed tool arguments: " + detail };
    }
  }
}

/**
 * 流式参数预览：把**尚未完整**的参数累积串尽力解析为 JSON 值（通常为对象；结构修复后 JSON.parse）。
 * 空串 → `{}`；此刻不可解析 → undefined。确定性、不抛。每次调用 O(len)。
 * 仅用于展示/观测（UI 实时参数预览 / 参数损坏早发现）；执行路径永远走收束后的
 * parseToolArgs——本函数的结果不得用于执行决策。
 */
export function previewToolArgs(partial: string): unknown | undefined {
  const parsed = parseToolArgs(partial);
  return parsed.ok ? parsed.value : undefined;
}

/**
 * 单次扫描式修复器：只把**完整解析出的 token**写入 output，因此回滚（丢弃尾部
 * fragment）只需截断 output 长度。对象/数组的逗号延迟到下一个元素确定可解析时才写入，
 * 天然不产生悬空逗号；键与值整体成功后才保留，半截键值对整体丢弃。
 */
class Repairer {
  private readonly text: string;
  private readonly length: number;
  private pos = 0;
  private depth = 0;
  private readonly parts: string[] = [];

  constructor(text: string) {
    this.text = text;
    this.length = text.length;
  }

  /** 已生成的可解析文本（仅 parseDocument 成功后读取）。 */
  get output(): string {
    return this.parts.join("");
  }

  /** 顶层：解析一个值；值之后的残余垃圾一律丢弃（修复只承诺可解析前缀）。 */
  parseDocument(): boolean {
    this.skipWhitespace();
    if (this.pos >= this.length) return false;
    return this.parseValue();
  }

  private parseValue(): boolean {
    this.skipWhitespace();
    if (this.pos >= this.length) return false;
    const c = this.text[this.pos];
    if (c === "{") return this.parseObject();
    if (c === "[") return this.parseArray();
    if (c === '"') return this.parseStringValue();
    if (c === "t" || c === "f" || c === "n") return this.parseLiteral();
    if (c === "-" || isDigit(c)) return this.parseNumber();
    return false;
  }

  private parseObject(): boolean {
    if (this.depth >= MAX_DEPTH) return false;
    this.depth++;
    this.pos++; // '{'
    this.parts.push("{");
    let first = true;
    for (;;) {
      this.skipWhitespace();
      if (this.pos >= this.length) break; // 尾部未闭合：补 '}'
      if (this.text[this.pos] === "}") {
        this.pos++;
        break;
      }
      const entryMark = this.parts.length;
      if (!first) this.parts.push(",");
      const key = this.readString();
      if (key === null || !key.closed) {
        // 非字符串键或 EOF 半截键：丢弃该 fragment，闭合对象（半截键不虚构值）。
        this.parts.length = entryMark;
        break;
      }
      this.parts.push(key.text);
      this.skipWhitespace();
      if (this.pos >= this.length || this.text[this.pos] !== ":") {
        // 键后缺冒号：整个键值对作废。
        this.parts.length = entryMark;
        break;
      }
      this.pos++; // ':'
      this.parts.push(":");
      if (!this.parseValue()) {
        // 键后无可解析值（EOF / 垃圾）：丢弃这对键值，闭合对象。
        this.parts.length = entryMark;
        break;
      }
      first = false;
      this.skipWhitespace();
      if (this.pos >= this.length) break;
      if (this.text[this.pos] === "}") {
        this.pos++;
        break;
      }
      if (this.text[this.pos] === ",") {
        this.pos++;
        continue; // 逗号不落盘：下一轮确认有合法键值时才写
      }
      break; // 值后裸垃圾：丢弃并闭合
    }
    this.parts.push("}");
    this.depth--;
    return true;
  }

  private parseArray(): boolean {
    if (this.depth >= MAX_DEPTH) return false;
    this.depth++;
    this.pos++; // '['
    this.parts.push("[");
    let first = true;
    for (;;) {
      this.skipWhitespace();
      if (this.pos >= this.length) break; // 尾部未闭合：补 ']'
      if (this.text[this.pos] === "]") {
        this.pos++;
        break;
      }
      const itemMark = this.parts.length;
      if (!first) this.parts.push(",");
      if (!this.parseValue()) {
        // 半截/垃圾元素：丢弃该元素，闭合数组。
        this.parts.length = itemMark;
        break;
      }
      first = false;
      this.skipWhitespace();
      if (this.pos >= this.length) break;
      if (this.text[this.pos] === "]") {
        this.pos++;
        break;
      }
      if (this.text[this.pos] === ",") {
        this.pos++;
        continue;
      }
      break; // 元素后裸垃圾：丢弃并闭合
    }
    this.parts.push("]");
    this.depth--;
    return true;
  }

  private parseStringValue(): boolean {
    const token = this.readString();
    if (token === null) return false;
    this.parts.push(token.text);
    return true;
  }

  /**
   * 从当前位置的引号起读取字符串 token。返回值 text 可直接写入输出：
   * 完整字符串原样；EOF 截断时补闭合引号（半截 \uXXXX / 悬空反斜杠 / 非法转义
   * 截到其起点前，不虚构转义内容）。closed 标记输入里是否真有闭合引号——
   * 键位置据此决定丢弃半截键，值位置则采用补全后的字符串。
   */
  private readString(): { text: string; closed: boolean } | null {
    if (this.text[this.pos] !== '"') return null;
    const start = this.pos;
    let i = start + 1;
    while (i < this.length) {
      const c = this.text[i];
      if (c === '"') {
        this.pos = i + 1;
        return { text: this.text.slice(start, i + 1), closed: true };
      }
      if (c === "\\") {
        const escape = this.text[i + 1];
        if (escape === undefined) break; // EOF 悬空反斜杠：丢弃
        if (escape === "u") {
          const hex = this.text.slice(i + 2, i + 6);
          if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) break; // 半截/非法 unicode 转义
          i += 6;
          continue;
        }
        if (SIMPLE_ESCAPES.includes(escape)) {
          i += 2;
          continue;
        }
        break; // 非法转义：截到反斜杠前
      }
      if (c.charCodeAt(0) < 0x20) break; // 原始控制字符非法：截断
      i++;
    }
    // EOF 截断：保留已扫描的合法内容并补闭合引号（调用方按上下文取舍）。
    this.pos = this.length;
    return { text: this.text.slice(start, i) + '"', closed: false };
  }

  private parseLiteral(): boolean {
    const rest = this.text.slice(this.pos);
    for (const literal of ["true", "false", "null"]) {
      if (rest.startsWith(literal)) {
        this.parts.push(literal);
        this.pos += literal.length;
        return true;
      }
    }
    // EOF 处半截字面量：补全为完整字面量（true/false/null 前缀无歧义）。
    for (const literal of ["true", "false", "null"]) {
      if (literal.startsWith(rest) && rest.length > 0) {
        this.parts.push(literal);
        this.pos = this.length;
        return true;
      }
    }
    return false;
  }

  // 按 JSON number 文法的**最长合法前缀**取值：半截小数/指数回退（不吞 '.'/'e'），
  // 冒号后的裸字符合法前缀即数字（例如 "12." → 12），残余由上层按垃圾丢弃。
  private parseNumber(): boolean {
    const start = this.pos;
    let i = start;
    if (this.text[i] === "-") i++;
    if (i >= this.length) return false;
    const head = this.text[i];
    if (head === "0") {
      i++;
    } else if (head >= "1" && head <= "9") {
      while (i < this.length && isDigit(this.text[i])) i++;
    } else {
      return false;
    }
    if (this.text[i] === ".") {
      const dot = i;
      i++;
      const fractionStart = i;
      while (i < this.length && isDigit(this.text[i])) i++;
      if (i === fractionStart) i = dot; // 半截小数（"12." / "12.e"）：丢掉点号
    }
    if (this.text[i] === "e" || this.text[i] === "E") {
      const exponentStart = i;
      i++;
      if (this.text[i] === "+" || this.text[i] === "-") i++;
      const digitsStart = i;
      while (i < this.length && isDigit(this.text[i])) i++;
      if (i === digitsStart) i = exponentStart; // 半截指数（"1e" / "1e+"）：丢掉指数
    }
    this.parts.push(this.text.slice(start, i));
    this.pos = i;
    return true;
  }

  private skipWhitespace(): void {
    while (this.pos < this.length) {
      const c = this.text[this.pos];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") {
        this.pos++;
        continue;
      }
      return;
    }
  }
}
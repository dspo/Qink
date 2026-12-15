/**
 * 算式解释器——qink-plugin-shell 演示后端的全部业务：词法 + 递归下降，
 * 不用 eval / new Function。宿主发来的是用户在 sheet 里敲的任意文本，只能
 * 当数据算，不能当代码跑。
 *
 * 文法（经典表达式文法，优先级与结合性由产生式层次给出）：
 *
 *   expr    := term (('+' | '-') term)*     左结合：10 - 4 - 3 = 3
 *   term    := unary (('*' | '/') unary)*   左结合：100 / 10 / 2 = 5
 *   unary   := ('+' | '-') unary | primary
 *   primary := NUMBER | '(' expr ')'
 *
 * 一元号挂在 term 之下而非 expr 之上：`2 * -3` 才合法，且 `-5 / 2` 读作
 * `(-5) / 2`——负号绑定紧于乘除，`-2 * -3` 同理。
 *
 * 数值语义：全部用 IEEE double（number）。整数运算在 ±2^53 内精确；小数是
 * 二进制浮点——`0.1 + 2` 得 2.1，而 `0.1 + 0.2` 得 0.30000000000000004，
 * 这是浮点语义不是 bug，演示不做十进制有理数运算。结果文本取
 * String(number)：JavaScript 的最短往返表示天然去尾零（2.50 → 2.5、
 * 2.0 → 2、-0 → 0）；超出 double 范围（如几百位整数相乘）报溢出而不是
 * 回 "Infinity"。
 *
 * 词法只认 `数字[.数字]`：`.5` 与 `1.` 都拒——小数点两侧必须有数字，
 * 落单的「.」按意外字符报。空白（含制表符）任意穿插，全空白 = 算式为空。
 * 错误位置按码点计、1 起，直接可展示给用户。
 */

/** 词法单元。运算符与括号以自身字面为 kind；end 是哨兵（简化越界判断） */
type Token =
  | { readonly kind: "number"; readonly value: number; readonly text: string; readonly pos: number }
  | { readonly kind: "+" | "-" | "*" | "/" | "(" | ")"; readonly pos: number }
  | { readonly kind: "end"; readonly pos: number };

/** 报错用的词面：数字给原文（保留用户写的 2.50），其余即 kind */
function tokenText(token: Token): string {
  return token.kind === "number" ? token.text : token.kind;
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

/** 空白：按码点字符判（与位置计数同口径） */
function isWhitespace(ch: string): boolean {
  return /\s/.test(ch);
}

function tokenize(expression: string): Token[] {
  // 按码点拆分：位置与用户看到的「第几个字符」一致，非 BMP 字符不被拆成代理对
  const chars = Array.from(expression);
  const tokens: Token[] = [];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (isDigit(ch)) {
      const start = i;
      while (i < chars.length && isDigit(chars[i])) i += 1;
      // 小数部分：仅当「.」后紧跟数字才消费；「1.」的落单「.」留给下一轮报意外字符
      if (chars[i] === "." && isDigit(chars[i + 1])) {
        i += 1;
        while (i < chars.length && isDigit(chars[i])) i += 1;
      }
      const text = chars.slice(start, i).join("");
      tokens.push({ kind: "number", value: Number(text), text, pos: start });
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "(" || ch === ")") {
      tokens.push({ kind: ch, pos: i });
      i += 1;
      continue;
    }
    throw new Error(`意外字符「${ch}」（第 ${i + 1} 个字符）`);
  }
  tokens.push({ kind: "end", pos: chars.length });
  return tokens;
}

/** 递归下降解析并求值（一遍过：演示不需要 AST） */
class Parser {
  private index = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  parse(): number {
    if (this.peek().kind === "end") {
      throw new Error("算式为空");
    }
    const value = this.expr();
    const token = this.peek();
    if (token.kind !== "end") {
      if (token.kind === ")") {
        throw new Error(`括号不匹配：多余的「)」（第 ${token.pos + 1} 个字符）`);
      }
      throw new Error(`意外的「${tokenText(token)}」（第 ${token.pos + 1} 个字符），算式已经算完`);
    }
    return value;
  }

  private peek(): Token {
    return this.tokens[this.index];
  }

  private take(): Token {
    return this.tokens[this.index++];
  }

  private expr(): number {
    let value = this.term();
    for (;;) {
      const token = this.peek();
      if (token.kind !== "+" && token.kind !== "-") return value;
      this.index += 1;
      const rhs = this.term();
      value = token.kind === "+" ? value + rhs : value - rhs;
    }
  }

  private term(): number {
    let value = this.unary();
    for (;;) {
      const token = this.peek();
      if (token.kind !== "*" && token.kind !== "/") return value;
      this.index += 1;
      const rhs = this.unary();
      if (token.kind === "/") {
        // 右操作数已求出才判零：1 / (2 - 2) 同样是除数为零。-0 也算零
        if (rhs === 0) {
          throw new Error(`除数为零（「/」在第 ${token.pos + 1} 个字符）`);
        }
        value = value / rhs;
      } else {
        value = value * rhs;
      }
    }
  }

  private unary(): number {
    const token = this.peek();
    if (token.kind === "+" || token.kind === "-") {
      this.index += 1;
      const operand = this.unary();
      return token.kind === "+" ? operand : -operand;
    }
    return this.primary();
  }

  private primary(): number {
    const token = this.take();
    if (token.kind === "number") return token.value;
    if (token.kind === "(") {
      const value = this.expr();
      if (this.take().kind !== ")") {
        throw new Error(`括号不匹配：第 ${token.pos + 1} 个字符的「(」没有闭合`);
      }
      return value;
    }
    if (token.kind === "end") {
      throw new Error(`意外结尾：还差一个数字或「(」（第 ${token.pos + 1} 个字符）`);
    }
    // 到这里只剩「)」：此处期望数字或「(」，却遇到右括号（如 "()" 或 "1 + ()"）
    throw new Error(`意外的「)」（第 ${token.pos + 1} 个字符），此处应为数字或「(」`);
  }
}

/**
 * 求值一行算式：成功返回结果文本（去尾零，如 "7"、"-2.5"、"0.1"），
 * 失败返回 "错误：<原因>"。不抛错——sidecar 把返回值原样写回公共频道，
 * 出错也是一行正常的结果帧，前端照常展示。
 */
export function evaluate(expression: string): string {
  try {
    const value = new Parser(tokenize(expression)).parse();
    if (!Number.isFinite(value)) {
      return "错误：数值超出可表示范围";
    }
    return String(value);
  } catch (error) {
    return `错误：${error instanceof Error ? error.message : String(error)}`;
  }
}

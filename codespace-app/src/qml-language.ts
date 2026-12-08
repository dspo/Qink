/**
 * QML 语法高亮：clean-room 自实现的 StreamLanguage tokenizer（零新增依赖，
 * 复用已有 @codemirror/language 的 StreamLanguage 基建）。不追求完整语法
 * 树——只做高亮分类：关键字 / 属性值类型 / 大写类型名 / id:·on<X>: /
 * 绑定名启发式 / 字符串 / 数字 / 注释 / 操作符标点。token 名走 CM6 的
 * defaultTokenTable（@lezer/highlight 标准 tag），明暗主题自动跟随。
 *
 * 两处已知陷阱（务必保持）：
 *  (a) 开块注释（斜杠星）必须置跨行注释状态（state.blockComment），否则下一行不续；
 *  (b) StringStream.match(regex, false) 返回 RegExpMatchArray|null 而非
 *      boolean——lookahead 判断用 != null，不能当 boolean 用。
 *
 * 纯模块不认识 React / EditorView；bun test 直接驱动 tokenizer。
 */
import { StreamLanguage, type StreamParser, type StringStream } from "@steer/editor/language";

export interface QmlState {
  /** 跨行块注释进行中（陷阱 a） */
  blockComment: boolean;
}

/** 关键字（QML 声明 + JS 语句；true/false/null/this 按约定归关键字） */
const KEYWORDS = new Set([
  "import",
  "property",
  "signal",
  "readonly",
  "default",
  "alias",
  "required",
  "pragma",
  "component",
  "function",
  "var",
  "let",
  "const",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "return",
  "true",
  "false",
  "null",
  "this",
  "new",
  "delete",
  "typeof",
  "instanceof",
  "in",
  "of",
  "void",
  "throw",
  "try",
  "catch",
  "finally",
  "class",
  "extends",
  "enum",
  "export",
  "as",
  "on",
]);

/** QML 属性值类型（property <type> name 的 type 位；归 typeName） */
const VALUE_TYPES = new Set([
  "int",
  "real",
  "bool",
  "double",
  "long",
  "string",
  "url",
  "color",
  "font",
  "point",
  "rect",
  "size",
  "vector2d",
  "vector3d",
  "vector4d",
  "quaternion",
  "matrix4x4",
  "date",
  "list",
  "variant",
  "enumeration",
]);

/** 单双引号字符串（含反斜杠转义；QML 字符串不跨行，行尾即止） */
function tokenString(stream: StringStream, quote: string): string {
  let escaped = false;
  for (;;) {
    const ch = stream.next();
    if (ch == null) break;
    if (ch === quote && !escaped) break;
    escaped = !escaped && ch === "\\";
  }
  return "string";
}

/** 词法分类（ident 已消费；lookahead 不消费——陷阱 b：match 结果 != null） */
function classifyWord(stream: StringStream, word: string): string {
  if (KEYWORDS.has(word)) return "keyword";
  if (VALUE_TYPES.has(word)) return "typeName";
  const beforeColon = stream.match(/^\s*:/, false) != null;
  // id: 与信号处理器 on<X>: 归关键字
  if (beforeColon && (word === "id" || /^on[A-Z]/.test(word))) return "keyword";
  if (/^[A-Z]/.test(word)) return "typeName";
  // 绑定名启发式：ident 后跟 :（含 id:/on<X>: 之外的属性绑定）
  if (beforeColon) return "propertyName";
  return "variableName";
}

export const qmlParser: StreamParser<QmlState> = {
  name: "qml",
  startState: () => ({ blockComment: false }),
  copyState: (state) => ({ blockComment: state.blockComment }),
  token(stream, state): string | null {
    // 跨行注释续行（陷阱 a 的读侧）：找 */，找不到吃到行尾、状态保持
    if (state.blockComment) {
      if (stream.skipTo("*")) {
        stream.next();
        if (stream.eat("/")) state.blockComment = false;
      } else {
        stream.skipToEnd();
      }
      return "comment";
    }
    if (stream.eatSpace()) return null;
    if (stream.match("//")) {
      stream.skipToEnd();
      return "comment";
    }
    // 开块注释即置状态（陷阱 a）：本行闭合与否都交给上面的状态机续走
    if (stream.match("/*")) {
      state.blockComment = true;
      return "comment";
    }
    const ch = stream.peek();
    if (ch === '"' || ch === "'") {
      stream.next();
      return tokenString(stream, ch);
    }
    if (stream.match(/^0[xX][0-9a-fA-F]+/)) return "number";
    if (stream.match(/^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/)) return "number";
    const word = stream.match(/^[A-Za-z_$][\w$]*/, false) as RegExpMatchArray | null;
    if (word != null) {
      stream.match(/^[A-Za-z_$][\w$]*/);
      return classifyWord(stream, word[0]);
    }
    if (stream.eat(/[{}[\]();,.]/)) return "punctuation";
    if (stream.eat(/[+\-*/%=<>!&|^~?:]/)) return "operator";
    stream.next();
    return null;
  },
  languageData: { commentTokens: { line: "//", block: { open: "/*", close: "*/" } } },
};

let cached: StreamLanguage<QmlState> | null = null;

/** QML 语言扩展（单例；Language 本身即 Extension，直接进 Compartment） */
export function qmlLanguage(): StreamLanguage<QmlState> {
  cached ??= StreamLanguage.define(qmlParser);
  return cached;
}

/**
 * QML tokenizer 单测：直接驱动 StreamParser（StringStream 手动构造），
 * 典型 QML 的 token 分类 + 跨行块注释状态延续（陷阱 a）+ 绑定名启发式
 * lookahead（陷阱 b）。不挂 EditorView，纯词法层。
 */
import { describe, expect, test } from "bun:test";
import { StringStream } from "@steer/editor/language";
import { qmlLanguage, qmlParser, type QmlState } from "./qml-language";

/** 一行全部非空白 token：[文本, 风格]；带死循环护栏（pos 必须前进） */
function tokens(line: string, state: QmlState): Array<[string, string]> {
  const stream = new StringStream(line, 4, 2);
  const out: Array<[string, string]> = [];
  while (!stream.eol()) {
    const before = stream.pos;
    stream.start = before; // CM 运行时每轮对齐 start；current() 依赖它
    const style = qmlParser.token(stream, state);
    if (stream.pos === before) throw new Error(`tokenizer 未前进：${line} @${before}`);
    if (style !== null) out.push([stream.current(), style]);
  }
  return out;
}

const fresh = (): QmlState => qmlParser.startState!(2);

describe("QML token 分类", () => {
  test("import QtQuick：关键字 + 大写类型名", () => {
    expect(tokens("import QtQuick", fresh())).toEqual([
      ["import", "keyword"],
      ["QtQuick", "typeName"],
    ]);
  });

  test("Item { property int x: 10 }：类型/关键字/值类型/绑定名/数字/标点", () => {
    expect(tokens("Item { property int x: 10 }", fresh())).toEqual([
      ["Item", "typeName"],
      ["{", "punctuation"],
      ["property", "keyword"],
      ["int", "typeName"],
      ["x", "propertyName"],
      [":", "operator"],
      ["10", "number"],
      ["}", "punctuation"],
    ]);
  });

  test("id: 与 on<X>: 归关键字；Component.onCompleted 完整链", () => {
    expect(tokens("id: root", fresh())).toEqual([
      ["id", "keyword"],
      [":", "operator"],
      ["root", "variableName"],
    ]);
    expect(tokens("Component.onCompleted: console.log(\"hi\")", fresh())).toEqual([
      ["Component", "typeName"],
      [".", "punctuation"],
      ["onCompleted", "keyword"],
      [":", "operator"],
      ["console", "variableName"],
      [".", "punctuation"],
      ["log", "variableName"],
      ["(", "punctuation"],
      ['"hi"', "string"],
      [")", "punctuation"],
    ]);
  });

  test("绑定名启发式：ident 后跟 :（含空白）是 propertyName，否则 variableName", () => {
    expect(tokens("width : parent.width * 2", fresh())).toEqual([
      ["width", "propertyName"],
      [":", "operator"],
      ["parent", "variableName"],
      [".", "punctuation"],
      ["width", "variableName"],
      ["*", "operator"],
      ["2", "number"],
    ]);
  });

  test("QML 声明关键字与属性值类型", () => {
    expect(tokens("readonly default property alias", fresh())).toEqual([
      ["readonly", "keyword"],
      ["default", "keyword"],
      ["property", "keyword"],
      ["alias", "keyword"],
    ]);
    expect(tokens("signal activated()", fresh())).toEqual([
      ["signal", "keyword"],
      ["activated", "variableName"],
      ["(", "punctuation"],
      [")", "punctuation"],
    ]);
    expect(tokens("property vector3d pos", fresh())).toEqual([
      ["property", "keyword"],
      ["vector3d", "typeName"],
      ["pos", "variableName"],
    ]);
    expect(tokens("required component function var let const", fresh())).toEqual(
      ["required", "component", "function", "var", "let", "const"].map((word) => [word, "keyword"]),
    );
    expect(tokens("true false null this new return", fresh())).toEqual(
      ["true", "false", "null", "this", "new", "return"].map((word) => [word, "keyword"]),
    );
  });

  test("数字：hex / 小数 / 科学计数 / 点开头", () => {
    expect(tokens("0xFF 1.5 2e-3 .5", fresh())).toEqual([
      ["0xFF", "number"],
      ["1.5", "number"],
      ["2e-3", "number"],
      [".5", "number"],
    ]);
  });

  test("字符串：单双引号 + 反斜杠转义", () => {
    expect(tokens('"a\\"b" \'c\\\'d\'', fresh())).toEqual([
      ['"a\\"b"', "string"],
      ["'c\\'d'", "string"],
    ]);
    // 未闭合字符串吃到行尾即止（QML 字符串不跨行）
    const state = fresh();
    expect(tokens('"open', state)).toEqual([['"open', "string"]]);
    expect(state.blockComment).toBe(false);
  });

  test("行注释 // 吃到行尾", () => {
    expect(tokens("x: 1 // 注释 /* 不打开块", fresh())).toEqual([
      ["x", "propertyName"],
      [":", "operator"],
      ["1", "number"],
      ["// 注释 /* 不打开块", "comment"],
    ]);
  });
});

describe("QML 块注释跨行（陷阱 a）", () => {
  test("开 /* 置状态，下一行续注释到 */ 后恢复词法", () => {
    const state = fresh();
    expect(tokens("/* start", state)).toEqual([
      ["/*", "comment"],
      [" start", "comment"],
    ]);
    expect(state.blockComment).toBe(true);
    expect(tokens("middle line", state)).toEqual([["middle line", "comment"]]);
    expect(state.blockComment).toBe(true);
    expect(tokens("end */ property int x: 1", state)).toEqual([
      ["end */", "comment"],
      ["property", "keyword"],
      ["int", "typeName"],
      ["x", "propertyName"],
      [":", "operator"],
      ["1", "number"],
    ]);
    expect(state.blockComment).toBe(false);
  });

  test("单行闭合 /* c */ 后续词法正常", () => {
    const state = fresh();
    expect(tokens("/* c */ x: 1", state)).toEqual([
      ["/*", "comment"],
      [" c */", "comment"],
      ["x", "propertyName"],
      [":", "operator"],
      ["1", "number"],
    ]);
    expect(state.blockComment).toBe(false);
  });

  test("copyState 独立副本：续行状态不串", () => {
    const state = fresh();
    tokens("/* open", state);
    const copy = qmlParser.copyState!(state);
    expect(copy.blockComment).toBe(true);
    tokens("*/", copy);
    expect(copy.blockComment).toBe(false);
    expect(state.blockComment).toBe(true);
  });
});

test("qmlLanguage() 单例（Language 即 Extension，直接进 Compartment）", () => {
  expect(qmlLanguage()).toBe(qmlLanguage());
  expect(qmlLanguage().name).toBe("qml");
});

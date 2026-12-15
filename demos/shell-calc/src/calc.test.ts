/**
 * 算式解释器的用例：优先级 / 结合性 / 一元号 / 括号 / 空白 / 小数，以及
 * 四类错误（意外字符、除数为零、括号不匹配、意外结尾）各自可辨识。
 * 期望值多为整串比对——结果文本直接进 sheet 的历史区，格式即契约。
 */
import { describe, expect, test } from "bun:test";
import { evaluate } from "./calc";

describe("优先级与结合性", () => {
  test("乘除先于加减", () => {
    expect(evaluate("1 + 2 * 3")).toBe("7");
    expect(evaluate("2 * 3 + 1")).toBe("7");
    expect(evaluate("10 - 2 * 3")).toBe("4");
  });

  test("括号提升优先级", () => {
    expect(evaluate("(2 + 3) * 4")).toBe("20");
    expect(evaluate("((1 + 2)) * (3 + 4)")).toBe("21");
  });

  test("同级左结合", () => {
    expect(evaluate("10 - 4 - 3")).toBe("3");
    expect(evaluate("100 / 10 / 2")).toBe("5");
    expect(evaluate("2 * 3 * 4")).toBe("24");
    expect(evaluate("1 - 2 + 3")).toBe("2");
  });
});

describe("一元正负号", () => {
  test("负号绑定紧于乘除", () => {
    expect(evaluate("-5 / 2")).toBe("-2.5");
    expect(evaluate("2 * -3")).toBe("-6");
    expect(evaluate("-2 * -3")).toBe("6");
    expect(evaluate("-4 + 1")).toBe("-3");
  });

  test("一元正号与多重负号", () => {
    expect(evaluate("+5")).toBe("5");
    expect(evaluate("-+5")).toBe("-5");
    expect(evaluate("--5")).toBe("5");
    expect(evaluate("-(-3)")).toBe("3");
  });

  test("零不带回负号：0 * -1 打印 0 而不是 -0", () => {
    expect(evaluate("0 * -1")).toBe("0");
    expect(evaluate("-0")).toBe("0");
  });
});

describe("数字与结果文本", () => {
  test("整数运算精确（±2^53 内）", () => {
    expect(evaluate("9007199254740991 + 0")).toBe("9007199254740991");
    expect(evaluate("1000000 * 1000000")).toBe("1000000000000");
    expect(evaluate("7 / 2")).toBe("3.5");
    expect(evaluate("8 / 2")).toBe("4");
  });

  test("多位小数，结果去尾零", () => {
    expect(evaluate("12.5 * 0.4")).toBe("5");
    expect(evaluate("1.2300 + 0")).toBe("1.23");
    expect(evaluate("2.50 * 2")).toBe("5");
    expect(evaluate("3.14159 * 2")).toBe("6.28318");
    expect(evaluate("0.1")).toBe("0.1");
  });

  test("浮点语义如实呈现，不做十进制修饰", () => {
    expect(evaluate("0.1 + 0.2")).toBe("0.30000000000000004");
    expect(evaluate("1 / 3")).toBe("0.3333333333333333");
  });

  test("小数点两侧必须有数字：.5 与 1. 都拒", () => {
    expect(evaluate(".5")).toMatch(/^错误：意外字符「\.」/);
    expect(evaluate("1.")).toMatch(/^错误：意外字符「\.」/);
    expect(evaluate("1..2")).toMatch(/^错误：意外字符「\.」/);
  });

  test("超出 double 范围报溢出，不回 Infinity", () => {
    const huge = "9".repeat(200);
    expect(evaluate(`${huge} * ${huge}`)).toBe("错误：数值超出可表示范围");
  });
});

describe("空白", () => {
  test("空白任意穿插，不影响结果", () => {
    expect(evaluate("  1   +  2 ")).toBe("3");
    expect(evaluate("\t( 2 + 3 )\t* 4")).toBe("20");
    expect(evaluate("1+2*3")).toBe("7");
  });

  test("全空白 = 算式为空", () => {
    expect(evaluate("")).toBe("错误：算式为空");
    expect(evaluate("   ")).toBe("错误：算式为空");
  });
});

describe("错误：返回以「错误：」开头的一行，原因可辨识", () => {
  test("意外结尾：1 /", () => {
    expect(evaluate("1 /")).toMatch(/^错误：/);
    expect(evaluate("1 /")).toMatch(/意外结尾/);
    expect(evaluate("1 +")).toMatch(/意外结尾/);
    expect(evaluate("-")).toMatch(/意外结尾/);
  });

  test("除数为零：1 / 0 与运行时才知的零", () => {
    expect(evaluate("1 / 0")).toMatch(/^错误：除数为零/);
    expect(evaluate("1 / (2 - 2)")).toMatch(/^错误：除数为零/);
    expect(evaluate("5 / -0")).toMatch(/^错误：除数为零/);
  });

  test("括号不匹配：未闭合与多余", () => {
    expect(evaluate("(1 + 2")).toMatch(/^错误：括号不匹配.*「\(」没有闭合/);
    expect(evaluate("((1)")).toMatch(/括号不匹配/);
    expect(evaluate("1 + 2)")).toMatch(/^错误：括号不匹配：多余的「\)」/);
    expect(evaluate("()")).toMatch(/^错误：意外的「\)」/);
  });

  test("意外字符：字母与其他符号", () => {
    expect(evaluate("1 + x")).toMatch(/^错误：意外字符「x」/);
    expect(evaluate("2 ^ 3")).toMatch(/^错误：意外字符「\^」/);
    expect(evaluate("1,5")).toMatch(/^错误：意外字符「,」/);
  });

  test("算式已算完却又来一个数：按意外的词报，不是意外结尾", () => {
    expect(evaluate("1 2")).toMatch(/^错误：意外的「2」/);
    expect(evaluate("1 (2)")).toMatch(/^错误：意外的「\(」/);
  });

  test("错误位置按码点 1 起，便于直接展示", () => {
    expect(evaluate("1 + x")).toBe("错误：意外字符「x」（第 5 个字符）");
    // 全角括号与 emoji：按码点计（emoji 是 2 个 UTF-16 单元、1 个码点）
    expect(evaluate("（1 + 2")).toBe("错误：意外字符「（」（第 1 个字符）");
    expect(evaluate("1 + \u{1F600}")).toBe("错误：意外字符「\u{1F600}」（第 5 个字符）");
  });
});

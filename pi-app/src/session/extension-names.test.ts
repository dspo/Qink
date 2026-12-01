/**
 * 扩展路径归一的纯函数测试（issue #12）：内置扩展去掉 namespace 前缀、
 * 命名 inline 取最后一段、匿名 inline 占位被过滤、普通文件路径取 basename。
 */
import { describe, expect, test } from "bun:test";
import { extensionLabel, extensionLabels } from "./extension-names";

describe("extensionLabel", () => {
  test("builtin: 前缀去掉，只留名字", () => {
    expect(extensionLabel("builtin:codemode")).toBe("codemode");
  });

  test("命名 inline 取最后一段（zu:visualize → visualize）", () => {
    expect(extensionLabel("<inline:zu:visualize>")).toBe("visualize");
    expect(extensionLabel("<inline:plain>")).toBe("plain");
  });

  test("匿名 inline 占位没有可读名：返回 null", () => {
    expect(extensionLabel("<inline:1>")).toBeNull();
    expect(extensionLabel("<inline:42>")).toBeNull();
  });

  test("普通文件路径取 basename（两种分隔符都认）", () => {
    expect(extensionLabel("/Users/x/.pi/extensions/echo.ts")).toBe("echo.ts");
    expect(extensionLabel("C:\\Users\\x\\.pi\\extensions\\echo.ts")).toBe("echo.ts");
    expect(extensionLabel("echo.ts")).toBe("echo.ts");
  });

  test("空串与只有分隔符的路径没有名字", () => {
    expect(extensionLabel("")).toBeNull();
    expect(extensionLabel("   ")).toBeNull();
    expect(extensionLabel("/")).toBeNull();
  });
});

describe("extensionLabels", () => {
  test("保持顺序、过滤匿名占位、命名扩展可读", () => {
    expect(
      extensionLabels(["builtin:codemode", "<inline:1>", "<inline:zu:visualize>", "/tmp/exts/echo.ts", "<inline:7>"]),
    ).toEqual(["codemode", "visualize", "echo.ts"]);
  });

  test("全都匿名时名单为空（调用方据此不画空行）", () => {
    expect(extensionLabels(["<inline:1>", "<inline:2>"])).toEqual([]);
  });
});

import { describe, expect, it } from "bun:test";
import {
  acceptsSource,
  latestTitleState,
  parseGeneratedTitle,
  sanitizeGeneratedTitle,
  TITLE_ENTRY_TYPE,
  titleFromInput,
  titleStateOf,
  type SessionTitleSource,
} from "./core";

describe("titleFromInput", () => {
  it("trims and collapses whitespace", () => {
    expect(titleFromInput("  修复   登录\n 超时 ")).toBe("修复 登录 超时");
  });

  it("keeps short input verbatim (60 chars inclusive)", () => {
    const text = "a".repeat(60);
    expect(titleFromInput(text)).toBe(text);
  });

  it("truncates long input to 57 chars plus ellipsis", () => {
    const text = "b".repeat(120);
    expect(titleFromInput(text)).toBe(`${"b".repeat(57)}...`);
  });

  it("returns empty for blank input", () => {
    expect(titleFromInput("")).toBe("");
    expect(titleFromInput(" \n\t ")).toBe("");
  });

  it("counts code points: emoji never split into lone surrogates", () => {
    // 31 个 emoji = 62 个 UTF-16 unit，但只有 31 个 code point：不截断
    expect(titleFromInput("🚀".repeat(31))).toBe("🚀".repeat(31));
    // 61 个 code point 才触发截断，切在完整 emoji 边界
    expect(titleFromInput("🚀".repeat(61))).toBe(`${"🚀".repeat(57)}...`);
    // 混合文本的边界同样按 code point
    expect(titleFromInput("a🚀".repeat(40))).toBe(`${"a🚀".repeat(28)}a...`);
  });
});

describe("sanitizeGeneratedTitle", () => {
  it("trims, collapses, and caps at 100 chars", () => {
    expect(sanitizeGeneratedTitle("  会话   标题 ")).toBe("会话 标题");
    expect(sanitizeGeneratedTitle("c".repeat(150))).toBe("c".repeat(100));
  });

  it("rejects blank output", () => {
    expect(sanitizeGeneratedTitle("   ")).toBeNull();
  });

  it("caps by code points, keeping surrogate pairs intact", () => {
    expect(sanitizeGeneratedTitle("🚀".repeat(100))).toBe("🚀".repeat(100));
    expect(sanitizeGeneratedTitle("🚀".repeat(101))).toBe("🚀".repeat(100));
  });
});

describe("parseGeneratedTitle", () => {
  it("accepts the forced JSON shape", () => {
    expect(parseGeneratedTitle('{"title":"修复登录超时"}')).toBe("修复登录超时");
  });

  it("tolerates code fences", () => {
    expect(parseGeneratedTitle('```json\n{"title":"Fix login"}\n```')).toBe("Fix login");
  });

  it("rejects prose, wrong shapes, and blank titles", () => {
    expect(parseGeneratedTitle("Sure! Here is a title: ...")).toBeNull();
    expect(parseGeneratedTitle('{"name":"x"}')).toBeNull();
    expect(parseGeneratedTitle('{"title":"   "}')).toBeNull();
    expect(parseGeneratedTitle('{"title":42}')).toBeNull();
    expect(parseGeneratedTitle("[]")).toBeNull();
  });
});

describe("titleStateOf", () => {
  it("accepts v:1 with a valid source", () => {
    expect(titleStateOf({ v: 1, title: "t", source: "generated" })).toEqual({ title: "t", source: "generated" });
  });

  it("rejects untrusted shapes", () => {
    expect(titleStateOf(null)).toBeNull();
    expect(titleStateOf({ v: 2, title: "t", source: "custom" })).toBeNull();
    expect(titleStateOf({ v: 1, title: "", source: "custom" })).toBeNull();
    expect(titleStateOf({ v: 1, title: "  ", source: "custom" })).toBeNull();
    expect(titleStateOf({ v: 1, title: "t", source: "bogus" })).toBeNull();
    expect(titleStateOf({ v: 1, title: "t" })).toBeNull();
  });
});

describe("latestTitleState", () => {
  const entry = (data: unknown, customType = TITLE_ENTRY_TYPE) => ({ type: "custom", customType, data });

  it("takes the last valid entry", () => {
    const entries = [
      entry({ v: 1, title: "first", source: "first_input" }),
      entry({ v: 1, title: "renamed", source: "custom" }),
      entry({ v: 9, title: "corrupt", source: "custom" }),
    ];
    expect(latestTitleState(entries)).toEqual({ title: "renamed", source: "custom" });
  });

  it("ignores other entries and returns null when none match", () => {
    expect(latestTitleState([{ type: "session_info", name: "x" }, entry({ v: 1, title: "t", source: "custom" }, "zu.ask")])).toBeNull();
    expect(latestTitleState([])).toBeNull();
  });
});

describe("acceptsSource", () => {
  const states: Record<string, { title: string; source: SessionTitleSource } | null> = {
    default: null,
    first_input: { title: "t", source: "first_input" },
    generated: { title: "t", source: "generated" },
    custom: { title: "t", source: "custom" },
  };

  it("custom always wins", () => {
    for (const current of Object.values(states)) expect(acceptsSource(current, "custom")).toBe(true);
  });

  it("first_input only writes when no title exists", () => {
    expect(acceptsSource(states.default, "first_input")).toBe(true);
    expect(acceptsSource(states.first_input, "first_input")).toBe(false);
    expect(acceptsSource(states.generated, "first_input")).toBe(false);
    expect(acceptsSource(states.custom, "first_input")).toBe(false);
  });

  it("generated only covers default/first_input", () => {
    expect(acceptsSource(states.default, "generated")).toBe(true);
    expect(acceptsSource(states.first_input, "generated")).toBe(true);
    expect(acceptsSource(states.generated, "generated")).toBe(false);
    expect(acceptsSource(states.custom, "generated")).toBe(false);
  });
});

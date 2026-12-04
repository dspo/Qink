import { describe, test, expect } from "bun:test";
import { resolveRef, expandPath } from "./macho";

// 注入 exists：用一组「存在的路径」模拟文件系统，纯逻辑单测无需真 Mach-O。
const exists = (set: string[]) => (p: string) => set.includes(p);
const NONE = exists([]);

describe("expandPath", () => {
  test("@executable_path relative to main executable dir", () => {
    expect(expandPath("@executable_path/../Frameworks/Qt", "/loader", "/macos")).toBe("/macos/../Frameworks/Qt");
  });
  test("@loader_path relative to loader dir", () => {
    expect(expandPath("@loader_path/libx.dylib", "/loader", "/macos")).toBe("/loader/libx.dylib");
  });
  test("absolute / other kept as-is", () => {
    expect(expandPath("/abs/x", "/loader", "/macos")).toBe("/abs/x");
  });
});

describe("resolveRef", () => {
  test("system libs /usr/lib and /System allowed", () => {
    expect(resolveRef("/usr/lib/libSystem.B.dylib", "/d", [], "/m", NONE)).toBe(true);
    expect(resolveRef("/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation", "/d", [], "/m", NONE)).toBe(true);
  });
  test("non-system absolute path treated as leak", () => {
    expect(resolveRef("/opt/homebrew/lib/libfoo.dylib", "/d", [], "/m", NONE)).toBe(false);
  });
  test("@executable_path resolves when present", () => {
    expect(resolveRef("@executable_path/../Frameworks/Qt", "/d", [], "/m", exists(["/m/../Frameworks/Qt"]))).toBe(true);
    expect(resolveRef("@executable_path/../Frameworks/Qt", "/d", [], "/m", NONE)).toBe(false);
  });
  test("@loader_path resolves when present", () => {
    expect(resolveRef("@loader_path/libx.dylib", "/d", [], "/m", exists(["/d/libx.dylib"]))).toBe(true);
  });
  test("@rpath via the file's own rpath", () => {
    const target = "/d/../Frameworks/Qt.framework/Versions/A/Qt";
    expect(resolveRef("@rpath/Qt.framework/Versions/A/Qt", "/d", ["@loader_path/../Frameworks"], "/m", exists([target]))).toBe(true);
  });
  test("@rpath via main executable rpath fallback", () => {
    const target = "/m/../Frameworks/Qt.framework/Versions/A/Qt";
    expect(resolveRef("@rpath/Qt.framework/Versions/A/Qt", "/d", ["@executable_path/../Frameworks"], "/m", exists([target]))).toBe(true);
  });
  test("@rpath unresolvable through all rpaths", () => {
    expect(resolveRef("@rpath/missing.dylib", "/d", ["@loader_path/../Frameworks"], "/m", NONE)).toBe(false);
  });
});

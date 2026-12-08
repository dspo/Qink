import { describe, test, expect } from "bun:test";
import { deriveVersion, nearestTagFromDescribe, numericCore } from "./version";

describe("deriveVersion", () => {
  test("tag mode: version = the tag itself, no hash / no dirty", () => {
    expect(deriveVersion({ kind: "tag", tag: "v0.1.1" })).toBe("v0.1.1");
  });
  test("workspace: nearest tag + 7-char short commit", () => {
    expect(deriveVersion({ kind: "workspace", nearestTag: "v0.1.2", shortCommit: "f6c819b", dirty: false }))
      .toBe("v0.1.2-f6c819b");
  });
  test("workspace dirty: -dirty appended, honest marker", () => {
    expect(deriveVersion({ kind: "workspace", nearestTag: "v0.1.2", shortCommit: "f6c819b", dirty: true }))
      .toBe("v0.1.2-f6c819b-dirty");
  });
  test("HEAD exactly on a tag still carries the short hash", () => {
    // describe --long 在 HEAD 恰在 tag 上时输出 v0.1.2-0-gf6c819b
    const nearestTag = nearestTagFromDescribe("v0.1.2-0-gf6c819b");
    expect(deriveVersion({ kind: "workspace", nearestTag, shortCommit: "f6c819b", dirty: false }))
      .toBe("v0.1.2-f6c819b");
  });
  test("no version tag reachable: fallback v0.0.0-<hash>", () => {
    expect(deriveVersion({ kind: "workspace", nearestTag: null, shortCommit: "f6c819b", dirty: false }))
      .toBe("v0.0.0-f6c819b");
  });
  test("no version tag + dirty: same shape with -dirty", () => {
    expect(deriveVersion({ kind: "workspace", nearestTag: null, shortCommit: "f6c819b", dirty: true }))
      .toBe("v0.0.0-f6c819b-dirty");
  });
});

describe("nearestTagFromDescribe", () => {
  test("typical describe output", () => {
    expect(nearestTagFromDescribe("v0.1.2-3-gf6c819b")).toBe("v0.1.2");
  });
  test("tag names may contain dashes themselves", () => {
    expect(nearestTagFromDescribe("v0.2.0-rc1-5-gabc1234")).toBe("v0.2.0-rc1");
  });
  test("trailing whitespace tolerated", () => {
    expect(nearestTagFromDescribe("  v0.1.0-12-g0e765c8\n")).toBe("v0.1.0");
  });
  test("empty / malformed output -> null (describe failure path)", () => {
    expect(nearestTagFromDescribe("")).toBeNull();
    expect(nearestTagFromDescribe("fatal: No names found, cannot describe anything.")).toBeNull();
  });
});

describe("numericCore", () => {
  test("plain tag", () => {
    expect(numericCore("v0.1.1")).toBe("0.1.1");
  });
  test("workspace version with hash and dirty", () => {
    expect(numericCore("v0.1.2-f6c819b-dirty")).toBe("0.1.2");
  });
  test("fallback version", () => {
    expect(numericCore("v0.0.0-f6c819b")).toBe("0.0.0");
  });
  test("already numeric stays as-is", () => {
    expect(numericCore("0.1.2")).toBe("0.1.2");
  });
  test("non-numeric core -> null", () => {
    expect(numericCore("weird")).toBeNull();
    expect(numericCore("v")).toBeNull();
  });
});

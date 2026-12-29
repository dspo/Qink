import { describe, test, expect } from "bun:test";
import { parseArgs } from "./cli";

const root = "/repo";

describe("parseArgs", () => {
  test("defaults: out-dir=dist, all flags false", () => {
    const r = parseArgs([], root, {}, false);
    expect(r.kind).toBe("config");
    if (r.kind === "config") {
      expect(r.config.outDir).toBe("/repo/dist");
      expect(r.config.install).toBe(false);
      expect(r.config.open).toBe(false);
      expect(r.config.verbose).toBe(false);
      expect(r.config.gitTag).toBeNull();
      expect(r.config.app).toBe("/repo/dist/Steer.app");
      expect(r.config.helpers).toBe("/repo/dist/Steer.app/Contents/Helpers");
      expect(r.config.resources).toBe("/repo/dist/Steer.app/Contents/Resources");
      expect(r.config.logDir).toBe("/repo/build-bundle/logs");
    }
  });
  test("--git-tag consumes its value (not an out-dir positional)", () => {
    const r = parseArgs(["--git-tag", "v0.1.1"], root, {}, false);
    expect(r.kind).toBe("config");
    if (r.kind === "config") {
      expect(r.config.gitTag).toBe("v0.1.1");
      expect(r.config.outDir).toBe("/repo/dist");
    }
  });
  test("--git-tag composes with out-dir and other flags", () => {
    const r = parseArgs(["--git-tag", "v0.1.1", "-i", "out"], root, {}, false);
    if (r.kind === "config") {
      expect(r.config.gitTag).toBe("v0.1.1");
      expect(r.config.outDir).toBe("/repo/out");
      expect(r.config.install).toBe(true);
    }
    const r2 = parseArgs(["out", "--git-tag", "v0.1.1"], root, {}, false);
    if (r2.kind === "config") {
      expect(r2.config.gitTag).toBe("v0.1.1");
      expect(r2.config.outDir).toBe("/repo/out");
    }
  });
  test("--git-tag without a value -> error", () => {
    expect(parseArgs(["--git-tag"], root).kind).toBe("error");
    expect(parseArgs(["--git-tag", "-i"], root).kind).toBe("error");
  });
  test("-i -o -v + relative out-dir", () => {
    const r = parseArgs(["-i", "-o", "-v", "out"], root, {}, false);
    expect(r.kind).toBe("config");
    if (r.kind === "config") {
      expect(r.config.install && r.config.open && r.config.verbose).toBe(true);
      expect(r.config.outDir).toBe("/repo/out");
    }
  });
  test("absolute out-dir kept as-is", () => {
    const r = parseArgs(["/tmp/x"], root, {}, false);
    if (r.kind === "config") expect(r.config.outDir).toBe("/tmp/x");
  });
  test("-h -> help", () => {
    expect(parseArgs(["-h"], root).kind).toBe("help");
    expect(parseArgs(["--help"], root).kind).toBe("help");
  });
  test("unknown option -> error", () => {
    expect(parseArgs(["--bogus"], root).kind).toBe("error");
  });
  test("out-dir guard: build / build-bundle rejected", () => {
    expect(parseArgs(["build"], root).kind).toBe("error");
    expect(parseArgs(["build-bundle"], root).kind).toBe("error");
    expect(parseArgs(["/repo/build-bundle"], root).kind).toBe("error");
  });
  test("NO_COLOR detection", () => {
    const r = parseArgs([], root, { NO_COLOR: "1" }, false);
    if (r.kind === "config") expect(r.config.noColor).toBe(true);
    const r2 = parseArgs([], root, { NO_COLOR: "" }, false);
    if (r2.kind === "config") expect(r2.config.noColor).toBe(false);
  });
  test("STEER_BUNDLE_RECLAIM: only the exact '1' opts in (CI disk reclaim)", () => {
    const on = parseArgs([], root, { STEER_BUNDLE_RECLAIM: "1" }, false);
    if (on.kind === "config") expect(on.config.reclaim).toBe(true);
    for (const v of [undefined, "", "true", "0", "yes"]) {
      const off = parseArgs([], root, { STEER_BUNDLE_RECLAIM: v }, false);
      if (off.kind === "config") expect(off.config.reclaim).toBe(false);
    }
  });
});

import { describe, test, expect } from "bun:test";
import { parseArgs, splitArgs, APP_ID } from "./cli";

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
      expect(r.config.bundle).toBe("/repo/dist/Steer.flatpak");
      expect(r.config.buildDir).toBe("/repo/build-bundle-flatpak");
      expect(r.config.logDir).toBe("/repo/build-bundle-flatpak/logs");
      expect(r.config.manifest).toBe("/repo/script/bundle/flatpak/app.steer.desktop.yml");
      expect(APP_ID).toBe("app.steer.desktop");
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
  test("out-dir guard: bundler workspace rejected (rm -rf safety)", () => {
    expect(parseArgs(["build-bundle-flatpak"], root).kind).toBe("error");
    expect(parseArgs(["/repo/build-bundle-flatpak"], root).kind).toBe("error");
  });
  test("NO_COLOR detection", () => {
    const r = parseArgs([], root, { NO_COLOR: "1" }, false);
    if (r.kind === "config") expect(r.config.noColor).toBe(true);
    const r2 = parseArgs([], root, { NO_COLOR: "" }, false);
    if (r2.kind === "config") expect(r2.config.noColor).toBe(false);
  });
  test("builder argv: default + STEER_FLATPAK_BUILDER override (whitespace-split)", () => {
    const d = parseArgs([], root, {}, false);
    if (d.kind === "config") expect(d.config.builderArgv).toEqual(["flatpak", "run", "org.flatpak.Builder"]);
    const o = parseArgs([], root, { STEER_FLATPAK_BUILDER: "  flatpak-builder  --ccache " }, false);
    if (o.kind === "config") expect(o.config.builderArgv).toEqual(["flatpak-builder", "--ccache"]);
  });
  test("qt prefix + cmake extra args pass through env", () => {
    const r = parseArgs([], root, { STEER_QT_PREFIX: " /opt/Qt ", STEER_CMAKE_EXTRA_ARGS: "-DFOO=1\t-DBAR=2" }, false);
    if (r.kind === "config") {
      expect(r.config.qtPrefixArg).toBe("/opt/Qt");
      expect(r.config.cmakeExtraArgs).toBe("-DFOO=1\t-DBAR=2");
    }
    const r2 = parseArgs([], root, { STEER_QT_PREFIX: "  " }, false);
    if (r2.kind === "config") expect(r2.config.qtPrefixArg).toBeNull();
  });
  test("splitArgs: undefined/empty -> []", () => {
    expect(splitArgs(undefined)).toEqual([]);
    expect(splitArgs("")).toEqual([]);
    expect(splitArgs("  ")).toEqual([]);
  });
});

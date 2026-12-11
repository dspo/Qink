import { describe, test, expect } from "bun:test";
import { parseElfDynamic, auditElf } from "./elf";

describe("parseElfDynamic", () => {
  test("reads NEEDED and RUNPATH/RPATH entries", () => {
    const out = [
      "  (NEEDED)  Shared library: [libQt6Core.so.6]",
      "           0x0000000000000001 (NEEDED)  Shared library: [libQt6WebEngineCore.so.6]",
      "  (NEEDED)  Shared library: [libm.so.6]",
      "  (RUNPATH) Library runpath: [/app/lib:/build/stage/qt6/lib]",
      "  (RPATH)   Library runpath: [/old/rpath]",
      "  (SONAME)  Library soname: [libQt6Gui.so.6]",
    ].join("\n");
    const { needed, runpaths } = parseElfDynamic(out);
    expect(needed).toEqual(["libQt6Core.so.6", "libQt6WebEngineCore.so.6", "libm.so.6"]);
    expect(runpaths).toEqual(["/app/lib", "/build/stage/qt6/lib", "/old/rpath"]);
  });
  test("empty output -> empty lists", () => {
    expect(parseElfDynamic("")).toEqual({ needed: [], runpaths: [] });
  });
  test("colon-separated runpath entries split", () => {
    expect(parseElfDynamic("(RUNPATH) Library runpath: [a:b]").runpaths).toEqual(["a", "b"]);
  });
});

describe("auditElf", () => {
  const existsFor = (present: string[]) => (p: string) => present.includes(p);
  test("Qt deps missing from /app/lib -> fail with names", () => {
    const a = auditElf(
      ["libQt6Core.so.6", "libQt6WebEngineCore.so.6", "libm.so.6"],
      [],
      "/app/lib",
      existsFor(["/app/lib/libQt6Core.so.6"]),
    );
    expect(a.missing).toEqual(["libQt6WebEngineCore.so.6"]);
    expect(a.leakedRunpaths).toEqual([]);
  });
  test("non-Qt sonames are runtime-supplied and never audited", () => {
    const a = auditElf(["libm.so.6", "libX11.so.6", "libnss3.so"], [], "/app/lib", () => false);
    expect(a.missing).toEqual([]);
  });
  test("absolute runpath entries leak -> fail", () => {
    const a = auditElf([], ["/home/dspo/Qt/6.12.0/gcc_64/lib", "$ORIGIN/../lib"], "/app/lib", () => true);
    expect(a.leakedRunpaths).toEqual(["/home/dspo/Qt/6.12.0/gcc_64/lib"]);
  });
});

import { describe, test, expect } from "bun:test";
import { parseNinjaProgress, parseFetchDep } from "./progress";

describe("parseNinjaProgress", () => {
  test("[N/M] line", () => {
    expect(parseNinjaProgress("[412/860] Building CXX object CMakeFiles/Steer.dir/src/main.cpp.o")).toEqual({ done: 412, total: 860 });
  });
  test("[0/1] start", () => {
    expect(parseNinjaProgress("[0/1] Re-running CMake")).toEqual({ done: 0, total: 1 });
  });
  test("non-progress line", () => {
    expect(parseNinjaProgress("-- Configuring done (0.1s)")).toBeNull();
    expect(parseNinjaProgress("ninja: no work to do.")).toBeNull();
  });
});

describe("parseFetchDep", () => {
  test("sub-build DESC (CMP0168 OLD)", () => {
    expect(parseFetchDep("[1/9] Performing download step (git clone) for 'quickjs-populate'")).toBe("quickjs");
    expect(parseFetchDep("[1/9] Performing download step (download, verify and extract) for 'tree_sitter-populate'")).toBe("tree_sitter");
  });
  test("direct Populating (CMP0168 NEW)", () => {
    expect(parseFetchDep("-- Populating ts_javascript")).toBe("ts_javascript");
  });
  test("unrelated line", () => {
    expect(parseFetchDep("Cloning into 'quickjs-src'...")).toBeNull();
  });
});

import { describe, test, expect } from "bun:test";
import { classifyLine } from "./classify";

describe("classifyLine", () => {
  test("macdeployqt rpath ERROR -> benign", () => {
    expect(
      classifyLine("macdeployqt", 'ERROR: Cannot resolve rpath "@rpath/QtStateMachine.framework/Versions/A/QtStateMachine"'),
    ).toBe("benign");
  });
  test("macdeployqt 'using QList' ERROR -> benign", () => {
    expect(
      classifyLine("macdeployqt", 'ERROR:  using QList("/opt/homebrew/opt/qtdeclarative/lib", "/opt/homebrew/opt/qtwebengine/lib",'),
    ).toBe("benign");
  });
  test("macdeployqt other ERROR stays normal (actionable)", () => {
    expect(classifyLine("macdeployqt", "ERROR: failed to deploy framework")).toBe("normal");
  });
  test("same text from another tool stays normal", () => {
    expect(classifyLine("cmake", "ERROR: Cannot resolve rpath @rpath/x")).toBe("normal");
    expect(classifyLine("ninja", "FAILED: src/foo.cpp.o")).toBe("normal");
  });
  test("ordinary output -> normal", () => {
    expect(classifyLine("macdeployqt", "Deploying Qt frameworks")).toBe("normal");
  });
  test("hdiutil create deprecation WARNING -> benign; real failures stay normal", () => {
    expect(
      classifyLine("hdiutil", "hdiutil: WARNING: 'hdiutil create -volname -format ...' is deprecated. Please use 'diskutil image create from/blank --volumeName --format ...' instead."),
    ).toBe("benign");
    expect(classifyLine("hdiutil", "hdiutil: create failed - No space left on device")).toBe("normal");
    expect(classifyLine("diskutil", "hdiutil: WARNING: 'hdiutil create -volname -format ...' is deprecated.")).toBe("normal");
  });
});

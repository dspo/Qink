import { describe, expect, test } from "bun:test";
import { packageOutputOptions } from "./package-output";

describe("packageOutputOptions", () => {
  test("包输出走 capture（不继承 stdout/stderr）；带 message 的进度回日志", () => {
    const lines: string[] = [];
    const options = packageOutputOptions((line) => lines.push(line));
    expect(options.packageCommandOutput).toBe("capture");
    options.onPackageProgress({
      type: "start",
      action: "install",
      source: "npm:pi-foo",
      message: "Installing npm:pi-foo...",
    });
    options.onPackageProgress({ type: "complete", action: "install", source: "npm:pi-foo" });
    expect(lines).toEqual(["Installing npm:pi-foo..."]);
  });
});

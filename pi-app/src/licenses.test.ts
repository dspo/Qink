/**
 * 随包字体的许可文本（pi-app/licenses/）：OFL-1.1 要求字体自带的版权声明与
 * 许可文本随字体分发。两份 Geist 文本逐字节取自 fontsource 包的 LICENSE——
 * 这里钉住「与安装的包一致」：升级 fontsource 后版权行若变，测试先红，照新
 * 文本更新 licenses/（台账与实证见 licenses/README.md）。
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const LICENSES = join(import.meta.dir, "../licenses");
const PACKAGES = join(import.meta.dir, "../node_modules");

const SHIPPED = [
  { pkg: "@fontsource-variable/geist", file: "Geist-Fontsource-OFL.txt" },
  { pkg: "@fontsource-variable/geist-mono", file: "GeistMono-Fontsource-OFL.txt" },
] as const;

describe("随包字体的许可文本", () => {
  test("Geist / Geist Mono 的 OFL 文本与安装的 fontsource 包逐字节一致", async () => {
    for (const { pkg, file } of SHIPPED) {
      const shipped = await Bun.file(join(LICENSES, file)).text();
      const fromPackage = await Bun.file(join(PACKAGES, pkg, "LICENSE")).text();
      expect(shipped).toBe(fromPackage);
      expect(shipped).toContain("SIL Open Font License, Version 1.1");
      // 版权行随字体自带的那一行（不是 @steer/theme 那套字体文件的 2023 年版本）
      expect(shipped).toContain("Copyright 2024 The Geist Project Authors");
    }
  });

  test("台账点名了进产物的两套字体与它们的许可文本", async () => {
    const readme = await Bun.file(join(LICENSES, "README.md")).text();
    for (const { pkg, file } of SHIPPED) {
      expect(readme).toContain(pkg);
      expect(readme).toContain(file);
    }
    expect(readme).toContain("katex");
  });
});

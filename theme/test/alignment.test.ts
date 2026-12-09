/**
 * Design-token alignment guard: the checked-in artifacts must be byte-equal
 * to a fresh generator run. The legacy pi-app token block has been retired
 * (pi-app now @imports theme/theme.css), so its verbatim pin is gone; the
 * generator idempotence pin below is what keeps the artifacts honest. The
 * dark brand unification (#8b7cf6, user decision) is asserted directly.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sections } from "../src/tokens";

const root = new URL("../../", import.meta.url).pathname;

function regenerate(): { css: string; qml: string } {
  const dir = mkdtempSync(join(tmpdir(), "steer-theme-align-"));
  try {
    const proc = Bun.spawnSync(["bun", join(root, "theme/scripts/generate.mjs"), "--out", dir]);
    expect(proc.exitCode).toBe(0);
    return {
      css: readFileSync(join(dir, "theme.css"), "utf8"),
      qml: readFileSync(join(dir, "Theme.qml"), "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("theme alignment", () => {
  test("checked-in artifacts are byte-equal to a fresh generator run", () => {
    const fresh = regenerate();
    expect(readFileSync(join(root, "theme/theme.css"), "utf8")).toBe(fresh.css);
    expect(readFileSync(join(root, "Steer/Theme.qml"), "utf8")).toBe(fresh.qml);
  });

  test("dark brand equals dark primary (#8b7cf6, user decision)", () => {
    const colors = sections.find((s) => s.title === "Colors")!.tokens;
    const brand = colors.find((t) => t.css === "brand")!;
    const primary = colors.find((t) => t.css === "primary")!;
    expect(brand.dark).toBe("#8b7cf6");
    expect(brand.dark).toBe(primary.dark);
    expect(brand.qmlDark ?? brand.dark).toBe("#8b7cf6");
  });

  test("no QML property name collides with a signal handler (on + uppercase)", () => {
    const qml = readFileSync(join(root, "Steer/Theme.qml"), "utf8");
    const offenders: string[] = [];
    for (const m of qml.matchAll(/property \w+ (\w+):/g)) {
      if (/^on[A-Z]/.test(m[1]!)) offenders.push(m[1]!);
    }
    expect(offenders).toEqual([]);
  });
});
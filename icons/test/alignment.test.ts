/**
 * Icon alignment guard: the checked-in Glyph.qml + GlyphTable.js must be
 * byte-equal to a fresh generator run, and the registry must stay structurally
 * sound (boxes, aliases, parseable geometry, public QML API surface).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aliases, registry, resolveGlyph } from "../src/registry";
import { pathToOps } from "../src/path";

const root = new URL("../../", import.meta.url).pathname;

function regenerate(): { qml: string; table: string } {
  const dir = mkdtempSync(join(tmpdir(), "steer-icons-align-"));
  try {
    const proc = Bun.spawnSync(["bun", join(root, "icons/scripts/generate.mjs"), "--out", dir]);
    expect(proc.exitCode).toBe(0);
    return {
      qml: readFileSync(join(dir, "Glyph.qml"), "utf8"),
      table: readFileSync(join(dir, "GlyphTable.js"), "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("icons alignment", () => {
  test("checked-in Glyph.qml and GlyphTable.js are byte-equal to a fresh generator run", () => {
    const fresh = regenerate();
    expect(readFileSync(join(root, "Steer/Glyph.qml"), "utf8")).toBe(fresh.qml);
    expect(readFileSync(join(root, "Steer/GlyphTable.js"), "utf8")).toBe(fresh.table);
  });

  test("every entry has a canonical box and parseable non-empty geometry", () => {
    for (const [name, entry] of Object.entries(registry)) {
      expect([20, 24], `${name} box`).toContain(entry.box);
      const paths = [...entry.stroke, ...entry.fill];
      expect(paths.length, `${name} empty`).toBeGreaterThan(0);
      for (const d of paths) {
        const ops = pathToOps(d);
        expect(ops.length, `${name} path produced no ops`).toBeGreaterThan(0);
        expect(ops[0]![0], `${name} path must start with moveTo`).toBe("moveTo");
      }
    }
  });

  test("aliases resolve; send is arrow-up", () => {
    for (const [alias, target] of Object.entries(aliases)) {
      expect(registry[target as keyof typeof registry], `alias ${alias} target`).toBeDefined();
      expect(resolveGlyph(alias as keyof typeof aliases)).toBe(registry[target as keyof typeof registry]);
    }
    expect(resolveGlyph("send")).toBe(registry["arrow-up"]);
  });

  test("generated Glyph.qml keeps the public API surface", () => {
    const qml = readFileSync(join(root, "Steer/Glyph.qml"), "utf8");
    for (const fragment of [
      'property string name: "file"',
      "property color tint: Theme.mutedForeground",
      "property real size: 20",
      "Accessible.ignored: true",
      'import "GlyphTable.js" as GlyphTable',
      "GlyphTable.glyphs[root.name]",
      "onPaint:",
      "ctx.scale(width / box, height / box)",
      "ctx.lineWidth = 1.5 * box / 20",
    ]) {
      expect(qml.includes(fragment), `missing ${fragment}`).toBe(true);
    }
    // The table is a stateless shared library, not a per-instance binding.
    expect(qml.includes("readonly property var glyphs")).toBe(false);
  });

  test("GlyphTable.js is a shared library holding every registered name and alias", () => {
    const table = readFileSync(join(root, "Steer/GlyphTable.js"), "utf8");
    expect(table.startsWith(".pragma library")).toBe(true);
    expect(table.includes("const glyphs = ({")).toBe(true);
    for (const name of [...Object.keys(registry), ...Object.keys(aliases)]) {
      expect(table.includes(`"${name}": {`), `missing glyph ${name}`).toBe(true);
    }
  });
});

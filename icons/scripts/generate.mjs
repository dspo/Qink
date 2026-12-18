// Emits Steer/GlyphTable.json + Steer/Glyph.qml from the registry: every icon
// becomes Canvas 2D command arrays in a shared JSON resource consumed by the
// C++ GlyphTable singleton; the QML file is a dumb interpreter.
// Usage: bun icons/scripts/generate.mjs [--out DIR]
//   default: <repo>/Steer/;  --out: <DIR>/{GlyphTable.json,Glyph.qml}
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registry, aliases } from "../src/registry.ts";
import { pathToOps } from "../src/path.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const outIdx = process.argv.indexOf("--out");
const outDir = outIdx >= 0 ? resolve(process.argv[outIdx + 1]) : join(repoRoot, "Steer");

const fmt = (v) => {
  const r = Math.round(v * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
};
const opsValue = (ops) => ops.map((op) => op.map((v) => (typeof v === "number" ? fmt(v) : v)));

const entries = { ...registry };
for (const [alias, target] of Object.entries(aliases)) entries[alias] = registry[target];

const table = {};
for (const [name, entry] of Object.entries(entries)) {
  table[name] = {
    box: entry.box,
    stroke: entry.stroke.map((d) => opsValue(pathToOps(d))),
    fill: entry.fill.map((d) => opsValue(pathToOps(d))),
  };
}
const json = JSON.stringify(table);

const qml = `pragma ComponentBehavior: Bound
import QtQuick

// Generated from @steer/icons (icons/src/registry.ts) — do not edit by hand.
// Regenerate: bun run gen:design
// Line icons on a logical box (20 canonical, 24 for lucide entries); stroke
// width 1.5 on the 20-box basis scaled with the box, round cap/join. Fill
// subpaths (dots, stop) are painted separately, matching the SVG structure.
Canvas {
    id: root

    property string name: "file"
    property color tint: Theme.mutedForeground
    property real size: 20

    width: size
    height: size
    implicitWidth: size
    implicitHeight: size
    antialiasing: true

    // Icons are decorative and stay out of the screen-reader tree.
    Accessible.ignored: true

    onNameChanged: requestPaint()
    onTintChanged: requestPaint()
    onSizeChanged: requestPaint()

    function runOps(ctx, ops) {
        for (let i = 0; i < ops.length; ++i) {
            const op = ops[i]
            switch (op[0]) {
            case "moveTo": ctx.moveTo(op[1], op[2]); break
            case "lineTo": ctx.lineTo(op[1], op[2]); break
            case "bezierCurveTo": ctx.bezierCurveTo(op[1], op[2], op[3], op[4], op[5], op[6]); break
            case "quadraticCurveTo": ctx.quadraticCurveTo(op[1], op[2], op[3], op[4]); break
            case "closePath": ctx.closePath(); break
            }
        }
    }

    onPaint: {
        const ctx = getContext("2d")
        ctx.reset()
        const entry = GlyphTable.entry(root.name)
        const box = entry.box
        ctx.scale(width / box, height / box)
        ctx.lineWidth = 1.5 * box / 20
        ctx.lineCap = "round"
        ctx.lineJoin = "round"
        ctx.strokeStyle = String(root.tint)
        ctx.fillStyle = String(root.tint)
        ctx.beginPath()
        for (const path of entry.stroke)
            root.runOps(ctx, path)
        ctx.stroke()
        ctx.beginPath()
        for (const path of entry.fill)
            root.runOps(ctx, path)
        ctx.fill()
    }
}
`;

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "GlyphTable.json"), json);
writeFileSync(join(outDir, "Glyph.qml"), qml);
console.log(`icons: wrote ${join(outDir, "GlyphTable.json")} + ${join(outDir, "Glyph.qml")}`);

// Emits Steer/GlyphTable.js + Steer/Glyph.qml from the registry: every icon
// becomes Canvas 2D command arrays in a shared .pragma library table (one
// allocation for all instances); the QML file is a dumb interpreter.
// Usage: bun icons/scripts/generate.mjs [--out DIR]
//   default: <repo>/Steer/;  --out: <DIR>/{GlyphTable.js,Glyph.qml}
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
  return String(Object.is(r, -0) ? 0 : r);
};
const opsLiteral = (ops) => "[" + ops.map((op) => "[" + op.map((v) => (typeof v === "string" ? `"${v}"` : fmt(v))).join(",") + "]").join(",") + "]";
const pathsLiteral = (paths, indent) =>
  paths.length === 0
    ? "[]"
    : "[\n" + paths.map((d) => indent + "    " + opsLiteral(pathToOps(d))).join(",\n") + "\n" + indent + "]";

const entries = { ...registry };
for (const [alias, target] of Object.entries(aliases)) entries[alias] = registry[target];

let icons = "";
for (const [name, entry] of Object.entries(entries)) {
  icons += `    "${name}": {\n`;
  icons += `        box: ${entry.box},\n`;
  icons += `        stroke: ${pathsLiteral(entry.stroke, "        ")},\n`;
  icons += `        fill: ${pathsLiteral(entry.fill, "        ")}\n`;
  icons += `    },\n`;
}

const table = `.pragma library

// Generated from @steer/icons (icons/src/registry.ts) — do not edit by hand.
// Regenerate: bun run gen:design
// Module-level const in a stateless library: every Glyph instance shares one
// table allocation instead of re-evaluating a per-instance property binding.
const glyphs = ({
${icons}})
`;

const qml = `pragma ComponentBehavior: Bound
import QtQuick
import "GlyphTable.js" as GlyphTable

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
        const entry = GlyphTable.glyphs[root.name] ?? GlyphTable.glyphs["file"]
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
writeFileSync(join(outDir, "GlyphTable.js"), table);
writeFileSync(join(outDir, "Glyph.qml"), qml);
console.log(`icons: wrote ${join(outDir, "GlyphTable.js")} + ${join(outDir, "Glyph.qml")}`);

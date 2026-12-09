// Emits the checked-in design artifacts from the single token source.
// Usage: bun theme/scripts/generate.mjs [--out DIR]
//   default: <repo>/theme/theme.css + <repo>/Steer/Theme.qml
//   --out:   <DIR>/theme.css + <DIR>/Theme.qml (alignment tests regenerate here)
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sections, qmlExtras } from "../src/tokens.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const outIdx = process.argv.indexOf("--out");
const outDir = outIdx >= 0 ? resolve(process.argv[outIdx + 1]) : null;
const cssPath = outDir ? join(outDir, "theme.css") : join(repoRoot, "theme", "theme.css");
const qmlPath = outDir ? join(outDir, "Theme.qml") : join(repoRoot, "Steer", "Theme.qml");

const allTokens = sections.flatMap((s) => s.tokens);

// ---- theme.css -------------------------------------------------------------
let css = `/*
 * Generated from @steer/theme (theme/src/tokens.ts) — do not edit by hand.
 * Regenerate: bun run gen:design
 *
 * :root carries the light theme plus shared geometry/type tokens;
 * [data-theme="dark"] overrides the full color set. Reference-valued tokens
 * (var(), color-mix()) stay literal: custom properties resolve at the use
 * site, so they follow the dark overrides automatically. color-scheme makes
 * native widgets (scrollbars, inputs) switch with the theme.
 */

:root {
  color-scheme: light;
`;
for (const section of sections) {
  const tokens = section.tokens.filter((t) => t.css !== undefined);
  if (tokens.length === 0) continue;
  css += `\n  /* ${section.title} */\n`;
  for (const t of tokens) {
    if (t.comment) css += `  /* ${t.comment} */\n`;
    css += `  --${t.css}: ${t.light};\n`;
  }
}
css += `}

[data-theme="dark"] {
  color-scheme: dark;
`;
for (const t of allTokens) {
  if (t.css === undefined || t.dark === undefined) continue;
  css += `  --${t.css}: ${t.dark};\n`;
}
css += "}\n";

// ---- Steer/Theme.qml ---------------------------------------------------------
// Color properties keep the exact one-line `dark ? "#…" : "#…"` shape that
// script/theme-token-sync.test.mjs parses.
const extraSections = [];
for (const extra of qmlExtras) {
  if (!extraSections.includes(extra.section)) extraSections.push(extra.section);
}
const sectionOrder = [
  ...sections.map((s) => s.title),
  ...extraSections.filter((title) => !sections.some((s) => s.title === title)),
];

let qml = `pragma ComponentBehavior: Bound
pragma Singleton
import QtQuick

// Generated from @steer/theme (theme/src/tokens.ts) — do not edit by hand.
// Regenerate: bun run gen:design
QtObject {
    id: theme

    property bool dark: false
`;
for (const title of sectionOrder) {
  const section = sections.find((s) => s.title === title);
  const tokens = (section?.tokens ?? []).filter((t) => t.qml !== undefined);
  const extras = qmlExtras.filter((e) => e.section === title);
  if (tokens.length === 0 && extras.length === 0) continue;
  qml += `\n    // ---- ${title} ----\n`;
  for (const t of tokens) {
    if (t.comment) qml += `    // ${t.comment}\n`;
    if ((t.qmlType ?? "color") === "color") {
      const light = t.qmlLight ?? t.light;
      const dark = t.qmlDark ?? t.dark;
      qml += `    readonly property color ${t.qml}: dark ? "${dark}" : "${light}"\n`;
    } else {
      qml += `    readonly property ${t.qmlType} ${t.qml}: ${t.qmlLight ?? t.light}\n`;
    }
  }
  for (const e of extras) {
    if (e.comment) qml += `    // ${e.comment}\n`;
    const readonly = e.writable ? "" : "readonly ";
    if (e.type === "color") {
      qml += `    ${readonly}property color ${e.name}: dark ? "${e.dark}" : "${e.light}"\n`;
    } else {
      qml += `    ${readonly}property ${e.type} ${e.name}: ${e.value}\n`;
    }
  }
}
// Offscreen renders (math grabs) key their ink by job darkness, not the ambient
// theme; the accessor keeps that ink single-sourced with the foreground token.
const fg = sections.flatMap((s) => s.tokens).find((t) => t.qml === "foreground");
qml += `
    function inkFor(isDark: bool): color {
        return isDark ? "${fg.qmlDark ?? fg.dark}" : "${fg.qmlLight ?? fg.light}"
    }
`;
qml += "}\n";

mkdirSync(dirname(cssPath), { recursive: true });
mkdirSync(dirname(qmlPath), { recursive: true });
writeFileSync(cssPath, css);
writeFileSync(qmlPath, qml);
console.log(`theme: wrote ${cssPath}`);
console.log(`theme: wrote ${qmlPath}`);

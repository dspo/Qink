/**
 * Single source of truth for semantic icon geometry (all surfaces).
 *
 * Each entry is stroke/fill subpaths in SVG path d notation on a logical box
 * (20 canonical; 24 for lucide-sourced entries). Stroke width is 1.5 on the
 * 20-box basis, scaled with the box (24-box emits 1.8) so optical weight is
 * identical at any render size. Steer/Glyph.qml is generated from this table
 * (`bun run gen:design`); the React Glyph renders the same d strings as SVG.
 *
 * Canonical geometry (user decision): chat/terminal/branch/search/folder/
 * file/copy come from the pi-app lineage; close/code/tree/alert/stop/globe/
 * reload/commit/archive/more/sidebar/sort/caret-down/caret-right/
 * chevron-left/chevron-right/pulse/pi/check/plus/minus come from the QML
 * lineage; gear is lucide "settings" (ISC, see
 * icons/README.md ledger). diff keeps the QML plus/minus-lines geometry.
 */

export interface GlyphEntry {
  readonly box: 20 | 24;
  /** Stroke subpaths, round cap/join, width 1.5 × box / 20. */
  readonly stroke: readonly string[];
  /** Filled subpaths (dots, stop square). */
  readonly fill: readonly string[];
}

const n = (v: number): string => {
  const r = Math.round(v * 10000) / 10000;
  return String(Object.is(r, -0) ? 0 : r);
};

/** Full circle as two 180° arcs, start at the rightmost point (Canvas arc(0, 2π) shape). */
export function circlePath(cx: number, cy: number, r: number): string {
  return `M${n(cx + r)} ${n(cy)} A${n(r)} ${n(r)} 0 1 1 ${n(cx - r)} ${n(cy)} A${n(r)} ${n(r)} 0 1 1 ${n(cx + r)} ${n(cy)}`;
}

export function ellipsePath(cx: number, cy: number, rx: number, ry: number): string {
  return `M${n(cx + rx)} ${n(cy)} A${n(rx)} ${n(ry)} 0 1 1 ${n(cx - rx)} ${n(cy)} A${n(rx)} ${n(ry)} 0 1 1 ${n(cx + rx)} ${n(cy)}`;
}

/** Rounded rect, clockwise from the top edge after the top-left corner (Canvas arcTo chain shape). */
export function roundRectPath(x: number, y: number, w: number, h: number, r: number): string {
  return (
    `M${n(x + r)} ${n(y)} H${n(x + w - r)} A${n(r)} ${n(r)} 0 0 1 ${n(x + w)} ${n(y + r)} ` +
    `V${n(y + h - r)} A${n(r)} ${n(r)} 0 0 1 ${n(x + w - r)} ${n(y + h)} H${n(x + r)} ` +
    `A${n(r)} ${n(r)} 0 0 1 ${n(x)} ${n(y + h - r)} V${n(y + r)} A${n(r)} ${n(r)} 0 0 1 ${n(x + r)} ${n(y)} Z`
  );
}

export const registry = {
  // ---- Phase 1 additions: codespace file-type / state semantics ----
  // symlink is a corner overlay badge, drawn small over the base file glyph.
  symlink: { box: 20, stroke: ["M12 16 H16 M13.5 13.5 L16 16 L13.5 18.5"], fill: [] },
  "folder-open": {
    box: 20,
    stroke: ["M3.5 15.5 V5 H8 L9.5 6.8 H16.5 V9", "M3.5 15.5 L5.8 9.5 H18.2 L16 15.5 Z"],
    fill: [],
  },
  image: {
    box: 20,
    stroke: [roundRectPath(3.5, 4.5, 13, 11, 2), circlePath(8, 8.5, 1.3), "M5.5 13.5 L9 10 L11.5 12.5 L13 11 L14.5 12.8"],
    fill: [],
  },
  "arrow-left-right": {
    box: 20,
    stroke: ["M4 7.5 H16 M13 4.5 L16 7.5 L13 10.5", "M16 12.5 H4 M7 9.5 L4 12.5 L7 15.5"],
    fill: [],
  },
  braces: {
    box: 20,
    stroke: [
      "M8 4.5 C6.5 4.5 6.5 6 6.5 7.5 C6.5 9 5.5 10 4.5 10 C5.5 10 6.5 11 6.5 12.5 C6.5 14 6.5 15.5 8 15.5",
      "M12 4.5 C13.5 4.5 13.5 6 13.5 7.5 C13.5 9 14.5 10 15.5 10 C14.5 10 13.5 11 13.5 12.5 C13.5 14 13.5 15.5 12 15.5",
    ],
    fill: [],
  },
  text: { box: 20, stroke: ["M5 6 H15 M5 10 H15 M5 14 H11"], fill: [] },
  hash: { box: 20, stroke: ["M7.5 4.5 L6 15.5 M13.5 4.5 L12 15.5 M4.5 8 H16 M4 12 H15.5"], fill: [] },
  // markup keeps the slashed code form; canonical "code" stays slash-less.
  markup: {
    box: 20,
    stroke: ["M7.5 6.5 L3.5 10 L7.5 13.5 M12.5 6.5 L16.5 10 L12.5 13.5 M11.5 4.5 L8.5 15.5"],
    fill: [],
  },
  sliders: {
    box: 20,
    stroke: ["M4 7 H10 M14 7 H16 M4 13 H6 M10 13 H16", circlePath(12, 7, 2), circlePath(8, 13, 2)],
    fill: [],
  },
  // ---- pi-app canonical geometry ----
  chat: { box: 20, stroke: ["M4 5.5 H16 V13 H9 L5.5 16.5 V13 H4 Z"], fill: [] },
  terminal: {
    box: 20,
    stroke: [roundRectPath(3, 4, 14, 12, 2.5), "M6 8 L8.5 10 L6 12 M10 12.5 H14"],
    fill: [],
  },
  branch: {
    box: 20,
    stroke: [
      circlePath(6, 5.5, 2),
      circlePath(6, 14.5, 2),
      circlePath(14, 7.5, 2),
      "M6 7.5 V12.5 M14 9.5 C14 12.5 10 11.5 8.5 13",
    ],
    fill: [],
  },
  search: { box: 20, stroke: [circlePath(8.8, 8.8, 4.6), "M12.2 12.2 L16.5 16.5"], fill: [] },
  folder: { box: 20, stroke: ["M3.5 15.5 V5 H8 L9.5 6.8 H16.5 V15.5 Z"], fill: [] },
  file: { box: 20, stroke: ["M5 3 H12 L15.5 6.5 V17 H5 Z M12 3 V6.5 H15.5"], fill: [] },
  copy: { box: 20, stroke: [roundRectPath(7.5, 7.5, 9, 9, 1.8), "M12.5 4.5 H4.5 V12.5"], fill: [] },

  // ---- QML canonical geometry ----
  close: { box: 20, stroke: ["M6 6 L14 14 M14 6 L6 14"], fill: [] },
  code: { box: 20, stroke: ["M8 6 L4.5 10 L8 14 M12 6 L15.5 10 L12 14"], fill: [] },
  tree: {
    box: 20,
    stroke: [
      roundRectPath(3.5, 3.5, 3, 3, 0.5),
      roundRectPath(3.5, 8.5, 3, 3, 0.5),
      roundRectPath(3.5, 13.5, 3, 3, 0.5),
      "M8 5 L16.5 5 M8 10 L16.5 10 M8 15 L16.5 15",
    ],
    fill: [],
  },
  alert: {
    box: 20,
    stroke: ["M10 4 L16.8 15.5 L3.2 15.5 Z", "M10 8.6 L10 11.8"],
    fill: [circlePath(10, 13.9, 0.8)],
  },
  stop: { box: 20, stroke: [], fill: [roundRectPath(6.5, 6.5, 7, 7, 1.5)] },
  globe: {
    box: 20,
    // Meridian is the circle squashed 0.45× horizontally (rx = 2.925).
    stroke: [circlePath(10, 10, 6.5), ellipsePath(10, 10, 2.925, 6.5), "M3.5 10 L16.5 10"],
    fill: [],
  },
  reload: {
    box: 20,
    // Arc endpoints of Canvas arc(10, 10, 6, -0.4, 4.4), 275° clockwise sweep.
    stroke: ["M15.5264 7.6635 A6 6 0 1 1 8.156 4.2904", "M17 6.5 L15.5 7.7 L14.3 6"],
    fill: [],
  },
  commit: { box: 20, stroke: [circlePath(10, 10, 2.8), "M2.5 10 L7.2 10 M12.8 10 L17.5 10"], fill: [] },
  archive: {
    box: 20,
    stroke: [roundRectPath(3.5, 4.5, 13, 3.5, 1), "M5.5 8 L5.5 15.5 L14.5 15.5 L14.5 8", "M8.3 11 L11.7 11"],
    fill: [],
  },
  more: { box: 20, stroke: [], fill: [circlePath(4.8, 10, 1.3), circlePath(10, 10, 1.3), circlePath(15.2, 10, 1.3)] },
  sidebar: { box: 20, stroke: [roundRectPath(3.5, 4.5, 13, 11, 2), "M8.5 4.5 L8.5 15.5"], fill: [] },
  sort: { box: 20, stroke: ["M4 6 L16 6 M4 10 L11 10 M4 14 L7.5 14"], fill: [] },
  "caret-down": { box: 20, stroke: ["M6 8.5 L10 12.5 L14 8.5"], fill: [] },
  "caret-right": { box: 20, stroke: ["M8 6 L12 10 L8 14"], fill: [] },
  "chevron-left": { box: 20, stroke: ["M11.5 5 L7 10 L11.5 15"], fill: [] },
  "chevron-right": { box: 20, stroke: ["M8.5 5 L13 10 L8.5 15"], fill: [] },
  pulse: { box: 20, stroke: ["M3 10 L7 10 L9 5.5 L11.5 14.5 L13 10 L17 10"], fill: [] },
  pi: {
    box: 20,
    stroke: ["M5.5 6.5 L14.5 6.5 M8.8 6.5 L8.8 13 Q8.8 14.8 7 15.3 M12.6 6.5 L12.6 13.4 Q12.6 15 14.2 15"],
    fill: [],
  },
  check: { box: 20, stroke: ["M5 10.5 L8.5 14 L15 6.5"], fill: [] },
  plus: { box: 20, stroke: ["M10 5 L10 15 M5 10 L15 10"], fill: [] },
  minus: { box: 20, stroke: ["M5 10 L15 10"], fill: [] },
  diff: { box: 20, stroke: ["M5 5.5 L15 5.5 M10 3 L10 8 M5 14.5 L15 14.5"], fill: [] },

  // ---- lucide "settings" + tool-kind icons (ISC, 24-box; see README ledger) ----
  "grip-vertical": {
    box: 24,
    stroke: [
      circlePath(9, 5, 1),
      circlePath(9, 12, 1),
      circlePath(9, 19, 1),
      circlePath(15, 5, 1),
      circlePath(15, 12, 1),
      circlePath(15, 19, 1),
    ],
    fill: [],
  },
  gear: {
    box: 24,
    stroke: [
      "M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915",
      circlePath(12, 12, 3),
    ],
    fill: [],
  },
  bot: {
    box: 24,
    stroke: [
      "M12 8V4H8",
      roundRectPath(4, 8, 16, 12, 2),
      "M2 14H4",
      "M20 14H22",
      "M15 13V15",
      "M9 13V15",
    ],
    fill: [],
  },
  "file-text": {
    box: 24,
    stroke: [
      "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
      "M14 2v5a1 1 0 0 0 1 1h5",
      "M10 9H8",
      "M16 13H8",
      "M16 17H8",
    ],
    fill: [],
  },
  "file-diff": {
    box: 24,
    stroke: [
      "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
      "M9 10h6",
      "M12 13V7",
      "M9 17h6",
    ],
    fill: [],
  },
  "file-pen": {
    box: 24,
    stroke: [
      "M12.659 22H18a2 2 0 0 0 2-2V8a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 14 2H6a2 2 0 0 0-2 2v9.34",
      "M14 2v5a1 1 0 0 0 1 1h5",
      "M10.378 12.622a1 1 0 0 1 3 3.003L8.36 20.637a2 2 0 0 1-.854.506l-2.867.837a.5.5 0 0 1-.62-.62l.836-2.869a2 2 0 0 1 .506-.853z",
    ],
    fill: [],
  },
  "list-checks": {
    box: 24,
    stroke: ["M13 5h8", "M13 12h8", "M13 19h8", "m3 17 2 2 4-4", "m3 7 2 2 4-4"],
    fill: [],
  },
  wrench: {
    box: 24,
    stroke: [
      "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z",
    ],
    fill: [],
  },
  download: {
    box: 24,
    stroke: ["M12 15V3", "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5"],
    fill: [],
  },
  "rotate-ccw": {
    box: 24,
    stroke: [
      "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8",
      "M3 3v5h5",
    ],
    fill: [],
  },

  // ---- brand mascot (24-box) ----
  // Meerkat "thinking" state: path d verbatim from
  // resources/brand/mascot/meerkat-thinking.svg (circles via circlePath). QML
  // surfaces draw it through Glyph so it follows Theme tint; the SVG asset's
  // stroke="currentColor" has no CSS context under an Image (Qt SVG falls back
  // to black — invisible on dark). Stroke width follows the registry rule (1.8
  // on the 24 box; the asset itself is 2).
  "meerkat-thinking": {
    box: 24,
    stroke: [
      "M8.5 3.5a5.5 5.5 0 0 1 7 0",
      "M4.5 13C4.5 9 7.8 6.5 12 6.5s7.5 2.5 7.5 6.5c0 4-3.2 7.5-7.5 7.5S4.5 17 4.5 13Z",
      "M4.6 11.5a2 2 0 0 0-1.6 2c0 1 .7 1.8 1.7 2",
      "M19.4 11.5a2 2 0 0 1 1.6 2c0 1-.7 1.8-1.7 2",
      circlePath(9, 13, 1.2),
      circlePath(15, 13, 1.2),
      "M11.5 16.5h1",
    ],
    fill: [],
  },

  // ---- additions ----
  circle: { box: 20, stroke: [circlePath(10, 10, 6.5)], fill: [] },
  "circle-slash": { box: 20, stroke: [circlePath(10, 10, 6.5), "M5.4 14.6 L14.6 5.4"], fill: [] },
  // In-progress state cue: circle outline with the left half filled (sweep 0
  // arcs through the left side), matching the retired ◐ character's semantics.
  "circle-half": { box: 20, stroke: [circlePath(10, 10, 6.5)], fill: ["M10 3.5 A6.5 6.5 0 0 0 10 16.5 Z"] },
  // 加载指示器（pi-app Spinner 同款）：Lucide "loader-circle"（ISC），24 盒原路径。
  // 用法：持续旋转；不要用其它图形临时充当 spinner。
  "loader-circle": { box: 24, stroke: ["M21 12a9 9 0 1 1-6.219-8.56"], fill: [] },
  // 待办三态（pi-app 计划节同款，Lucide ISC）：未执行 Circle / 进行中 CircleChevronsRight /
  // 已完成 CircleCheckBig；另备 CircleChevronRight / CircleX / CircleAlert / CirclePause。
  "circle-chevron-right": { box: 24, stroke: [circlePath(12, 12, 10), "M10 8 L14 12 L10 16"], fill: [] },
  // 待办「进行中」pi-app 同款：CircleChevronsRight（双 chevron，不是单 chevron）
  "circle-chevrons-right": { box: 24, stroke: [circlePath(12, 12, 10), "M14 15 L17 12 L14 9", "M8 15 L11 12 L8 9"], fill: [] },
  // 提问卡头部图标（pi-app MessageCircleQuestion 同款）
  "message-circle-question": { box: 24, stroke: [
  "M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719",
  "M9 9.5a3 2.5 0 0 1 6 0c0 2-2 2-3 3.5",
  "M12 17h.01"], fill: [] },
  // 选区工具条「批注」pi-app 同款：MessageSquarePlus
  "message-square-plus": { box: 24, stroke: [
  "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z",
  "M12 8v6", "M9 11h6"], fill: [] },
  "circle-check-big": { box: 24, stroke: ["M21.801 10 A10 10 0 1 1 17 3.335", "M9 11 L12 14 L22 4"], fill: [] },
  "circle-x": { box: 24, stroke: [circlePath(12, 12, 10), "M15 9 L9 15", "M9 9 L15 15"], fill: [] },
  "circle-alert": { box: 24, stroke: [circlePath(12, 12, 10), "M12 8 L12 12", "M12 16 L12.01 16"], fill: [] },
  // 工具失败状态（Piano ToolCard）：Lucide "exclamation-mark"（ISC），24 盒原路径。
  "exclamation-mark": { box: 24, stroke: ["M12 15V4", "M12 20h.01"], fill: [] },
  "circle-pause": { box: 24, stroke: [circlePath(12, 12, 10), "M10 9 L10 15", "M14 9 L14 15"], fill: [] },
  "arrow-up": { box: 20, stroke: ["M10 15 L10 5.5 M6.5 9 L10 5.5 L13.5 9"], fill: [] },
  // arrow-up mirrored across y = 10
  "arrow-down": { box: 20, stroke: ["M10 5 L10 14.5 M6.5 11 L10 14.5 L13.5 11"], fill: [] },
  "chevron-up": { box: 20, stroke: ["M5.5 12 L10 7.5 L14.5 12"], fill: [] },

  // ---- QML-side only ----
  sparkles: {
    box: 20,
    stroke: ["M10 3.5 Q10.9 9.1 16.5 10 Q10.9 10.9 10 16.5 Q9.1 10.9 3.5 10 Q9.1 9.1 10 3.5 Z"],
    fill: [],
  },
  claude: {
    box: 20,
    // Eight spokes at π/8 + j·π/4, radius 2 → 6.5.
    stroke: [
      "M11.8478 10.7654 L16.0052 12.4874 M10.7654 11.8478 L12.4874 16.0052 " +
        "M9.2346 11.8478 L7.5126 16.0052 M8.1522 10.7654 L3.9948 12.4874 " +
        "M8.1522 9.2346 L3.9948 7.5126 M9.2346 8.1522 L7.5126 3.9948 " +
        "M10.7654 8.1522 L12.4874 3.9948 M11.8478 9.2346 L16.0052 7.5126",
    ],
    fill: [],
  },
  codex: {
    box: 20,
    // Left semicircle, then the connector stub into the right semicircle.
    stroke: ["M7.3 13.2 A3.2 3.2 0 0 1 7.3 6.8", "M13.9 6.8 L12.7 6.8 A3.2 3.2 0 0 1 12.7 13.2"],
    fill: [],
  },
  copilot: {
    box: 20,
    stroke: [roundRectPath(3.5, 7, 13, 6.5, 3), roundRectPath(5.8, 8.7, 3, 3.2, 1), roundRectPath(11.2, 8.7, 3, 3.2, 1)],
    fill: [],
  },
  expand: { box: 20, stroke: ["M7 4 L4 4 L4 7 M13 16 L16 16 L16 13"], fill: [] },

  // ---- pi-side only ----
  pencil: { box: 20, stroke: ["M4.5 15.5 L5.5 12.5 L12.5 5.5 L14.5 7.5 L7.5 14.5 Z M11 7 L13 9"], fill: [] },
  bolt: { box: 20, stroke: ["M10.8 3 L5 11 H9.2 L8.2 17 L15 8.5 H10.5 Z"], fill: [] },
  steer: { box: 20, stroke: ["M5 15.5 V10 A4 4 0 0 1 9 6 H14.5 M11.5 3 L14.5 6 L11.5 9"], fill: [] },
  "chevrons-down": { box: 20, stroke: ["M6 5.5 L10 9.5 L14 5.5 M6 10.5 L10 14.5 L14 10.5"], fill: [] },
  "chevrons-up": { box: 20, stroke: ["M6 9.5 L10 5.5 L14 9.5 M6 14.5 L10 10.5 L14 14.5"], fill: [] },
  lock: {
    box: 20,
    stroke: ["M7 9.5 V7.5 A3 3 0 0 1 13 7.5 V9.5", roundRectPath(5.5, 9.5, 9, 6.5, 1.5)],
    fill: [],
  },
} satisfies Record<string, GlyphEntry>;

export type RegistryName = keyof typeof registry;

/** Alternate names resolving to a canonical entry. */
export const aliases = {
  send: "arrow-up",
} satisfies Record<string, RegistryName>;

export type AliasName = keyof typeof aliases;

export function resolveGlyph(name: RegistryName | AliasName): GlyphEntry {
  const canonical = Object.hasOwn(aliases, name) ? aliases[name as AliasName] : (name as RegistryName);
  return registry[canonical];
}

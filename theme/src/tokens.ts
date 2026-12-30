/**
 * Single source of truth for the Zu design language (QML shell + codespace-app).
 *
 * Two checked-in artifacts are generated from this table:
 *   - theme/theme.css  (:root light + [data-theme="dark"] overrides)
 *   - Steer/Theme.qml  (QML singleton, same semantics)
 * Regenerate with `bun run gen:design`; alignment tests pin the artifacts
 * byte-for-byte.
 *
 * pi-app is exempt: its session page carries its own design system
 * (docs/pi-app-v2-design.md) and declares its tokens locally.
 *
 * Notation contract: CSS values stay literal (var()/color-mix()/rgba()
 * references resolve at the use site, so dark overrides propagate through
 * them). QML colors use #RRGGBB / #AARRGGBB literals; qmlLight/qmlDark
 * carry the QML notation wherever it differs from the CSS one.
 */

export interface Token {
  /** CSS custom property name without the leading --; absent = QML-only. */
  readonly css?: string;
  /** Light value in verbatim CSS notation. */
  readonly light: string;
  /** Dark override; absent = declared only in :root. */
  readonly dark?: string;
  /** QML property name; absent = CSS-only token. */
  readonly qml?: string;
  /** QML right-hand side overrides (notation differs, or unit stripping). */
  readonly qmlLight?: string;
  readonly qmlDark?: string;
  /** QML property type; defaults to "color". Non-color RHS is emitted raw. */
  readonly qmlType?: "color" | "int" | "string";
  readonly comment?: string;
}

export interface Section {
  readonly title: string;
  readonly tokens: readonly Token[];
}

/** QML-only constant (no CSS counterpart exists or is planned). */
export interface QmlExtra {
  readonly name: string;
  readonly type: "color" | "int" | "real" | "string" | "bool";
  /** Section whose QML block this constant joins. */
  readonly section: string;
  readonly light?: string;
  readonly dark?: string;
  /** Raw RHS expression for non-color constants. */
  readonly value?: string;
  /** Writable (mode switches, test seams); defaults to readonly. */
  readonly writable?: boolean;
  readonly comment?: string;
}

export const sections: readonly Section[] = [
  {
    title: "Geometry",
    tokens: [
      { css: "radius", light: "10px", qml: "radiusRow", qmlType: "int", qmlLight: "10" },
      { css: "radius-card", light: "12px", qml: "radiusCard", qmlType: "int", qmlLight: "12" },
      { css: "radius-control", light: "8px", qml: "radiusControl", qmlType: "int", qmlLight: "8" },
      { css: "radius-small", light: "4px", qml: "radiusSmall", qmlType: "int", qmlLight: "4" },
      { css: "radius-full", light: "999px", qml: "radiusFull", qmlType: "int", qmlLight: "999" },
    ],
  },
  {
    title: "Fonts",
    tokens: [
      {
        css: "sheet-font",
        light:
          '"Geist", -apple-system, BlinkMacSystemFont, "Segoe UI",\n    "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
      },
      {
        css: "sheet-font-mono",
        light: '"JetBrains Mono", ui-monospace, Menlo, Consolas,\n    "Liberation Mono", monospace',
      },
    ],
  },
  {
    title: "Colors",
    tokens: [
      { css: "background", light: "#ffffff", dark: "#131316", qml: "background" },
      { css: "web-page", light: "#ffffff", dark: "#ffffff" },
      {
        css: "foreground",
        light: "#000000",
        dark: "#e8e8ea",
        qml: "foreground",
        comment:
          "Ink ramp on white: foreground 100%, muted-foreground 60% (0x66 + 5 cold blue), faint 45.5% (#8b, one step off 45%).",
      },
      { css: "card", light: "#ffffff", dark: "#1b1b1f", qml: "card" },
      { css: "card-foreground", light: "var(--foreground)", dark: "var(--foreground)" },
      { css: "popover", light: "#ffffff", dark: "#1e1e23", qml: "popover" },
      { css: "popover-foreground", light: "var(--foreground)", dark: "var(--foreground)" },
      { css: "primary", light: "#6d5ae0", dark: "#8b7cf6", qml: "primary" },
      { css: "primary-foreground", light: "#ffffff", dark: "#14121c", qml: "primaryForeground" },
      { css: "secondary", light: "var(--raised)", dark: "var(--raised)" },
      { css: "secondary-foreground", light: "var(--foreground)", dark: "var(--foreground)" },
      { css: "muted", light: "#f2f2f4", dark: "#232327", qml: "muted" },
      { css: "muted-foreground", light: "#66666b", dark: "#a0a0a8", qml: "mutedForeground" },
      { css: "accent", light: "#f1eefc", dark: "#2a2340", qml: "accent" },
      {
        css: "accent-foreground",
        light: "#1d1d1f",
        dark: "#f2f1f7",
        comment:
          "Ink on --accent chips: deliberately not var(--foreground) — pure black is too heavy on the pale purple; the dark value likewise differs from dark foreground. Do not turn this into a var() reference.",
      },
      { css: "destructive", light: "#d93848", dark: "#ff6170", qml: "destructive" },
      { css: "border", light: "#dedee3", dark: "#2d2d33", qml: "borderColor" },
      { css: "input", light: "#d7d7dc", dark: "#34343a" },
      { css: "ring", light: "#b8b0e8", dark: "#6e6e78", qml: "ring" },
      { css: "sidebar", light: "#fafafd", dark: "#171719", qml: "sidebar" },
      { css: "sidebar-foreground", light: "var(--foreground)", dark: "var(--foreground)" },
      { css: "inset", light: "#f7f7f9", dark: "#101013", qml: "inset" },
      { css: "raised", light: "#f6f6f8", dark: "#202024", qml: "raised" },
      { css: "line", light: "#e4e4e8", dark: "#26262b", qml: "line" },
      { css: "hover", light: "#f0f0f3", dark: "#202025", qml: "hover" },
      {
        qml: "hoverOff",
        light: "#00f0f0f3",
        dark: "#00202025",
        comment:
          "Fade-out endpoints for hover/line: same RGB, alpha=0. ColorAnimation to \"transparent\" interpolates RGB toward black mid-flight, flashing a heavy gray when a hover tint leaves.",
      },
      { qml: "lineOff", light: "#00e4e4e8", dark: "#0026262b" },
      { css: "faint", light: "#8b8b91", dark: "#6f6f78", qml: "faint" },
      { css: "up", light: "#1a8f5f", dark: "#45d49a", qml: "up" },
      { css: "warn", light: "#b26a00", dark: "#ffb547", qml: "warn" },
      { css: "meerkat-outline", light: "#4a3626", dark: "#8a6c4a" },
      { css: "meerkat-body", light: "#c89b6d", dark: "#c89b6d" },
      { css: "meerkat-belly", light: "#e6c79c", dark: "#e6c79c" },
      { css: "meerkat-eye", light: "#3b2a20", dark: "#2b1f18" },
      { css: "meerkat-tail", light: "#5a4532", dark: "#8a6c4a" },
      { css: "info", light: "#3d63d1", dark: "#7ea8ff", qml: "info" },
      { css: "info-foreground", light: "#ffffff", dark: "#14121c", qml: "infoForeground" },
      {
        qml: "sheetsQuad1",
        light: "#1f74bf",
        dark: "#7abdff",
        comment:
          "Equal-lightness quad palette for the sheets count icon (OKLCH L=.55/C=.14 light, L=.78/C=.12 dark) — cancels the warm-color advance effect. Order: 1 top-left blue, 2 top-right purple, 3 bottom-left green, 4 bottom-right amber. Identity colors, not state: never reused from state tokens, never recolored on hover/selection.",
      },
      { qml: "sheetsQuad2", light: "#795dba", dark: "#bda8fc" },
      { qml: "sheetsQuad3", light: "#1c8742", dark: "#7ccd8e" },
      { qml: "sheetsQuad4", light: "#a06200", dark: "#e4ac59" },
      {
        qml: "sky",
        light: "#0284c7",
        dark: "#7dd3fc",
        comment: "Sandbox access-mode trigger tint; the full-access tier stays warn.",
      },
      {
        css: "brand",
        light: "#6d5ae0",
        dark: "#8b7cf6",
        qml: "brand",
        comment: "Dark brand is unified with dark primary (#8b7cf6, user decision).",
      },
      {
        css: "brand-tint",
        light: "rgba(109, 90, 224, 0.12)",
        dark: "rgba(139, 124, 246, 0.16)",
        qml: "brandTint",
        qmlLight: "#1f6d5ae0",
        qmlDark: "#298b7cf6",
      },
      { css: "track", light: "#ececef", dark: "#0e0e11", qml: "track" },
      { css: "knob", light: "#ffffff", dark: "#9a9da3" },
      { css: "code", light: "#41424a", dark: "#d9dde3", qml: "code" },
      {
        css: "scrollbar-thumb",
        light: "color-mix(in srgb, var(--muted-foreground) 50%, var(--background))",
        dark: "color-mix(in srgb, var(--muted-foreground) 50%, var(--background))",
      },
      {
        css: "scrollbar-thumb-hover",
        light: "color-mix(in srgb, var(--muted-foreground) 80%, var(--background))",
        dark: "color-mix(in srgb, var(--muted-foreground) 80%, var(--background))",
      },
      {
        css: "scrim",
        light: "rgba(17, 17, 20, 0.38)",
        dark: "rgba(0, 0, 0, 0.55)",
        qml: "scrim",
        qmlLight: "#61111114",
        qmlDark: "#8c000000",
      },
      { css: "destructive-foreground", light: "#ffffff", dark: "#14121c" },
      {
        css: "shadow",
        light: "rgba(20, 18, 40, 0.08)",
        dark: "rgba(0, 0, 0, 0.4)",
        qml: "shadow",
        qmlLight: "#14141228",
        qmlDark: "#66000000",
      },
      {
        css: "shadow-strong",
        light: "rgba(20, 18, 40, 0.14)",
        dark: "rgba(0, 0, 0, 0.55)",
        qml: "shadowStrong",
        qmlLight: "#24141228",
        qmlDark: "#8c000000",
      },
      { css: "shadow-inset", light: "rgba(20, 18, 40, 0.06)", dark: "rgba(0, 0, 0, 0.35)" },
      { css: "toast", light: "#ffffff", dark: "#1e1e23" },
    ],
  },
  {
    title: "Type scale",
    tokens: [
      { css: "text-ui-2xs", light: "10px", qml: "ui2xs", qmlType: "int", qmlLight: "10" },
      { css: "text-ui-xs", light: "11px", qml: "uiXs", qmlType: "int", qmlLight: "11" },
      { css: "text-ui-sm", light: "12px", qml: "uiSm", qmlType: "int", qmlLight: "12" },
      { css: "text-ui-base", light: "13px", qml: "uiBase", qmlType: "int", qmlLight: "13" },
      { css: "text-ui-lg", light: "14px", qml: "uiLg", qmlType: "int", qmlLight: "14" },
      { css: "text-reading-base", light: "15px", qml: "readingBase", qmlType: "int", qmlLight: "15" },
      { css: "text-reading-lg", light: "16px", qml: "readingLg", qmlType: "int", qmlLight: "16" },
      { css: "font-weight-regular", light: "400", qml: "weightRegular", qmlType: "int" },
      { css: "font-weight-medium", light: "500", qml: "weightMedium", qmlType: "int" },
      { css: "font-weight-semibold", light: "600", qml: "weightSemibold", qmlType: "int" },
    ],
  },
  {
    title: "Spacing",
    tokens: [
      { css: "space-1", light: "2px", qml: "space1", qmlType: "int", qmlLight: "2" },
      { css: "space-2", light: "4px", qml: "space2", qmlType: "int", qmlLight: "4" },
      { css: "space-3", light: "6px", qml: "space3", qmlType: "int", qmlLight: "6" },
      { css: "space-4", light: "8px", qml: "space4", qmlType: "int", qmlLight: "8" },
      { css: "space-5", light: "10px", qml: "space5", qmlType: "int", qmlLight: "10" },
      { css: "space-6", light: "12px", qml: "space6", qmlType: "int", qmlLight: "12" },
      { css: "space-7", light: "16px", qml: "space7", qmlType: "int", qmlLight: "16" },
      { css: "space-8", light: "24px", qml: "space8", qmlType: "int", qmlLight: "24" },
      { css: "space-9", light: "32px", qml: "space9", qmlType: "int", qmlLight: "32" },
      { css: "space-10", light: "48px", qml: "space10", qmlType: "int", qmlLight: "48" },
    ],
  },
  {
    title: "Elevation",
    tokens: [
      { css: "elevation-1", light: "0 1px 2px var(--shadow)" },
      { css: "elevation-2", light: "0 1px 2px var(--shadow), 0 8px 24px var(--shadow)" },
      { css: "elevation-3", light: "0 2px 6px var(--shadow), 0 18px 44px var(--shadow-strong)" },
    ],
  },
  {
    title: "Motion",
    tokens: [
      { css: "motion-fast", light: "120ms", qml: "motionFast", qmlType: "int", qmlLight: "120" },
      { css: "motion-medium", light: "180ms", qml: "motionMedium", qmlType: "int", qmlLight: "180" },
      { css: "motion-slide", light: "260ms", qml: "motionSlide", qmlType: "int", qmlLight: "260" },
      {
        css: "easing-enter",
        light: "cubic-bezier(0, 0, 0.2, 1)",
        qml: "easingEnter",
        qmlType: "int",
        qmlLight: "Easing.OutCubic",
        comment: "Decelerate (entering surfaces); QML counterpart is the nearest easing type.",
      },
      {
        css: "easing-exit",
        light: "cubic-bezier(0.4, 0, 1, 1)",
        qml: "easingExit",
        qmlType: "int",
        qmlLight: "Easing.InCubic",
        comment: "Accelerate (leaving surfaces).",
      },
    ],
  },
  {
    title: "Domain: git / diff",
    tokens: [
      { css: "git-modified", light: "#9a6700", dark: "#d9b64a" },
      { css: "git-added", light: "#1a7f37", dark: "#57ab5a" },
      { css: "git-untracked", light: "#2da44e", dark: "#6cc070" },
      { css: "git-deleted", light: "#cf222e", dark: "#e57368" },
      { css: "git-renamed", light: "#0969da", dark: "#6cb6ff" },
      { css: "git-conflicted", light: "#d1242f", dark: "#ff6b5e" },
      { css: "diff-add-bg", light: "#e6ffec", dark: "rgba(46, 160, 67, 0.15)" },
      { css: "diff-del-bg", light: "#ffebe9", dark: "rgba(248, 81, 73, 0.15)" },
      { css: "diff-hunk-bg", light: "#ddf4ff", dark: "rgba(56, 139, 253, 0.15)" },
      { css: "diff-hunk-fg", light: "#0550ae", dark: "#6cb6ff" },
    ],
  },
  {
    title: "Domain: markdown",
    tokens: [
      {
        css: "md-text",
        light: "#1a1a1a",
        dark: "#eeeeee",
        qml: "mdText",
        comment:
          "opencode v2 markdown palette (packages/tui/src/theme/assets/v2/opencode.json, MIT); light 值沿用其 light 主题（对比度取舍为用户裁决，见 docs/design-language.md §5）。",
      },
      { css: "md-heading", light: "#d68c27", dark: "#9d7cd8", qml: "mdHeading" },
      { css: "md-strong", light: "#d68c27", dark: "#f5a742", qml: "mdStrong" },
      { css: "md-emphasis", light: "#b0851f", dark: "#e5c07b", qml: "mdEmphasis" },
      { css: "md-code", light: "#3d9a57", dark: "#7fd88f", qml: "mdCode" },
      { css: "md-link-text", light: "#318795", dark: "#56b6c2", qml: "mdLinkText" },
      { css: "md-block-quote", light: "#b0851f", dark: "#e5c07b", qml: "mdBlockQuote" },
      { css: "md-horizontal-rule", light: "#8a8a8a", dark: "#808080", qml: "mdHorizontalRule" },
      { css: "md-list-item", light: "#3b7dd8", dark: "#fab283", qml: "mdListItem" },
      { css: "md-list-enumeration", light: "#318795", dark: "#56b6c2", qml: "mdListEnumeration" },
      { css: "md-code-block", light: "#1a1a1a", dark: "#eeeeee", qml: "mdCodeBlock" },
    ],
  },
  {
    title: "Domain: code highlight",
    tokens: [
      {
        css: "code-keyword",
        light: "#d73a49",
        dark: "#f97583",
        qml: "codeKeyword",
        comment:
          "GitHub Light / GitHub Dark syntax palette (Shiki themes github-light/github-dark, MIT; Copyright (c) 2021 Pine Wu, (c) 2023 Anthony Fu, https://github.com/shikijs/shiki). Hex values only; Piano CodeCard maps tree-sitter slots onto these hues. keyword / operator / preproc share this token.",
      },
      { css: "code-string", light: "#032f62", dark: "#9ecbff", qml: "codeString" },
      {
        css: "code-comment",
        light: "#6a737d",
        dark: "#8b949e",
        qml: "codeComment",
        comment:
          "Dark comment uses GitHub's current #8b949e (vs classic #6a737d) for WCAG AA contrast on dark surfaces (3.85:1 -> 6.03:1).",
      },
      { css: "code-entity", light: "#6f42c1", dark: "#b392f0", qml: "codeEntity" },
      { css: "code-constant", light: "#005cc5", dark: "#79b8ff", qml: "codeConstant" },
      { css: "code-regex", light: "#032f62", dark: "#dbedff", qml: "codeRegex" },
    ],
  },
];

export const qmlExtras: readonly QmlExtra[] = [
  { name: "radiusCanvas", type: "int", section: "Geometry", value: "14" },
  {
    name: "monoFont",
    type: "string",
    section: "Fonts",
    value: '"JetBrains Mono"',
    comment:
      "Supplied app-wide by the FontLoader in Main.qml (bundled assets/fonts/jetbrains-mono); Qt font matching falls back to the platform monospace when the family is unavailable.",
  },
  {
    name: "reduceMotion",
    type: "bool",
    section: "Motion",
    writable: true,
    value: 'Qt.application.arguments.indexOf("--reduce-motion") >= 0',
    comment:
      "Qt has no cross-platform system reduce-motion API; the host exposes --reduce-motion as an explicit flag (pages use prefers-reduced-motion for the same semantics). Writable for tests and a future settings page.",
  },
  { name: "swHeight", type: "int", section: "Tab switcher", value: "34" },
  { name: "swPill", type: "int", section: "Tab switcher", value: "26" },
  { name: "swInset", type: "int", section: "Tab switcher", value: "3" },
  { name: "swGap", type: "int", section: "Tab switcher", value: "2" },
  { name: "swPlus", type: "int", section: "Tab switcher", value: "34" },
  { name: "swLift", type: "int", section: "Tab switcher", value: "2" },
  { name: "swMargin", type: "int", section: "Tab switcher", value: "3" },
  { name: "swMinTab", type: "int", section: "Tab switcher", value: "72" },
  { name: "swContentInset", type: "int", section: "Tab switcher", value: "4" },
];

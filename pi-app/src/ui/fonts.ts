/**
 * Font families for sheet content: Geist for prose, Geist Mono for code
 * (pi-app sheet divergence — user-approved restore; codespace/QML keep JBM).
 * Faces are single-sourced from @steer/theme/assets/fonts (SIL OFL) through
 * the @font-face rules in ui/theme.css; the values reference the theme token
 * stacks, which carry the system fallbacks.
 */
export const SHEET_FONT = "var(--sheet-font)";
export const SHEET_MONO = "var(--sheet-font-mono)";

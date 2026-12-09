/**
 * Facade over @steer/icons: Glyph and GlyphName are re-exported so consumer
 * import paths stay unchanged while geometry lives in the single declaration
 * point (icons/src/registry.ts, shared with the QML shell). Motion, elevation,
 * Dot and Chip remain pi-app surface helpers, all token-referenced.
 * reduceMotion mirrors the nsh primitive: matchMedia reduced-motion, signaled.
 */
import type { CSSProperties } from "react";
import { signal } from "@preact/signals-core";
import { token } from "./tokens";

export { Glyph } from "@steer/icons";
export type { GlyphName } from "@steer/icons";

/** True when the user prefers reduced motion (nsh reduceMotion, signaled).
 * The backing signal is exported as a test seam (per the i18n setLocale
 * precedent): happy-dom's matchMedia returns a fresh object each call and the
 * change listener is unreachable, so tests drive .value directly. */
export const reducedMotion = signal(
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches,
);
if (typeof matchMedia === "function") {
  const media = matchMedia("(prefers-reduced-motion: reduce)");
  media.addEventListener("change", () => (reducedMotion.value = media.matches));
}
export function reduceMotion(): boolean {
  return reducedMotion.value;
}

/** Shell motion tokens: brief color/opacity transitions, never motion for
 * motion's sake. Durations and easing reference the shared motion tokens. */
const motion = {
  fast: {
    transitionProperty: "background-color, opacity, color, border-color",
    transitionDuration: "var(--motion-fast)",
    transitionTimingFunction: "var(--easing-enter)",
  },
  medium: {
    transitionProperty: "background-color, opacity, box-shadow, border-color",
    transitionDuration: "var(--motion-medium)",
    transitionTimingFunction: "var(--easing-enter)",
  },
} satisfies Record<string, CSSProperties>;

/** Motion token styles; empty when the user prefers reduced motion */
export function motionStyle(name: keyof typeof motion = "fast"): CSSProperties {
  if (reducedMotion.value) return {};
  return motion[name];
}

/** Very light lift under a selected row or a quiet card */
export function shadowCard(): string {
  return "var(--elevation-1)";
}

/** Surfaces above the page: menus, primary cards, toasts */
export function shadowRaised(): string {
  return "var(--elevation-2)";
}

/** Topmost decision layer: dialogs */
export function shadowDialog(): string {
  return "var(--elevation-3)";
}

/** Shadow inside a sunken surface: the upper lip of a track or well */
export function shadowInset(): string {
  return `inset 0 1px 1px ${token("shadow-inset")}`;
}

// --- small pieces -------------------------------------------------------------
// Dot / Chip are kept for upcoming ports (status dots and count labels);
// ui.test.tsx covers their semantics.

/** A filled status dot */
export function Dot(props: { tint: string; size?: number }) {
  const size = props.size ?? 7;
  return (
    <span
      style={{
        display: "inline-block",
        width: `${size}px`,
        height: `${size}px`,
        borderRadius: `${size / 2}px`,
        backgroundColor: props.tint,
        flexShrink: 0,
      }}
    />
  );
}

/** Rounded small label (model name, branch, counts) */
export function Chip(props: { label: string; tint?: string; filled?: boolean }) {
  const color = props.filled ? token("primary-foreground") : (props.tint ?? token("muted-foreground"));
  return (
    <span
      style={{
        display: "inline-flex",
        height: "20px",
        paddingLeft: "var(--space-4)",
        paddingRight: "var(--space-4)",
        borderRadius: "var(--radius-full)",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: props.filled ? token("primary") : "transparent",
        borderWidth: props.filled ? 0 : 1,
        borderStyle: "solid",
        borderColor: token("border"),
        fontSize: "var(--text-ui-xs)",
        fontWeight: "var(--font-weight-medium)",
        color,
        flexShrink: 0,
      }}
    >
      {props.label}
    </span>
  );
}
/**
 * React Glyph: renders registry geometry as inline SVG — stroke group at
 * 1.5 × box / 20 with round cap/join, fill group independent (dots and the
 * stop square stay filled). Decorative by contract: aria-hidden, no pointer
 * events, no flex shrink.
 */
import { resolveGlyph } from "./registry";
import type { AliasName, RegistryName } from "./registry";

export type GlyphName = RegistryName | AliasName;

export function Glyph(props: { name: GlyphName; size?: number; tint?: string }) {
  const size = props.size ?? 20;
  const entry = resolveGlyph(props.name);
  const tint = props.tint ?? "var(--muted-foreground)";
  const box = entry.box;
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${box} ${box}`}
      fill="none"
      style={{ pointerEvents: "none", flexShrink: 0 }}
      aria-hidden="true"
    >
      <g stroke={tint} strokeWidth={(1.5 * box) / 20} strokeLinecap="round" strokeLinejoin="round">
        {entry.stroke.map((d, i) => (
          <path key={i} d={d} />
        ))}
      </g>
      <g fill={tint}>
        {entry.fill.map((d, i) => (
          <path key={i} d={d} />
        ))}
      </g>
    </svg>
  );
}

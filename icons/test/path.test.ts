/**
 * Transpiler unit tests: arc→bezier fidelity, the lucide gear relative-arc
 * chain, and shorthand expansion (H/V/S/T, implicit repetition, z reset).
 */
import { describe, expect, test } from "bun:test";
import { pathToOps } from "../src/path";
import type { CanvasOp } from "../src/path";
import { circlePath, ellipsePath, registry } from "../src/registry";

const cubicAt = (p0: number, c1: number, c2: number, p1: number, t: number): number => {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * c1 + 3 * u * t * t * c2 + t * t * t * p1;
};

/** Max radial deviation of the emitted beziers from a true circle. */
function circleError(ops: CanvasOp[], cx: number, cy: number, r: number): number {
  let max = 0;
  let px = cx + r;
  let py = cy;
  for (const op of ops) {
    if (op[0] !== "bezierCurveTo") continue;
    for (let s = 0; s <= 32; s++) {
      const t = s / 32;
      const x = cubicAt(px, op[1], op[3], op[5], t);
      const y = cubicAt(py, op[2], op[4], op[6], t);
      max = Math.max(max, Math.abs(Math.hypot(x - cx, y - cy) - r));
    }
    px = op[5];
    py = op[6];
  }
  return max;
}

describe("path transpiler", () => {
  test("circle path beziers stay within 0.05 of the true circle", () => {
    for (const [cx, cy, r] of [
      [10, 10, 6.5],
      [10, 10, 1.3],
      [8.8, 8.8, 4.6],
      [12, 12, 3],
    ]) {
      const ops = pathToOps(circlePath(cx, cy, r));
      expect(ops[0]).toEqual(["moveTo", cx + r, cy]);
      expect(circleError(ops, cx, cy, r)).toBeLessThan(0.05);
    }
  });

  test("ellipse (globe meridian) beziers stay on the true ellipse", () => {
    const ops = pathToOps(ellipsePath(10, 10, 2.925, 6.5));
    let px = 12.925;
    let py = 10;
    let max = 0;
    for (const op of ops) {
      if (op[0] !== "bezierCurveTo") continue;
      for (let s = 0; s <= 32; s++) {
        const t = s / 32;
        const x = cubicAt(px, op[1], op[3], op[5], t);
        const y = cubicAt(py, op[2], op[4], op[6], t);
        max = Math.max(max, Math.abs(((x - 10) / 2.925) ** 2 + ((y - 10) / 6.5) ** 2 - 1));
      }
      px = op[5];
      py = op[6];
    }
    expect(max).toBeLessThan(0.01);
  });

  test("lucide gear relative arc chain parses and closes back to its start", () => {
    const ops = pathToOps(registry.gear.stroke[0]);
    expect(ops[0]).toEqual(["moveTo", 9.671, 4.136]);
    expect(ops.length).toBeGreaterThan(20);
    expect(ops.every((op) => op[0] === "moveTo" || op[0] === "bezierCurveTo")).toBe(true);
    const last = ops[ops.length - 1]!;
    const endX = last[last.length - 2] as number;
    const endY = last[last.length - 1] as number;
    // Lucide ships 3-decimal coordinates; closure within 0.02 is exact enough.
    expect(Math.abs(endX - 9.671)).toBeLessThan(0.02);
    expect(Math.abs(endY - 4.136)).toBeLessThan(0.02);
  });

  test("H/V expand to axis-locked linetos", () => {
    expect(pathToOps("M1 2 H10 V12")).toEqual([
      ["moveTo", 1, 2],
      ["lineTo", 10, 2],
      ["lineTo", 10, 12],
    ]);
    expect(pathToOps("M1 2 h4 v-3")).toEqual([
      ["moveTo", 1, 2],
      ["lineTo", 5, 2],
      ["lineTo", 5, -1],
    ]);
  });

  test("S reflects the previous cubic control point", () => {
    const ops = pathToOps("M0 0 C0 5 5 10 10 10 S20 5 20 0");
    expect(ops[2]).toEqual(["bezierCurveTo", 15, 10, 20, 5, 20, 0]);
    // Without a preceding cubic, the reflected control collapses to the current point.
    const fresh = pathToOps("M0 0 S10 10 20 0");
    expect(fresh[1]).toEqual(["bezierCurveTo", 0, 0, 10, 10, 20, 0]);
  });

  test("T reflects the previous quadratic control point", () => {
    const ops = pathToOps("M0 0 Q5 10 10 0 T20 0");
    expect(ops[2]).toEqual(["quadraticCurveTo", 15, -10, 20, 0]);
    const fresh = pathToOps("M0 0 T20 0");
    expect(fresh[1]).toEqual(["quadraticCurveTo", 0, 0, 20, 0]);
  });

  test("implicit repetition: pairs after M are linetos; m stays relative", () => {
    expect(pathToOps("M1 1 2 2 3 3")).toEqual([
      ["moveTo", 1, 1],
      ["lineTo", 2, 2],
      ["lineTo", 3, 3],
    ]);
    expect(pathToOps("m1 1 2 2")).toEqual([
      ["moveTo", 1, 1],
      ["lineTo", 3, 3],
    ]);
  });

  test("z closes the subpath and resets the current point", () => {
    expect(pathToOps("M1 1 L5 1 z l1 1")).toEqual([
      ["moveTo", 1, 1],
      ["lineTo", 5, 1],
      ["closePath"],
      ["lineTo", 2, 2],
    ]);
  });

  test("compact arc flags split correctly (014.6 → flag 0, coordinate 14.6)", () => {
    const ops = pathToOps("M0 0 a5 5 0 0110 0");
    const last = ops[ops.length - 1]!;
    expect(last[last.length - 2]).toBeCloseTo(10, 6);
    expect(last[last.length - 1]).toBeCloseTo(0, 6);
  });

  test("zero-radius arc degrades to a lineto; identical endpoints emit nothing extra", () => {
    expect(pathToOps("M0 0 A0 0 0 0 1 10 10")).toEqual([
      ["moveTo", 0, 0],
      ["lineTo", 10, 10],
    ]);
    expect(pathToOps("M5 5 A3 3 0 0 1 5 5")).toEqual([["moveTo", 5, 5]]);
  });

  test("circle-half fill: sweep-0 semicircle hugs the left half of the circle", () => {
    const ops = pathToOps(registry["circle-half"].fill[0]);
    expect(ops[0]).toEqual(["moveTo", 10, 3.5]);
    expect(ops[ops.length - 1]).toEqual(["closePath"]);
    let px = 10;
    let py = 3.5;
    let maxRadial = 0;
    let minX = 10;
    for (const op of ops) {
      if (op[0] !== "bezierCurveTo") continue;
      // Control points stay left of the vertical diameter (no rightward bulge).
      expect(op[1]).toBeLessThanOrEqual(10);
      expect(op[3]).toBeLessThanOrEqual(10);
      expect(op[5]).toBeLessThanOrEqual(10);
      for (let s = 0; s <= 32; s++) {
        const t = s / 32;
        const x = cubicAt(px, op[1], op[3], op[5], t);
        const y = cubicAt(py, op[2], op[4], op[6], t);
        maxRadial = Math.max(maxRadial, Math.abs(Math.hypot(x - 10, y - 10) - 6.5));
        minX = Math.min(minX, x);
      }
      px = op[5];
      py = op[6];
    }
    expect(maxRadial).toBeLessThan(0.05);
    expect(minX).toBeCloseTo(3.5, 1);
    expect(px).toBeCloseTo(10, 6);
    expect(py).toBeCloseTo(16.5, 6);
  });

  test("reload arc keeps its 275° sweep endpoints", () => {
    const ops = pathToOps(registry.reload.stroke[0]);
    expect(ops[0]).toEqual(["moveTo", 15.5264, 7.6635]);
    const last = ops[ops.length - 1]!;
    expect(last[last.length - 2]).toBeCloseTo(8.156, 3);
    expect(last[last.length - 1]).toBeCloseTo(4.2904, 3);
    // 4.8 rad sweep → four ≤90° bezier segments.
    expect(ops.filter((op) => op[0] === "bezierCurveTo").length).toBe(4);
  });
});

/**
 * SVG path d → Canvas 2D call sequence transpiler.
 *
 * Supports M/m L/l H/h V/v C/c S/s Q/q T/t A/a Z/z, implicit command
 * repetition, and compact arc-flag notation. Arcs use the SVG endpoint→center
 * parameterization (spec F.6.5/F.6.6) split into ≤90° segments, each emitted
 * as one cubic bezier (max radial error ≈ 2.7e-4 · r per segment).
 * The output is plain data so the generated Glyph.qml stays a dumb interpreter.
 */

export type CanvasOp =
  | readonly ["moveTo", number, number]
  | readonly ["lineTo", number, number]
  | readonly ["bezierCurveTo", number, number, number, number, number, number]
  | readonly ["quadraticCurveTo", number, number, number, number]
  | readonly ["closePath"];

const TOKEN = /([MmLlHhVvCcSsQqTtAaZz])|(-?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][+-]?\d+)?)/g;

/** Cubic control points for one arc segment ≤90°, in absolute coordinates. */
function arcToBeziers(
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  phiDeg: number,
  fA: number,
  fS: number,
  x2: number,
  y2: number,
): Array<readonly [number, number, number, number, number, number]> {
  if (rxIn === 0 || ryIn === 0 || (x1 === x2 && y1 === y2)) return [];
  const phi = (phiDeg * Math.PI) / 180;
  const cosP = Math.cos(phi);
  const sinP = Math.sin(phi);
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);

  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cosP * dx + sinP * dy;
  const y1p = -sinP * dx + cosP * dy;

  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const den = rx2 * y1p2 + ry2 * x1p2;
  if (den === 0) return [];
  let co = Math.sqrt(Math.max(0, (rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2) / den));
  if (fA === fS) co = -co;
  const cxp = (co * rx * y1p) / ry;
  const cyp = (-co * ry * x1p) / rx;
  const cx = cosP * cxp - sinP * cyp + (x1 + x2) / 2;
  const cy = sinP * cxp + cosP * cyp + (y1 + y2) / 2;

  const angle = (ux: number, uy: number, vx: number, vy: number): number => {
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    let a = Math.acos(Math.min(1, Math.max(-1, (ux * vx + uy * vy) / len)));
    if (ux * vy - uy * vx < 0) a = -a;
    return a;
  };
  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;
  const theta1 = angle(1, 0, ux, uy);
  let dtheta = angle(ux, uy, vx, vy);
  if (fS === 0 && dtheta > 0) dtheta -= 2 * Math.PI;
  if (fS === 1 && dtheta < 0) dtheta += 2 * Math.PI;

  const segs = Math.max(1, Math.ceil(Math.abs(dtheta) / (Math.PI / 2 + 1e-9)));
  const delta = dtheta / segs;
  const k = (4 / 3) * Math.tan(delta / 4);
  const px = (t: number): number => cx + rx * Math.cos(t) * cosP - ry * Math.sin(t) * sinP;
  const py = (t: number): number => cy + rx * Math.cos(t) * sinP + ry * Math.sin(t) * cosP;
  const dxdt = (t: number): number => -rx * Math.sin(t) * cosP - ry * Math.cos(t) * sinP;
  const dydt = (t: number): number => -rx * Math.sin(t) * sinP + ry * Math.cos(t) * cosP;

  const out: Array<readonly [number, number, number, number, number, number]> = [];
  for (let s = 0; s < segs; s++) {
    const t1 = theta1 + s * delta;
    const t2 = t1 + delta;
    const ex = px(t2);
    const ey = py(t2);
    out.push([px(t1) + k * dxdt(t1), py(t1) + k * dydt(t1), ex - k * dxdt(t2), ey - k * dydt(t2), ex, ey]);
  }
  return out;
}

export function pathToOps(d: string): CanvasOp[] {
  const tokens = [...d.matchAll(TOKEN)].map((m) => m[0]);
  const ops: CanvasOp[] = [];
  let i = 0;
  let cmd = "";
  let prevCmd = "";
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  let lastC: readonly [number, number] | null = null;
  let lastQ: readonly [number, number] | null = null;

  const isCmd = (t: string | undefined): boolean => t !== undefined && /^[A-Za-z]$/.test(t);
  const num = (): number => {
    const t = tokens[i];
    if (t === undefined || isCmd(t)) throw new Error(`path: expected number at token ${i} in "${d}"`);
    i++;
    return Number(t);
  };
  // Arc flags are single digits and may be glued to the next number ("014.6").
  const flag = (): number => {
    const t = tokens[i];
    if (t === undefined || isCmd(t) || (t[0] !== "0" && t[0] !== "1")) {
      throw new Error(`path: expected arc flag at token ${i} in "${d}"`);
    }
    if (t.length > 1) tokens[i] = t.slice(1);
    else i++;
    return Number(t[0]);
  };

  while (i < tokens.length) {
    let fresh = false;
    if (isCmd(tokens[i])) {
      cmd = tokens[i++]!;
      fresh = true;
      if (cmd === "Z" || cmd === "z") {
        ops.push(["closePath"]);
        x = sx;
        y = sy;
        lastC = null;
        lastQ = null;
        prevCmd = cmd;
        continue;
      }
    } else if (cmd === "") {
      throw new Error(`path: must start with a command: "${d}"`);
    }
    // Implicit repetition: extra coordinate pairs after M/m are linetos.
    const effective = !fresh && cmd === "M" ? "L" : !fresh && cmd === "m" ? "l" : cmd;
    const rel = effective === effective.toLowerCase();
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;

    switch (effective) {
      case "M":
      case "m": {
        x = num() + ox;
        y = num() + oy;
        sx = x;
        sy = y;
        ops.push(["moveTo", x, y]);
        break;
      }
      case "L":
      case "l": {
        x = num() + ox;
        y = num() + oy;
        ops.push(["lineTo", x, y]);
        break;
      }
      case "H":
      case "h": {
        x = num() + ox;
        ops.push(["lineTo", x, y]);
        break;
      }
      case "V":
      case "v": {
        y = num() + oy;
        ops.push(["lineTo", x, y]);
        break;
      }
      case "C":
      case "c": {
        const c1x = num() + ox;
        const c1y = num() + oy;
        const c2x = num() + ox;
        const c2y = num() + oy;
        x = num() + ox;
        y = num() + oy;
        ops.push(["bezierCurveTo", c1x, c1y, c2x, c2y, x, y]);
        lastC = [c2x, c2y];
        break;
      }
      case "S":
      case "s": {
        const c1x: number = "CcSs".includes(prevCmd) && lastC ? 2 * x - lastC[0] : x;
        const c1y: number = "CcSs".includes(prevCmd) && lastC ? 2 * y - lastC[1] : y;
        const c2x = num() + ox;
        const c2y = num() + oy;
        x = num() + ox;
        y = num() + oy;
        ops.push(["bezierCurveTo", c1x, c1y, c2x, c2y, x, y]);
        lastC = [c2x, c2y];
        break;
      }
      case "Q":
      case "q": {
        const cx = num() + ox;
        const cy = num() + oy;
        x = num() + ox;
        y = num() + oy;
        ops.push(["quadraticCurveTo", cx, cy, x, y]);
        lastQ = [cx, cy];
        break;
      }
      case "T":
      case "t": {
        const cx: number = "QqTt".includes(prevCmd) && lastQ ? 2 * x - lastQ[0] : x;
        const cy: number = "QqTt".includes(prevCmd) && lastQ ? 2 * y - lastQ[1] : y;
        x = num() + ox;
        y = num() + oy;
        ops.push(["quadraticCurveTo", cx, cy, x, y]);
        lastQ = [cx, cy];
        break;
      }
      case "A":
      case "a": {
        const rx = num();
        const ry = num();
        const rot = num();
        const fA = flag();
        const fS = flag();
        const x2 = num() + ox;
        const y2 = num() + oy;
        // Spec: an arc with identical endpoints is omitted entirely; a
        // zero-radius arc degrades to a straight line.
        if (x !== x2 || y !== y2) {
          const beziers = arcToBeziers(x, y, rx, ry, rot, fA, fS, x2, y2);
          if (beziers.length === 0) {
            ops.push(["lineTo", x2, y2]);
          } else {
            for (const b of beziers) ops.push(["bezierCurveTo", ...b] as const);
          }
        }
        x = x2;
        y = y2;
        break;
      }
      default:
        throw new Error(`path: unsupported command "${effective}" in "${d}"`);
    }
    prevCmd = effective;
    lastC = "CcSs".includes(effective) ? lastC : null;
    lastQ = "QqTt".includes(effective) ? lastQ : null;
  }
  return ops;
}

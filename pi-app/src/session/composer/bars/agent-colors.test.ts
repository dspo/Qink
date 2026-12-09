import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  AGENT_BASE_HUES,
  AGENT_COLOR,
  AGENT_HUE_JITTER,
  agentHue,
  agentLightnessShift,
  agentSat,
  agentColorStyle,
} from "./agent-colors";

/** 主题档明度（theme.css 的 --agent-fg-l；门禁按主题块现读，漂移即红） */
function themeBlocks(css: string): { light: Record<string, string>; dark: Record<string, string> } {
  const block = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    const out: Record<string, string> = {};
    for (const m of css.slice(start, css.indexOf("}\n", start)).matchAll(/--([\w-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
    return out;
  };
  return { light: block(":root"), dark: block('[data-theme="dark"]') };
}
const css = await Bun.file(join(import.meta.dir, "..", "..", "..", "..", "..", "theme", "theme.css")).text();
const blocks = themeBlocks(css);
const AGENT_FG_L = { light: blocks.light["agent-fg-l"]!, dark: blocks.dark["agent-fg-l"]! };

/** hsl → sRGB（0..1），contrast 用 WCAG 相对亮度 */
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const sat = s / 100;
  const lum = l / 100;
  const c = (1 - Math.abs(2 * lum - 1)) * sat;
  const h1 = h / 60;
  const x = c * (1 - Math.abs((h1 % 2) - 1));
  const m = lum - c / 2;
  const pick: [number, number, number] =
    h1 < 1 ? [c, x, 0] : h1 < 2 ? [x, c, 0] : h1 < 3 ? [0, c, x] : h1 < 4 ? [0, x, c] : h1 < 5 ? [x, 0, c] : [c, 0, x];
  return [pick[0] + m, pick[1] + m, pick[2] + m];
}
const channel = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const relLum = (rgb: [number, number, number]) => 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace("#", ""), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function contrast(a: [number, number, number], b: [number, number, number]): number {
  const [hi, lo] = relLum(a) > relLum(b) ? [relLum(a), relLum(b)] : [relLum(b), relLum(a)];
  return (hi + 0.05) / (lo + 0.05);
}
/** 主题块里某个 --token 的十六进制值（浅/深） */
const tokenHex = (name: string, theme: "light" | "dark") => blocks[theme][name]!;
/** 带距：基色 ±抖动 与某个色相之间（落带内为 0） */
const bandGap = (base: number, hue: number) => {
  const lo = base - AGENT_HUE_JITTER;
  const hi = base + AGENT_HUE_JITTER;
  return hue < lo ? lo - hue : hue > hi ? hue - hi : 0;
};
/** hex → 色相（度） */
function hueOf(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return 0;
  const h = max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  return ((h % 360) + 360) % 360;
}

describe("agent 身份色算法（舒适随机色）", () => {
  test("饱和度恒在 50–62%：舒适不刺眼", () => {
    for (let i = 0; i < 24; i += 1) {
      const s = agentSat(i);
      expect(s).toBeGreaterThanOrEqual(50);
      expect(s).toBeLessThanOrEqual(62);
    }
  });

  test("明度补偿：只动青/橙/靛三族，其余基色不动", () => {
    // 基色序：[蓝, 靛, 紫, 品红, 玫红, 橙, 青] → 靛 +1（深底偏暗）/ 橙 −4 / 青 −12
    expect(AGENT_BASE_HUES.map((_, i) => agentLightnessShift(i))).toEqual([0, 1, 0, 0, 0, -4, -12]);
    // 轮转后补偿跟随基色（第 6、13 个 Agent 都是青族）
    expect(agentLightnessShift(6)).toBe(-12);
    expect(agentLightnessShift(13)).toBe(-12);
    expect(agentLightnessShift(12)).toBe(-4);
    expect(agentLightnessShift(8)).toBe(1);
  });

  test("色相彼此错开：相邻索引不同色相，前 7 个横跨基色环", () => {
    const hues = Array.from({ length: 24 }, (_, i) => agentHue(i));
    for (let i = 0; i < hues.length - 1; i += 1) {
      expect(hues[i]).not.toBe(hues[i + 1]);
    }
    AGENT_BASE_HUES.forEach((base, i) => {
      expect(Math.abs(hues[i]! - base)).toBeLessThanOrEqual(AGENT_HUE_JITTER);
    });
  });

  test("对比度门禁：7 基色 × 浅/深 × （--background, --muted）最差 ≥4.5:1", () => {
    // 每个基色的最差组合 = 它所有抖动/饱和度变体里最低的那个对比度
    for (const theme of ["light", "dark"] as const) {
      const themeL = parseFloat(AGENT_FG_L[theme]);
      const backgrounds = [tokenHex("background", theme), tokenHex("muted", theme)].map(hexToRgb);
      for (const [baseIndex, base] of AGENT_BASE_HUES.entries()) {
        const l = themeL + agentLightnessShift(baseIndex);
        let worst = Number.POSITIVE_INFINITY;
        let worstAt = "";
        for (let i = 0; i < 91; i += 1) {
          if (i % AGENT_BASE_HUES.length !== baseIndex) continue;
          const rgb = hslToRgb(agentHue(i), agentSat(i), l);
          for (const bg of backgrounds) {
            const ratio = contrast(rgb, bg);
            if (ratio < worst) {
              worst = ratio;
              worstAt = `hsl(${agentHue(i)} ${agentSat(i)}% ${l}%)`;
            }
          }
        }
        expect(worst, `${theme} 主题基色 ${base}（${worstAt}）对比度不足`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("语义色相带距门禁：绿/琥珀/红三方 ≥5°（蓝/紫两方重叠如实，见下例）", () => {
    // 语义色相现读 theme.css（浅/深各一套），基色带现读被测模块——任一侧挪动则红
    for (const token of ["up", "warn", "destructive"] as const) {
      for (const theme of ["light", "dark"] as const) {
        const hue = hueOf(tokenHex(token, theme));
        for (const base of AGENT_BASE_HUES) {
          expect(bandGap(base, hue), `基色 ${base} 带与 ${token}(${hue.toFixed(1)}°, ${theme}) 距离不足`).toBeGreaterThanOrEqual(5);
        }
      }
    }
  });

  test("蓝/紫区与 info/brand 重叠是配色环容量限制：实测带距钉住，不得再恶化", () => {
    // 这两族无法避开（蓝区被 info 220 与 brand 248 掐成 25° 窄带，7 个 12° 宽的带
    // 塞不进去）。钉住现状：间距再缩小即红，逼后来者显式决策而非悄悄退化。
    const gapsOf = (token: string) =>
      (["light", "dark"] as const).map((theme) => {
        const hue = hueOf(tokenHex(token, theme));
        return Math.min(...AGENT_BASE_HUES.map((base) => bandGap(base, hue)));
      });
    const pinned: Record<string, [number, number]> = {
      // [浅, 深]：info 浅 224.6° → 212 带上沿 218 = 6.6°，深 220.5° → 2.5°；
      // brand 浅 248.5° / 深 247.4°（深色统一为 #8b7cf6，用户拍板）均落 246 带
      // （240–252）整段压住 = 0°
      info: [6.6, 2.5],
      brand: [0, 0],
    };
    for (const [token, expected] of Object.entries(pinned)) {
      const actual = gapsOf(token);
      actual.forEach((gap, i) => expect(gap).toBeCloseTo(expected[i]!, 1));
    }
    // 重叠仅限蓝/紫两方；绿/琥珀/红由上一例守 ≥5°
    expect(AGENT_BASE_HUES.map((base) => bandGap(base, hueOf(tokenHex("up", "light")))).every((g) => g > 5)).toBe(true);
  });

  test("CSS 变量样式与颜色引用：--agent-h/--agent-s/--agent-shift 挂钩，明度随主题", () => {
    const style = agentColorStyle(0) as Record<string, string>;
    expect(style["--agent-h"]).toBe(String(agentHue(0)));
    expect(style["--agent-s"]).toBe(`${agentSat(0)}%`);
    expect(style["--agent-shift"]).toBe("0%");
    expect((agentColorStyle(6) as Record<string, string>)["--agent-shift"]).toBe("-12%");
    expect(AGENT_COLOR).toContain("var(--agent-h)");
    expect(AGENT_COLOR).toContain("var(--agent-fg-l)");
    expect(AGENT_COLOR).toContain("var(--agent-shift)");
  });
});

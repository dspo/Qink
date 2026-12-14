/**
 * 页面 chrome 硬规矩的回归测试，读 globals.css 的文本断言规则形状：
 * - 滚动条（User 原话：「我讨厌滚动条」）：全局隐藏，且规则写在 @layer 之外；
 * - keyframes 的归属：源码里内联写死的 animation 引用的 keyframes 必须由
 *   globals.css 自己声明，且不与 Tailwind 自带的 keyframes 撞名。
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const SOURCE = join(import.meta.dir, "globals.css");
/** pi-app 的源码根（扫描内联 animation）与 Tailwind 的主题表（自带 keyframes 的出处） */
const SRC = join(import.meta.dir, "..");
const TAILWIND_THEME = join(SRC, "..", "node_modules", "tailwindcss", "theme.css");

/** 样式表源码按「@layer 块内 / 块外」拆开（花括号配平；注释与空白先剥掉） */
async function splitLayers(): Promise<{ layered: string; unlayered: string }> {
  const css = (await Bun.file(SOURCE).text()).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
  let layered = "";
  let unlayered = "";
  let index = 0;
  while (index < css.length) {
    const opener = /@layer[^;{]*(;|\{)/g;
    opener.lastIndex = index;
    const match = opener.exec(css);
    if (!match) {
      unlayered += css.slice(index);
      break;
    }
    unlayered += css.slice(index, match.index);
    if (match[1] === ";") {
      index = opener.lastIndex;
      continue;
    }
    let depth = 1;
    let cursor = opener.lastIndex;
    while (depth > 0 && cursor < css.length) {
      if (css[cursor] === "{") depth += 1;
      else if (css[cursor] === "}") depth -= 1;
      cursor += 1;
    }
    layered += css.slice(match.index, cursor);
    index = cursor;
  }
  return { layered, unlayered };
}

describe("globals.css：滚动条全局隐藏（保留滚动能力）", () => {
  test("通配选择器 scrollbar-width:none；webkit 滚动条 display:none 且宽高为 0", async () => {
    const { unlayered } = await splitLayers();
    expect(unlayered).toContain("*,*::before,*::after{scrollbar-width:none;}");
    expect(unlayered).toContain("*::-webkit-scrollbar{display:none;width:0;height:0;}");
  });

  test("规则写在 @layer 之外：未分层作者样式压过一切 layer（含 Tailwind utilities）", async () => {
    const { layered, unlayered } = await splitLayers();
    expect(layered).not.toContain("scrollbar-width:none;");
    expect(unlayered).toContain("scrollbar-width:none;");
    // 真的拆出了 layer 块——选择器写错时上面两条会空过
    expect(layered).toContain("@layerbase{");
  });
});

// --- keyframes 的归属 ---------------------------------------------------------

/** animation 简写里的关键字与函数：时长、缓动、迭代、填充、播放方向都不是 keyframes 名 */
const ANIMATION_KEYWORDS = new Set([
  "none",
  "forwards",
  "backwards",
  "both",
  "linear",
  "ease",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "step-start",
  "step-end",
  "infinite",
  "normal",
  "reverse",
  "alternate",
  "alternate-reverse",
  "running",
  "paused",
  "initial",
  "inherit",
  "unset",
  "revert",
  "revert-layer",
]);

/** animation 简写里引用的 keyframes 名：去掉函数、时长与关键字，剩下的标识符就是名字 */
function keyframesOf(shorthand: string): string[] {
  return shorthand
    .replace(/\w+\([^)]*\)/g, " ")
    .split(/[,\s]+/)
    .filter((token) => token && !ANIMATION_KEYWORDS.has(token) && !/^-?[\d.]/.test(token));
}

/** 一处内联 animation：文件与它写死的取值 */
interface InlineAnimation {
  file: string;
  value: string;
}

/**
 * 源码里内联写死的 animation 取值。TS/TSX 取属性值片段里的字符串字面量
 * （`animation: cond ? "breathe 1600ms …" : undefined`）；CSS 取到分号为止。
 * 值来自变量或不是字面量的不收——那些无从静态判断。
 */
async function inlineAnimations(): Promise<InlineAnimation[]> {
  const sites: InlineAnimation[] = [];
  // Glob 的模式相对 cwd 解析：从源码根扫，名字补上 src/ 前缀（报错里指得到文件）
  const files: string[] = [];
  for await (const file of new Bun.Glob("**/*.{ts,tsx,css}").scan({ cwd: SRC })) {
    if (!/\.test\.tsx?$/.test(file)) files.push(file);
  }
  for (const path of files.sort()) {
    const file = `src/${path}`;
    const isCss = file.endsWith(".css");
    const code = (await Bun.file(join(SRC, path)).text()).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of code.matchAll(/\banimation(?:-name)?\s*:/g)) {
      const rest = code.slice(match.index + match[0].length);
      const end = isCss ? rest.indexOf(";") : rest.search(/[,}\n]/);
      const value = rest.slice(0, end === -1 ? undefined : end);
      const literals = [...value.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`\n]*)`/g)].map((hit) => hit[1] ?? hit[2] ?? hit[3]);
      if (literals.length > 0) {
        for (const literal of literals) sites.push({ file, value: literal });
      } else if (isCss) {
        sites.push({ file, value });
      }
    }
  }
  return sites;
}

/** globals.css 里自声明的 keyframes 名 */
async function declaredKeyframes(): Promise<Set<string>> {
  const css = (await Bun.file(SOURCE).text()).replace(/\/\*[\s\S]*?\*\//g, "");
  return new Set([...css.matchAll(/@keyframes\s+([\w-]+)/g)].map((match) => match[1]!));
}

/** Tailwind 自带的 keyframes 名（主题表里随 --animate-* 输出的那些） */
async function tailwindKeyframes(): Promise<Set<string>> {
  const theme = await Bun.file(TAILWIND_THEME).text();
  return new Set([...theme.matchAll(/@keyframes\s+([\w-]+)/g)].map((match) => match[1]!));
}

describe("globals.css：keyframes 的归属（内联 animation 不借 Tailwind 自带的名字）", () => {
  test("源码里内联 animation 引用的 keyframes 都由 globals.css 自己声明", async () => {
    const declared = await declaredKeyframes();
    const sites = await inlineAnimations();
    // 扫描面不是空的：两处呼吸动画（dispatch 卡、计划节名册）都得被扫到——正则写坏时
    // 上面两条会空过
    const files = sites.map((site) => site.file);
    expect(files).toContain("src/session/trace/dispatch-card.tsx");
    expect(files).toContain("src/session/plan/plan-section.tsx");
    for (const site of sites) {
      for (const name of keyframesOf(site.value)) {
        expect(declared.has(name), `${site.file} 的内联 animation 引用了 globals.css 没有声明的 keyframes「${name}」`).toBe(true);
      }
    }
  });

  test("自声明的 keyframes 不与 Tailwind 自带的撞名：那些只随 animate-* 工具类输出，同名两份靠文档顺序决胜负", async () => {
    const builtin = await tailwindKeyframes();
    // 主题表真读到了：Tailwind 的 pulse 在里面
    expect(builtin.has("pulse")).toBe(true);
    for (const name of await declaredKeyframes()) {
      expect(builtin.has(name), `globals.css 自声明的 keyframes「${name}」与 Tailwind 自带的撞名`).toBe(false);
    }
  });
});

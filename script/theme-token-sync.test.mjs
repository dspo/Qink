// 双侧令牌同步门禁：Steer/Theme.qml 与 theme/theme.css 同源于 @steer/theme
// (tokens.ts)——QML 外壳与 Web 面（codespace-app 经 @import 消费 theme.css；pi-app v2
// 豁免，不消费）共用一套
// 设计系统语义色，同一语义在两侧必须同值。本测试固化三件事：
//   1) MAP 里每对令牌，浅/深两套逐值相等；
//   2) QML 每个 color property 必须登记在 MAP 或 QML_SIDE_ONLY（新令牌漏登记即红）；
//   3) CSS 两个主题块里成对出现的每个变量必须登记在 MAP / CSS_SIDE_ONLY / FORMAT_DIFF。
// MAP 只收录两侧都是「六位 hex × 两套」的可直比令牌；记法不同的（rgba vs
// #RRGGBBAA、color-mix）进 FORMAT_DIFF 只查存在不比值。深色 brand 已统一为
// #8b7cf6（用户拍板，与 primary 同值），两侧同源同值，brand 回到 MAP 直比。
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const qml = readFileSync(join(root, "Steer", "Theme.qml"), "utf8");
const css = readFileSync(join(root, "theme", "theme.css"), "utf8");

// QML camelCase → CSS kebab-case；命名机械可推的也显式列出，两侧删改都可见
const MAP = {
  background: "background",
  card: "card",
  sidebar: "sidebar",
  inset: "inset",
  popover: "popover",
  foreground: "foreground",
  mutedForeground: "muted-foreground",
  faint: "faint",
  borderColor: "border",
  line: "line",
  hover: "hover",
  accent: "accent",
  primary: "primary",
  primaryForeground: "primary-foreground",
  ring: "ring",
  muted: "muted",
  raised: "raised",
  destructive: "destructive",
  warn: "warn",
  up: "up",
  info: "info",
  infoForeground: "info-foreground",
  code: "code",
  track: "track",
  brand: "brand",
  mdText: "md-text",
  mdHeading: "md-heading",
  mdStrong: "md-strong",
  mdEmphasis: "md-emphasis",
  mdCode: "md-code",
  mdLinkText: "md-link-text",
  mdBlockQuote: "md-block-quote",
  mdHorizontalRule: "md-horizontal-rule",
  mdListItem: "md-list-item",
  mdListEnumeration: "md-list-enumeration",
  mdCodeBlock: "md-code-block",
  codeKeyword: "code-keyword",
  codeString: "code-string",
  codeComment: "code-comment",
  codeEntity: "code-entity",
  codeConstant: "code-constant",
  codeRegex: "code-regex",
};
// QML 独有：hoverOff/lineOff 是 QML 侧动画淡出端点；brandTint/scrim/shadow/
// shadowStrong 在 CSS 侧以 rgba() 记法存在，不入直比表；sheetsQuad1..4 是
// SheetsIcon 四格身份色（11e82b0），QML 外壳专用、Web 面不消费；sky 为访问
// 模式沙箱触发钮着色（thinking Composer），同属 QML 外壳专用
const QML_SIDE_ONLY = ["hoverOff", "lineOff", "brandTint", "scrim", "shadow", "shadowStrong",
  "sheetsQuad1", "sheetsQuad2", "sheetsQuad3", "sheetsQuad4", "sky"];
// CSS 独有：QML 外壳用不到的页面底/输入框/toast/meerkat 吉祥物等；
// git-*/diff-* 是 Web 面 git/diff 域色，QML 外壳不消费
const CSS_SIDE_ONLY = [
  "web-page",
  "card-foreground",
  "popover-foreground",
  "secondary",
  "secondary-foreground",
  "sidebar-foreground",
  "accent-foreground",
  "input",
  "destructive-foreground",
  "knob",
  "toast",
  "shadow-inset",
  "meerkat-outline",
  "meerkat-body",
  "meerkat-belly",
  "meerkat-eye",
  "meerkat-tail",
  "git-modified",
  "git-added",
  "git-untracked",
  "git-deleted",
  "git-renamed",
  "git-conflicted",
  "diff-add-bg",
  "diff-del-bg",
  "diff-hunk-bg",
  "diff-hunk-fg",
];
// 两侧都有但记法不同（rgba/#RRGGBBAA/color-mix），只查两侧都存在
const FORMAT_DIFF = ["brand-tint", "scrim", "shadow", "shadow-strong", "scrollbar-thumb", "scrollbar-thumb-hover"];

const qmlTokens = {};
for (const m of qml.matchAll(/readonly property color (\w+):\s*dark \? "#([0-9a-fA-F]+)" : "#([0-9a-fA-F]+)"/g))
  qmlTokens[m[1]] = { dark: m[2].toLowerCase(), light: m[3].toLowerCase() };

function cssBlock(selector) {
  const start = css.indexOf(`${selector} {`);
  const vars = {};
  for (const m of css.slice(start, css.indexOf("}", start)).matchAll(/--([\w-]+):\s*([^;]+);/g))
    vars[m[1]] = m[2].trim();
  return vars;
}
const cssLight = cssBlock(":root");
const cssDark = cssBlock('[data-theme="dark"]');

const norm = (v) => v.replace(/^#/, "").toLowerCase();

describe("双侧令牌同步（Theme.qml ↔ theme/theme.css）", () => {
  test("MAP 每对令牌浅/深两套同值", () => {
    for (const [qmlName, cssName] of Object.entries(MAP)) {
      expect(qmlTokens[qmlName], `QML 缺 ${qmlName}`).toBeDefined();
      expect(cssLight[cssName], `CSS 浅色缺 --${cssName}`).toBeDefined();
      expect(cssDark[cssName], `CSS 深色缺 --${cssName}`).toBeDefined();
      expect(norm(cssLight[cssName]), `浅色 --${cssName} 漂移`).toBe(qmlTokens[qmlName].light);
      expect(norm(cssDark[cssName]), `深色 --${cssName} 漂移`).toBe(qmlTokens[qmlName].dark);
    }
  });

  test("QML 侧无漏登记的 color property", () => {
    const known = [...Object.keys(MAP), ...QML_SIDE_ONLY];
    const extra = Object.keys(qmlTokens).filter((n) => !known.includes(n));
    expect(extra, `新令牌未登记进 theme-token-sync.test 的映射: ${extra.join(", ")}`).toEqual([]);
  });

  test("CSS 侧无漏登记的双主题变量", () => {
    const known = new Set([...Object.values(MAP), ...CSS_SIDE_ONLY, ...FORMAT_DIFF]);
    const extra = Object.keys(cssLight).filter((n) => cssDark[n] !== undefined && !known.has(n));
    expect(extra, `新变量未登记进 theme-token-sync.test 的映射: ${extra.join(", ")}`).toEqual([]);
  });
});
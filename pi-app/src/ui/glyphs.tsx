/**
 * Glyph 用内联 SVG 描边画法：20×20 坐标盒、strokeWidth 1.5、round cap/join
 * （arc/roundRect/bezier 各按 SVG 元素落地）；
 * stop / more / alert 的点是填充，保持填充。其余导出
 * （motionStyle、阴影、Dot、Chip）随本文件交付。
 * reduceMotion 对应 nsh 的同名原语：matchMedia 的 reduced-motion，signal 化。
 */
import type { CSSProperties, ReactNode } from "react";
import { signal } from "@preact/signals-core";
import { token } from "./tokens";

export type GlyphName =
  | "pi"
  | "folder"
  | "chat"
  | "branch"
  | "archive"
  | "tree"
  | "diff"
  | "terminal"
  | "gear"
  | "plus"
  | "send"
  | "arrow-up"
  | "pencil"
  | "bolt"
  | "steer"
  | "file"
  | "check"
  | "caret-right"
  | "caret-down"
  | "chevron-left"
  | "chevron-right"
  | "chevrons-down"
  | "chevrons-up"
  | "reload"
  | "close"
  | "globe"
  | "pulse"
  | "stop"
  | "alert"
  | "commit"
  | "minus"
  | "sidebar"
  | "more"
  | "search"
  | "sort"
  | "code"
  | "copy"
  | "lock";

/** 描边路径（M/H/V/L/C/A 指令，坐标与 ui.tsx 的 Canvas 调用一一对应）；
 * stop / more 全靠填充，这里没有它们的条目 */
const STROKES: Partial<Record<GlyphName, string>> = {
  // π：顶横杠，两条腿，右腿下探
  pi: "M4 6.5 H16 M6.5 6.5 V16 M13.5 6.5 V12.5 M13.5 12.5 A2.5 2.5 0 0 1 8.5 12.5",
  folder: "M3.5 15.5 V5 H8 L9.5 6.8 H16.5 V15.5 Z",
  chat: "M4 5.5 H16 V13 H9 L5.5 16.5 V13 H4 Z",
  branch: "M6 7.5 V12.5 M14 9.5 C14 12.5 10 11.5 8.5 13",
  archive: "M5 8.5 V15.5 H15 V8.5 M8 11.5 H12",
  tree: "M5 3.5 V16.5 M5 6 H9 M5 11 H9 M9 11 V14.5 H11.5 M11.5 12.5 V16.5",
  diff: "M7 7 V13 M4.8 10 H9.2 M13 7 V13",
  terminal: "M6 8 L8.5 10 L6 12 M10 12.5 H14",
  plus: "M10 5 V15 M5 10 H15",
  send: "M5 11 L10 6 L15 11",
  // 发送（竖直向上箭头）；编辑铅笔；立即发送闪电；引导＝拐入方向的箭头
  "arrow-up": "M10 15.5 V5 M5.5 9.5 L10 5 L14.5 9.5",
  pencil: "M4.5 15.5 L5.5 12.5 L12.5 5.5 L14.5 7.5 L7.5 14.5 Z M11 7 L13 9",
  bolt: "M10.8 3 L5 11 H9.2 L8.2 17 L15 8.5 H10.5 Z",
  steer: "M5 15.5 V10 A4 4 0 0 1 9 6 H14.5 M11.5 3 L14.5 6 L11.5 9",
  file: "M5 3 H12 L15.5 6.5 V17 H5 Z M12 3 V6.5 H15.5",
  check: "M5 10.5 L8.5 14 L15 6.5",
  copy: "M12.5 4.5 H4.5 V12.5",
  "caret-right": "M8 6 L12.5 10 L8 14",
  "caret-down": "M6 8 L10 12.5 L14 8",
  "chevron-left": "M12.5 6 L8 10 L12.5 14",
  "chevron-right": "M7.5 6 L12 10 L7.5 14",
  // 双 chevron（横幅钳制 chip 去文本化，1207 issue_4）：展开=下、收起=上，lucide chevrons 风格
  "chevrons-down": "M6 5.5 L10 9.5 L14 5.5 M6 10.5 L10 14.5 L14 10.5",
  "chevrons-up": "M6 9.5 L10 5.5 L14 9.5 M6 14.5 L10 10.5 L14 14.5",
  reload: "M14.95 6.61 A6 6 0 1 1 7.06 4.77 M15.2 4.6 L15.9 7.9 L12.5 8.4",
  close: "M6.5 6.5 L13.5 13.5 M13.5 6.5 L6.5 13.5",
  globe: "M3.5 10 H16.5 M10 3.5 C6.5 6 6.5 14 10 16.5 C13.5 14 13.5 6 10 3.5",
  pulse: "M3 10 H7 L9 5 L11.5 15 L13.5 10 H17",
  commit: "M2.5 10 H7 M13 10 H17.5",
  minus: "M5 10 H15",
  sidebar: "M8 4 V16",
  search: "M12.2 12.2 L16.5 16.5",
  sort: "M4 6 H16 M4 10 H12 M4 14 H8",
  code: "M7.5 6.5 L3.5 10 L7.5 13.5 M12.5 6.5 L16.5 10 L12.5 13.5 M11.5 4.5 L8.5 15.5",
  alert: "M10 8.5 V12",
  // 锁（核心扩展锁定项在树/列表行的持久标识）：锁梁 + 锁体（体是圆角矩形，见 SHAPES）
  lock: "M7 9.5 V7.5 A3 3 0 0 1 13 7.5 V9.5",
  gear: "",
};

/** 描边的圆与圆角矩形（Canvas 的 arc/roundRect → SVG circle/rect） */
const SHAPES: Partial<Record<GlyphName, ReactNode>> = {
  pi: null,
  branch: (
    <>
      <circle cx="6" cy="5.5" r="2" />
      <circle cx="6" cy="14.5" r="2" />
      <circle cx="14" cy="7.5" r="2" />
    </>
  ),
  archive: <rect x="3.5" y="4.5" width="13" height="4" rx="1.5" />,
  diff: <rect x="3.5" y="3.5" width="13" height="13" rx="2.5" />,
  terminal: <rect x="3" y="4" width="14" height="12" rx="2.5" />,
  copy: <rect x="7.5" y="7.5" width="9" height="9" rx="1.8" />,
  globe: <circle cx="10" cy="10" r="6.5" />,
  commit: <circle cx="10" cy="10" r="3" />,
  sidebar: <rect x="3.5" y="4" width="13" height="12" rx="2" />,
  search: <circle cx="8.8" cy="8.8" r="4.6" />,
  alert: <path d="M10 3.5 L17 16.5 L3 16.5 Z" />,
  lock: <rect x="5.5" y="9.5" width="9" height="6.5" rx="1.5" />,
};

/** gear 的八根辐条（ui.tsx 的循环生成，落到一条 path） */
const GEAR_SPOKES = Array.from({ length: 8 }, (_, i) => {
  const a = (i * Math.PI) / 4;
  const x1 = 10 + Math.cos(a) * 6.5;
  const y1 = 10 + Math.sin(a) * 6.5;
  const x2 = 10 + Math.cos(a) * 8.5;
  const y2 = 10 + Math.sin(a) * 8.5;
  return `M${x1.toFixed(2)} ${y1.toFixed(2)} L${x2.toFixed(2)} ${y2.toFixed(2)}`;
}).join(" ");

/** 填充的点（ui.tsx 用 fill 画的元素） */
const FILLS: Partial<Record<GlyphName, ReactNode>> = {
  stop: <rect x="6" y="6" width="8" height="8" />,
  more: (
    <>
      <circle cx="5.5" cy="10" r="1.15" />
      <circle cx="10" cy="10" r="1.15" />
      <circle cx="14.5" cy="10" r="1.15" />
    </>
  ),
  alert: <circle cx="10" cy="14.4" r="0.5" />,
};

/** 一个 glyph，`tint` 是主题令牌或任意颜色字符串 */
export function Glyph(props: { name: GlyphName; size?: number; tint?: string }) {
  const size = props.size ?? 20;
  const stroke = props.tint ?? token("muted-foreground");
  const strokePath = props.name === "gear" ? GEAR_SPOKES : STROKES[props.name];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      style={{ pointerEvents: "none", flexShrink: 0 }}
      aria-hidden="true"
    >
      <g stroke={stroke} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
        {SHAPES[props.name]}
        {strokePath ? <path d={strokePath} /> : null}
      </g>
      <g fill={stroke}>{FILLS[props.name]}</g>
    </svg>
  );
}

// --- 动效与阴影（ui.tsx 原样） -------------------------------------------------

/** 用户要求减少动效时为真（nsh 的 reduceMotion：系统偏好的 signal）。
 * 导出 backing signal 作测试缝（照 i18n setLocale 先例）：happy-dom 的
 * matchMedia 每次返回新对象、change 监听够不着，测试直接驱动 .value。 */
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

/** 外壳的动效令牌：短促的颜色/透明度过渡，不为动而动 */
const motion = {
  fast: {
    transitionProperty: "background-color, opacity, color, border-color",
    transitionDuration: 120,
    transitionTimingFunction: "ease-out" as const,
  },
  medium: {
    transitionProperty: "background-color, opacity, box-shadow, border-color",
    transitionDuration: 180,
    transitionTimingFunction: "ease-out" as const,
  },
};

/** 动效令牌的样式，用户要求减少动效时为空 */
export function motionStyle(name: keyof typeof motion = "fast"): CSSProperties {
  if (reducedMotion.value) return {};
  const one = motion[name];
  return { ...one, transitionDuration: `${one.transitionDuration}ms` };
}

/** 选中行或安静卡片下面很轻的抬升 */
export function shadowCard(): string {
  return `0 1px 2px ${token("shadow")}`;
}

/** 高于页面的表面：菜单、主卡、toast */
export function shadowRaised(): string {
  return `0 1px 2px ${token("shadow")}, 0 8px 24px ${token("shadow")}`;
}

/** 最上层的决策层：对话框 */
export function shadowDialog(): string {
  return `0 2px 6px ${token("shadow")}, 0 18px 44px ${token("shadow-strong")}`;
}

/** 下沉表面里的阴影：轨道或井的上唇 */
export function shadowInset(): string {
  return `inset 0 1px 1px ${token("shadow-inset")}`;
}

// --- 小件 ---------------------------------------------------------------------
// Dot / Chip 留给后续移植（状态点与计数标签会用；当前无调用方，
// ui.test.tsx 覆盖其语义）

/** 一个填充的状态点 */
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

/** 圆角的小标签（模型名、分支、计数） */
export function Chip(props: { label: string; tint?: string; filled?: boolean }) {
  const color = props.filled ? token("primary-foreground") : (props.tint ?? token("muted-foreground"));
  return (
    <span
      style={{
        display: "inline-flex",
        height: "20px",
        paddingLeft: "8px",
        paddingRight: "8px",
        borderRadius: "10px",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: props.filled ? token("primary") : "transparent",
        borderWidth: props.filled ? 0 : 1,
        borderStyle: "solid",
        borderColor: token("border"),
        fontSize: "11px",
        fontWeight: 500,
        color,
        flexShrink: 0,
      }}
    >
      {props.label}
    </span>
  );
}

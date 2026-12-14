/**
 * 品牌狐獴状态图标（resources/brand/mascot/*.svg 的 inline symbol 落地）：
 * 24×24 坐标盒、strokeWidth 2、round cap/join、stroke=currentColor（随 tint）。
 * 图标库（lucide-react）是另一套坐标盒，故独立成件。
 *
 * 状态映射照同目录 README（1207 issue_3 §6）：working→thinking、settled→happy、
 * failed→dead、aborted/interrupted→sleepy、queued/idle→default。身份色由调用方
 * 给（plan 名册内是 agent 专属色，见 composer/bars/agent-colors.ts；其余处
 * muted），状态语义交给状态 chip/icon 承担——颜色不双重编码；running 呼吸动画
 * 亦由调用方包一层（内联 animation 引用 globals.css 自声明的 breathe keyframes；
 * reduce-motion 由 ui/motion.ts 的信号在 JS 侧关停）。
 *
 * 路径与 SVG 源文件一一对应（含 circle 眼睛）；源文件同时登记进 CMake/QRC
 * （brand-mascot 段），供宿主/QML 侧消费与打包完整性。
 */
import type { ReactNode } from "react";
import type { SubagentStatus } from "@steer/pi-contracts";

export type MascotState = "default" | "thinking" | "happy" | "dead" | "sleepy";

/** 每个表情的描边元素（path/circle），坐标取自 resources/brand/mascot 的 24×24 盒 */
const FACES: Record<MascotState, ReactNode> = {
  default: (
    <>
      <path d="M4.5 11.5C4.5 7.5 7.8 5 12 5s7.5 2.5 7.5 6.5c0 4-3.2 7.5-7.5 7.5s-7.5-3.5-7.5-7.5Z" />
      <path d="M4.6 10a2 2 0 0 0-1.6 2c0 1 .7 1.8 1.7 2" />
      <path d="M19.4 10a2 2 0 0 1 1.6 2c0 1-.7 1.8-1.7 2" />
      <circle cx="9" cy="11.5" r="1.2" />
      <circle cx="15" cy="11.5" r="1.2" />
      <path d="M11.5 15h1" />
    </>
  ),
  thinking: (
    <>
      <path d="M8.5 3.5a5.5 5.5 0 0 1 7 0" />
      <path d="M4.5 13C4.5 9 7.8 6.5 12 6.5s7.5 2.5 7.5 6.5c0 4-3.2 7.5-7.5 7.5S4.5 17 4.5 13Z" />
      <path d="M4.6 11.5a2 2 0 0 0-1.6 2c0 1 .7 1.8 1.7 2" />
      <path d="M19.4 11.5a2 2 0 0 1 1.6 2c0 1-.7 1.8-1.7 2" />
      <circle cx="9" cy="13" r="1.2" />
      <circle cx="15" cy="13" r="1.2" />
      <path d="M11.5 16.5h1" />
    </>
  ),
  happy: (
    <>
      <path d="M4.5 11.5C4.5 7.5 7.8 5 12 5s7.5 2.5 7.5 6.5c0 4-3.2 7.5-7.5 7.5s-7.5-3.5-7.5-7.5Z" />
      <path d="M4.6 10a2 2 0 0 0-1.6 2c0 1 .7 1.8 1.7 2" />
      <path d="M19.4 10a2 2 0 0 1 1.6 2c0 1-.7 1.8-1.7 2" />
      <path d="M7.8 12a1.5 1.5 0 0 1 2.4 0" />
      <path d="M13.8 12a1.5 1.5 0 0 1 2.4 0" />
      <path d="M11.5 15h1" />
    </>
  ),
  dead: (
    <>
      <path d="M4.5 11.5C4.5 7.5 7.8 5 12 5s7.5 2.5 7.5 6.5c0 4-3.2 7.5-7.5 7.5s-7.5-3.5-7.5-7.5Z" />
      <path d="M4.6 10a2 2 0 0 0-1.6 2c0 1 .7 1.8 1.7 2" />
      <path d="M19.4 10a2 2 0 0 1 1.6 2c0 1-.7 1.8-1.7 2" />
      <path d="M8 10.5l2 2m0-2-2 2" />
      <path d="M14 10.5l2 2m0-2-2 2" />
      <path d="M11.5 15.5h1" />
    </>
  ),
  sleepy: (
    <>
      <path d="M17.5 3h3l-3 3.5h3" />
      <path d="M4.5 12.5C4.5 8.5 7.8 6 12 6s7.5 2.5 7.5 6.5c0 4-3.2 7.5-7.5 7.5s-7.5-3.5-7.5-7.5Z" />
      <path d="M4.6 11a2 2 0 0 0-1.6 2c0 1 .7 1.8 1.7 2" />
      <path d="M19.4 11a2 2 0 0 1 1.6 2c0 1-.7 1.8-1.7 2" />
      <path d="M7.8 12.5a1.5 1.5 0 0 0 2.4 0" />
      <path d="M13.8 12.5a1.5 1.5 0 0 0 2.4 0" />
      <path d="M11.5 16h1" />
    </>
  ),
};

/** 运行状态 → 狐獴表情（README 词表；主 Agent 用同一映射，idle 归 queued） */
export function mascotState(status: SubagentStatus): MascotState {
  switch (status) {
    case "running":
      return "thinking";
    case "settled":
      return "happy";
    case "failed":
      return "dead";
    case "aborted":
    case "interrupted":
      return "sleepy";
    case "queued":
      return "default";
  }
}

/** 一只狐獴：`tint` 是主题令牌或任意颜色字符串（身份色，默认 muted-foreground） */
export function Mascot(props: { state: MascotState; size?: number; tint?: string }) {
  const size = props.size ?? 24;
  const stroke = props.tint ?? "var(--muted-foreground)";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      style={{ pointerEvents: "none", flexShrink: 0, color: stroke }}
      aria-hidden="true"
    >
      {/* stroke 走 currentColor（tint 落在 style.color）：SVG 展示属性不支持
          CSS 变量，var()/hsl(var()) 只能在 CSS 属性里解析 */}
      <g stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        {FACES[props.state]}
      </g>
    </svg>
  );
}

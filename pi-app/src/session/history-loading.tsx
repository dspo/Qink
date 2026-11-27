/**
 *  history-loading.tsx 的移植（issue #20 follow-up）：恢复中的会话在
 * replay 飞行时画这一页，不画对话页。精灵是  的像素猫鼬
 * （）， 用 Canvas 画；
 * 这里没有 Canvas 原语，改成内联 SVG——同样的 12×14 网格、同样的 6 槽循环
 * （idle、bob、blink、bob、idle、tail flick）、每秒 3 槽。调色板映射到语义
 * 令牌（meerkat-*，theme.css 里浅色/深色各一套），跟随明暗主题；
 * reduceMotion() 为真时停在 idle 帧。帧数据照原样搬运。
 */
import { useSignalEffect } from "@preact/signals-react";
import { signal } from "@preact/signals-core";
import { Text, View } from "../ui/nsh";
import { SHEET_FONT, SHEET_MONO } from "../ui/fonts";
import { reduceMotion } from "../ui/glyphs";
import { K, t } from "../ui/i18n";
import { token, type TokenName } from "../ui/tokens";
import { viewFor } from "../store/sessions";
import { useReactive } from "../ui/reactive";

const GRID_W = 12;
const GRID_H = 14;
/** 单元边长（点）；9 让精灵在空列里看得清 */
const CELL = 9;
const SLOT_MS = 1000 / 3;
const CYCLE = [0, 1, 2, 1, 0, 3];

/** 帧 0：睁眼，尾巴垂下。每行恰好 12 个字符 */
const F0 = [
  "..oo....oo..",
  ".oddo..oddo.",
  ".obboooobbo.",
  ".obbbbbbbbo.",
  "obbEEbbEEbo.",
  "obbEEbbEEbbo",
  ".obbbddbbbo.",
  "..obbbbbbo.t",
  "..obllllbo.t",
  "..obllllbo.t",
  "..obllllbo.t",
  "..obllllbo.t",
  "..obb..bbo.t",
  "..oo....oo..",
];

/** Bob：每行下移一格；脚行掉出网格 */
const F1 = [
  "............",
  "..oo....oo..",
  ".oddo..oddo.",
  ".obboooobbo.",
  ".obbbbbbbbo.",
  "obbEEbbEEbo.",
  "obbEEbbEEbbo",
  ".obbbddbbbo.",
  "..obbbbbbo.t",
  "..obllllbo.t",
  "..obllllbo.t",
  "..obllllbo.t",
  "..obllllbo.t",
  "..obb..bbo.t",
];

/** Blink：眼斑塌成一条细轮廓线 */
const F2 = [
  "..oo....oo..",
  ".oddo..oddo.",
  ".obboooobbo.",
  ".obbbbbbbbo.",
  "obbbbbbbbbbo",
  "obboobboobbo",
  ".obbbddbbbo.",
  "..obbbbbbo.t",
  "..obllllbo.t",
  "..obllllbo.t",
  "..obllllbo.t",
  "..obllllbo.t",
  "..obb..bbo.t",
  "..oo....oo..",
];

/** Tail flick：右缘的尾巴格抬到头高 */
const F3 = [
  "..oo....oo..",
  ".oddo..oddo.",
  ".obboooobbot",
  ".obbbbbbbbot",
  "obbEEbbEEbot",
  "obbEEbbEEbbt",
  ".obbbddbbbo.",
  "..obbbbbbo..",
  "..obllllbo..",
  "..obllllbo..",
  "..obllllbo..",
  "..obllllbo..",
  "..obb..bbo..",
  "..oo....oo..",
];

const FRAMES = [F0, F1, F2, F3];

type Role = "meerkat-outline" | "meerkat-body" | "meerkat-belly" | "meerkat-eye" | "meerkat-tail";

/** 猫鼬的墨色是数据色：主题令牌，不在 TSX 里写 raw hex（浅色/深色各一套） */
const INK: Record<string, TokenName> = {
  o: "meerkat-outline",
  b: "meerkat-body",
  l: "meerkat-belly",
  E: "meerkat-eye",
  d: "meerkat-eye",
  t: "meerkat-tail",
};

/** 当前槽位（模块级 signal：组件卸载即停表，无需 per-instance 状态） */
const slot = signal(0);

/** 会话标题：名字优先，退到会话文件名，再退到 id 前八位（ 的 sessionTitle 同规则） */
function sessionTitle(id: string): string {
  const current = viewFor(id);
  if (current?.name) return current.name;
  if (current?.path) return current.path.split("/").pop() ?? id.slice(0, 8);
  return id.slice(0, 8);
}

export function HistoryLoading(props: { id: string }) {
  useReactive();
  // 长加载是这一页存在的唯一理由；精灵就是进度信号，replay 落地即整页卸载。
  // 减少动效时停在 idle 帧（不清定时器也行——reduceMotion 分支直接不动）
  useSignalEffect(() => {
    if (reduceMotion()) return;
    const timer = setInterval(() => (slot.value = (slot.value + 1) % CYCLE.length), SLOT_MS);
    return () => clearInterval(timer);
  });
  const frame = FRAMES[CYCLE[slot.value] ?? 0] ?? F0;
  const rects: Array<{ x: number; y: number; ink: TokenName }> = [];
  for (let y = 0; y < frame.length && y < GRID_H; y += 1) {
    const row = frame[y] ?? "";
    for (let x = 0; x < row.length && x < GRID_W; x += 1) {
      const ink = INK[row.charAt(x)];
      if (ink) rects.push({ x, y, ink });
    }
  }
  return (
    <View testID="session-loading" class="flex-1 items-center justify-center bg-background" style={{ gap: 14 }}>
      <svg
        data-testid="session-loading-sprite"
        width={GRID_W * CELL}
        height={GRID_H * CELL}
        viewBox={`0 0 ${GRID_W} ${GRID_H}`}
        style={{ shapeRendering: "crispEdges", display: "block" }}
        aria-hidden="true"
      >
        {rects.map((cell) => (
          <rect key={`${cell.x}:${cell.y}`} x={cell.x} y={cell.y} width={1} height={1} fill={token(cell.ink)} />
        ))}
      </svg>
      <View class="items-center" style={{ gap: 4 }}>
        <Text class="text-[14px] font-semibold text-foreground" style={{ fontFamily: SHEET_FONT }}>
          {t(K.session.loading)}
        </Text>
        <Text class="text-[11px] text-faint" style={{ fontFamily: SHEET_MONO, numberOfLines: 1, maxWidth: 360 }}>
          {sessionTitle(props.id)}
        </Text>
      </View>
    </View>
  );
}

/** 测试缝：把动画拨到指定槽（组件测试断言帧结构用） */
export function _setLoadingSlot(value: number): void {
  slot.value = value;
}

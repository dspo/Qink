/**
 * 加载页（v2）：会话在 replay 飞行时画这一页，不画对话页。行为规格是 v1 的
 * session/history-loading.tsx（设计规格 §9.8：吉祥物与播报清单照 v1）。
 *
 * - 精灵是本仓自绘的像素猫鼬，内联 SVG：12×14 网格、6 槽循环（idle、bob、
 *   blink、bob、idle、tail flick）、每秒 3 槽。墨色是数据色：globals.css 的
 *   meerkat-* 令牌浅深各一套，跟随明暗主题；减少动效时停在 idle 帧。
 * - 标题两态：有活阶段（冷启动/唤醒重附着，真在装载）或从没装载过（新建
 *   会话、绑定前首帧）=「加载中」；有装载事实而无活阶段 = 热重开「恢复中」，
 *   清单不画——「恢复」不得用在无历史可恢复处。
 * - 播报清单只画本次绑定活到的阶段（bootPhases 不回放桥的保留现值），到达
 *   即勾选并摘要其内容；旧宿主缺 tools/mcps/subagents 载荷时不画这三行。
 */
import { signal, useSignal, useSignalEffect } from "@preact/signals-react";
import { Check } from "lucide-react";
import { K, t } from "@/ui/i18n";
import { reducedMotion } from "@/ui/motion";
import { useReactive } from "@/ui/reactive";
import { bootFacts, bootPhases, viewFor } from "@/store/sessions";
import type { ModelsBootState, ResourcesBootState } from "@/bridge/types";
import { extensionLabels } from "@/session/extension-names";

const GRID_W = 12;
const GRID_H = 14;
/** 单元边长（px）；9 让精灵在空列里看得清 */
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

/** 猫鼬的墨色是数据色：globals.css 的 meerkat-* 令牌（fill 工具类，浅深各一套） */
const INK: Record<string, string> = {
  o: "fill-meerkat-outline",
  b: "fill-meerkat-body",
  l: "fill-meerkat-belly",
  E: "fill-meerkat-eye",
  d: "fill-meerkat-eye",
  t: "fill-meerkat-tail",
};


/** 当前槽位（模块级 signal：组件卸载即停表，无需 per-instance 状态） */
const slot = signal(0);

/** 会话标题：名字优先，退到会话文件名，再退到 id 前八位 */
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
    if (reducedMotion.value) return;
    const timer = setInterval(() => (slot.value = (slot.value + 1) % CYCLE.length), SLOT_MS);
    return () => clearInterval(timer);
  });
  const frame = FRAMES[CYCLE[slot.value] ?? 0] ?? F0;
  // 有活阶段 = 冷启动/唤醒重附着（真在装载），标题用装载中 + 播报清单；
  // 无活阶段且有装载事实 = 热重开（本会话装过一次，runtime 活着，只差快照与
  // 转录），标题用恢复中、清单不画；无活阶段也无事实 = 从没装载过，只能在
  // 装载中——「恢复」不得用在没有历史可恢复的地方（按事实收窄的两态）
  const booting = bootPhases.value.length > 0 || bootFacts.value.length === 0;
  const rects: Array<{ x: number; y: number; ink: string }> = [];
  for (let y = 0; y < frame.length && y < GRID_H; y += 1) {
    const row = frame[y] ?? "";
    for (let x = 0; x < row.length && x < GRID_W; x += 1) {
      const ink = INK[row.charAt(x)];
      if (ink) rects.push({ x, y, ink });
    }
  }
  return (
    <div data-testid="session-loading" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-6 bg-background">
      <svg
        data-testid="session-loading-sprite"
        width={GRID_W * CELL}
        height={GRID_H * CELL}
        viewBox={`0 0 ${GRID_W} ${GRID_H}`}
        shapeRendering="crispEdges"
        className="block"
        aria-hidden="true"
      >
        {rects.map((cell) => (
          <rect key={`${cell.x}:${cell.y}`} x={cell.x} y={cell.y} width={1} height={1} className={cell.ink} />
        ))}
      </svg>
      <div className="flex flex-col items-center gap-2">
        <span className="text-heading-16 text-foreground">{t(booting ? K.session.loading : K.session.restoring)}</span>
        <span className="max-w-[360px] truncate font-mono text-xs leading-4 text-faint">{sessionTitle(props.id)}</span>
      </div>
      {/* 附着进度播报：只有本次绑定活到的阶段才渲染（bootPhases 不回放桥的
          保留现值，热重开自然无清单）；冷启动/唤醒重附着的阶段活到达，照画 */}
      <BootChecklist />
    </div>
  );
}

// ── 附着进度播报（协议 §4.2：channel.state loading 的 data.boot → 桥 onBootProgress → store.bootPhases）──
//
// 冷启动链（登录环境解析 → 进程拉起 → attach：模型目录 / 资源装载）在页面侧
// 原本完全无感，只有一行「正在加载对话」。这里把到达的每个阶段播报出来并带上
// 已加载内容（Pi TUI 启动横幅的对应物）。

const BOOT_BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** 阶段在跑：Braille 点阵（与工具卡同款，TUI 的进度 glyph）；减少动效时静止 */
function BootSpinner() {
  // 帧靠定时器换、渲染读 spin.value：没有 useReactive 就没有订阅，转轮永远停在第一帧
  useReactive();
  const spin = useSignal(0);
  useSignalEffect(() => {
    if (reducedMotion.value) return;
    const timer = setInterval(() => (spin.value = (spin.value + 1) % BOOT_BRAILLE.length), 80);
    return () => clearInterval(timer);
  });
  return <span className="w-4 shrink-0 font-mono text-sm leading-5 text-muted-foreground">{BOOT_BRAILLE[spin.value]}</span>;
}

/** 播报一行：左列 spinner/勾，右列标签 + 摘要——字号与正文块同一套 */
function BootRow(props: { label: string; done: boolean; detail?: string; testID?: string }) {
  return (
    <div data-testid={props.testID} className="flex items-center gap-3">
      {props.done ? <Check className="size-3.5 shrink-0 text-muted-foreground" /> : <BootSpinner />}
      <span className={props.done ? "text-sm leading-5 text-foreground" : "text-sm leading-5 text-muted-foreground"}>{props.label}</span>
      {props.detail ? <span className="max-w-[330px] min-w-0 truncate text-sm leading-5 text-faint">{props.detail}</span> : null}
    </div>
  );
}

/** 摘要里的耗时尾巴（attach 开始到本阶段的毫秒） */
function formatElapsed(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.max(1, Math.round(ms))}ms`;
}

/** 路径的 basename（AGENTS.md 一类）；空表返回 undefined */
function basenames(paths: string[]): string | undefined {
  if (paths.length === 0) return undefined;
  return paths.map((path) => path.split("/").pop() ?? path).join(" · ");
}

/**
 * 播报清单：启动 → 模型目录 → 上下文 → 技能 → 扩展（→ 工具/MCP/子代理，
 * issue_21 的 boot 三新面），本次绑定期内活到的每个阶段到达即勾选并摘要其
 * 内容（技能/扩展名单照 Pi TUI 的启动横幅输出）。首行「正在启动」是桥在绑定后
 * 合成的（频道未开且未报过状态 = 进程未起）。热重开（runtime 活着，重开只差
 * 快照）没有阶段可画，加载屏自然只剩恢复中一行——播报的语义是「正在装载
 * 什么」，不是「曾经装载过什么」。每个会话独立装载、独立播报。本屏只借
 * bootFacts 的存在读写标题两态（有无可恢复的历史），不画任何事实内容。
 */
function BootChecklist() {
  useReactive();
  const phases = bootPhases.value;
  if (phases.length === 0) return null;
  // 契约的 BootProgress 是交叉型，判别不自动收窄：显式谓词按 phase 取成员形状
  const models = phases.findLast((phase): phase is ModelsBootState => phase.phase === "models");
  const resources = phases.findLast((phase): phase is ResourcesBootState => phase.phase === "resources");
  const starting = phases.some((phase) => phase.phase === "starting");
  const skillsDone = !!resources;
  const skills = resources?.skills ?? [];
  // boot 三新面（contracts ResourcesBootData）：harness 恒带，照计数画
  const tools = resources?.tools;
  const mcps = resources?.mcps;
  const subagents = resources?.subagents;
  // 扩展名单取可读名（issue #12）：匿名 inline 占位不进清单，内置/命名 inline/
  // 文件路径归一成语义名；计数与名单同口径——看到的数字就是看到的名字数
  const extensions = extensionLabels(resources?.extensions ?? []);
  const modelProviders = models?.providers ?? [];
  return (
    <div data-testid="boot-checklist" className="flex w-[440px] max-w-full flex-col gap-3">
      {starting && !models ? <BootRow label={t(K.session.startPhaseProcess)} done={false} testID="boot-phase-starting" /> : null}
      <BootRow
        testID="boot-phase-models"
        label={t(K.session.bootLlms)}
        done={!!models}
        detail={
          models
            ? `${t(K.session.bootLlmsDetail, { providers: modelProviders.length, models: models.models })}（${formatElapsed(models.elapsedMs)}）`
            : undefined
        }
      />
      <BootRow
        testID="boot-phase-context"
        label={t(K.session.bootContext)}
        done={!!resources}
        detail={
          resources
            ? `${basenames(resources.contextFiles) ?? t(K.session.bootNone)}（${formatElapsed(resources.elapsedMs)}）`
            : undefined
        }
      />
      <BootRow
        testID="boot-phase-skills"
        label={t(K.session.bootSkills)}
        done={skillsDone}
        detail={
          resources
            ? `${t(K.session.bootSkillsDetail, { count: skills.length })}${resources.skillWarnings.length > 0 ? ` · ${t(K.session.bootWarnings, { count: resources.skillWarnings.length })}` : ""}`
            : undefined
        }
      />
      <BootRow
        testID="boot-phase-extensions"
        label={t(K.session.bootExtensions)}
        done={!!resources}
        detail={
          resources
            ? `${t(K.session.bootExtensionsDetail, { count: extensions.length })}${resources.extensionErrors.length > 0 ? ` · ${t(K.session.bootErrors, { count: resources.extensionErrors.length })}` : ""}`
            : undefined
        }
      />
      {/* 工具 / MCP / 子代理（issue_21 boot 三新面） */}
      {tools && mcps && subagents ? (
        <>
          <BootRow testID="boot-phase-tools" label={t(K.session.bootTools)} done={!!resources} detail={t(K.session.bootToolsDetail, { count: tools.length })} />
          <BootRow testID="boot-phase-mcps" label={t(K.session.bootMcps)} done={!!resources} detail={t(K.session.bootMcpsDetail, { count: mcps.length })} />
          <BootRow
            testID="boot-phase-subagents"
            label={t(K.session.bootSubagents)}
            done={!!resources}
            detail={t(K.session.bootSubagentsDetail, { count: subagents.length })}
          />
        </>
      ) : null}
      {/* 已加载内容：技能与扩展的名单照 Pi TUI 的启动横幅输出（淡墨小字换行，
          字号与正文块同一套）。只在有内容时渲染，名单超长由换行自然收纳 */}
      {resources && skills.length > 0 ? <p className="text-xs leading-4 text-faint">{skills.join(" · ")}</p> : null}
      {resources && extensions.length > 0 ? <p className="text-xs leading-4 text-faint">{extensions.join(" · ")}</p> : null}
      {resources && !resources.trusted ? <p className="text-xs leading-4 text-destructive">{t(K.session.bootUntrusted)}</p> : null}
    </div>
  );
}

/** 测试缝：把动画拨到指定槽（组件测试断言帧结构用） */
export function _setLoadingSlot(value: number): void {
  slot.value = value;
}

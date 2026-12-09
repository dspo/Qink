/**
 * 恢复中的会话在 replay 飞行时画这一页，不画对话页（issue #20 follow-up）。
 * 精灵是本仓自绘的像素猫鼬，用内联 SVG 画：12×14 网格、6 槽循环
 * （idle、bob、blink、bob、idle、tail flick）、每秒 3 槽。调色板映射到语义
 * 令牌（meerkat-*，theme.css 里浅色/深色各一套），跟随明暗主题；
 * reduceMotion() 为真时停在 idle 帧。
 */
import { signal, useSignal, useSignalEffect } from "@preact/signals-react";
import { If, Text, View } from "../ui/nsh";
import { SHEET_FONT, SHEET_MONO } from "../ui/fonts";
import { Glyph, reduceMotion } from "../ui/glyphs";
import { K, t } from "../ui/i18n";
import { token, type TokenName } from "../ui/tokens";
import { bootFacts, bootPhases, viewFor } from "../store/sessions";
import { useReactive } from "../ui/reactive";
import { extensionLabels } from "./extension-names";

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
    if (reduceMotion()) return;
    const timer = setInterval(() => (slot.value = (slot.value + 1) % CYCLE.length), SLOT_MS);
    return () => clearInterval(timer);
  });
  const frame = FRAMES[CYCLE[slot.value] ?? 0] ?? F0;
  // 有活阶段 = 冷启动/唤醒重附着（真在装载），标题用装载中 + 播报清单；
  // 无活阶段且有装载事实 = 热重开（本会话装过一次，runtime 活着，只差快照与
  // 转录），标题用恢复中、清单不画；无活阶段也无事实 = 从没装载过（新建会话、
  // 绑定前的首帧），只能是在装载中。三种状态装的是不同的东西，播报的也不同
  //——「恢复」不得用在没有历史可恢复的地方（User 定案的两态，按事实收窄）
  const booting = bootPhases.value.length > 0 || bootFacts.value.length === 0;
  const rects: Array<{ x: number; y: number; ink: TokenName }> = [];
  for (let y = 0; y < frame.length && y < GRID_H; y += 1) {
    const row = frame[y] ?? "";
    for (let x = 0; x < row.length && x < GRID_W; x += 1) {
      const ink = INK[row.charAt(x)];
      if (ink) rects.push({ x, y, ink });
    }
  }
  return (
    <View testID="session-loading" class="flex-1 items-center justify-center bg-background" style={{ gap: "var(--space-6)" }}>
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
      <View class="items-center" style={{ gap: "var(--space-2)" }}>
        <Text class="text-ui-lg font-semibold text-foreground" style={{ fontFamily: SHEET_FONT }}>
          {t(booting ? K.session.loading : K.session.restoring)}
        </Text>
        <Text class="text-ui-xs text-faint" style={{ fontFamily: SHEET_MONO, numberOfLines: 1, maxWidth: 360 }}>
          {sessionTitle(props.id)}
        </Text>
      </View>
      {/* 附着进度播报：只有本次绑定活到的阶段才渲染（bootPhases 不回放桥的
          保留现值，热重开自然无清单）；冷启动/唤醒重附着的阶段活到达，照画 */}
      <BootChecklist />
    </View>
  );
}

// ── 附着进度播报（协议 §4.2 的 op:"progress" → 桥 bootState → store.bootPhases）──
//
// 冷启动链（登录环境解析 → 进程拉起 → attach：模型目录 / 资源装载）在页面侧
// 原本完全无感，只有一行「正在加载对话」。这里把到达的每个阶段播报出来并带上
// 已加载内容（Pi TUI 启动横幅的对应物）。两挂点各得其所：冷启动嵌本加载屏；
// 唤醒重附着时转录已就绪、本屏不挂载，播报自然静默（User 定案）。

const BOOT_BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** 阶段在跑：Braille 点阵（与工具卡同款，TUI 的进度 glyph） */
function BootSpinner() {
  const spin = useSignal(0);
  useSignalEffect(() => {
    if (reduceMotion()) return;
    const timer = setInterval(() => (spin.value = (spin.value + 1) % BOOT_BRAILLE.length), 80);
    return () => clearInterval(timer);
  });
  return (
    <Text class="text-ui-base leading-[18px] text-muted-foreground" style={{ fontFamily: SHEET_MONO, width: 16 }}>
      {BOOT_BRAILLE[spin.value]}
    </Text>
  );
}

/** 播报一行：左列 spinner/勾，右列标签 + 摘要——字号/字族跟正文块同一套 */
function BootRow(props: { label: string; done: boolean; detail?: string; testID?: string }) {
  return (
    <View testID={props.testID} class="flex-row items-center" style={{ gap: "var(--space-3)" }}>
      <If when={props.done}>
        <Glyph name="check" size={13} tint={token("muted-foreground")} />
      </If>
      <If when={!props.done}>
        <BootSpinner />
      </If>
      <Text
        class={props.done ? "text-ui-base leading-[18px] text-foreground" : "text-ui-base leading-[18px] text-muted-foreground"}
        style={{ fontFamily: SHEET_FONT }}
      >
        {props.label}
      </Text>
      <If when={!!props.detail}>
        <Text
          class="text-ui-base leading-[18px] text-faint"
          style={{ fontFamily: SHEET_FONT, numberOfLines: 1, maxWidth: 330 }}
        >
          {props.detail}
        </Text>
      </If>
    </View>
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
 * issue_21 的 boot 三新面；旧宿主缺省时不画这三行），本次绑定期内活到的每个
 * 阶段到达即勾选并摘要其内容（技能/扩展名单照 Pi TUI 的启动横幅输出）。热重开
 * （runtime 活着，重开只差快照）没有阶段可画，加载屏自然只剩恢复中一行——
 * 播报的语义是「正在装载什么」，不是「曾经装载过什么」（User 定案）。每个
 * 会话独立装载、独立播报——新建与历史会话同一套，用户视角没有复用的资源。
 * 初始化 loadout 的明细不在加载屏：它挂会话横幅的明细区（SessionBanner，
 * issue_24 两态同 UI——editable=true 编辑态 / 定稿态同结构只读），横幅的
 * 事实数据源是 bootFacts（最近装载的保留现值，跨重连不丢），与这里的活播报
 * 分属两个 store；本屏只借 bootFacts 的存在读写标题两态（有无可恢复的历史），
 * 不画任何事实内容。
 */
function BootChecklist() {
  useReactive();
  const phases = bootPhases.value;
  if (phases.length === 0) return null;
  const models = phases.findLast((phase) => phase.phase === "models");
  const resources = phases.findLast((phase) => phase.phase === "resources");
  const starting = phases.some((phase) => phase.phase === "starting");
  const skillsDone = !!resources;
  const skills = resources?.skills ?? [];
  // boot 三新面（contracts ResourcesBootData）：旧宿主不带就不画对应行
  const tools = resources?.tools;
  const mcps = resources?.mcps;
  const subagents = resources?.subagents;
  // 扩展名单取可读名（issue #12）：匿名 inline 占位不进清单，内置/命名 inline/
  // 文件路径归一成语义名；计数与名单同口径——看到的数字就是看到的名字数
  const extensions = extensionLabels(resources?.extensions ?? []);
  const modelProviders = models?.providers ?? [];
  return (
    <View testID="boot-checklist" style={{ width: 440, gap: "var(--space-3)" }}>
      <If when={starting && !models}>
        <BootRow label={t(K.session.startPhaseProcess)} done={false} testID="boot-phase-starting" />
      </If>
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
      {/* 工具 / MCP / 子代理（issue_21 boot 三新面）：payload 缺省（旧宿主）不画 */}
      <If when={!!resources && tools !== undefined}>
        <BootRow
          testID="boot-phase-tools"
          label={t(K.session.bootTools)}
          done={!!resources}
          detail={t(K.session.bootToolsDetail, { count: tools?.length ?? 0 })}
        />
      </If>
      <If when={!!resources && mcps !== undefined}>
        <BootRow
          testID="boot-phase-mcps"
          label={t(K.session.bootMcps)}
          done={!!resources}
          detail={t(K.session.bootMcpsDetail, { count: mcps?.length ?? 0 })}
        />
      </If>
      <If when={!!resources && subagents !== undefined}>
        <BootRow
          testID="boot-phase-subagents"
          label={t(K.session.bootSubagents)}
          done={!!resources}
          detail={t(K.session.bootSubagentsDetail, { count: subagents?.length ?? 0 })}
        />
      </If>
      {/* 已加载内容：技能与扩展的名单照 Pi TUI 的启动横幅输出（dim 小字换行，
          字号/字族跟正文块同一套）。只在有内容时渲染，名单超长由换行自然收纳 */}
      <If when={!!resources && skills.length > 0}>
        <Text class="text-ui-base leading-[18px] text-faint" style={{ fontFamily: SHEET_FONT, fontWeight: "var(--font-weight-regular)" }}>
          {skills.join(" · ")}
        </Text>
      </If>
      <If when={!!resources && extensions.length > 0}>
        <Text class="text-ui-base leading-[18px] text-faint" style={{ fontFamily: SHEET_FONT, fontWeight: "var(--font-weight-regular)" }}>
          {extensions.join(" · ")}
        </Text>
      </If>
      <If when={!!resources && !resources.trusted}>
        <Text class="text-ui-base leading-[18px] text-destructive" style={{ fontFamily: SHEET_FONT, fontWeight: "var(--font-weight-regular)" }}>
          {t(K.session.bootUntrusted)}
        </Text>
      </If>
    </View>
  );
}

/** 测试缝：把动画拨到指定槽（组件测试断言帧结构用） */
export function _setLoadingSlot(value: number): void {
  slot.value = value;
}

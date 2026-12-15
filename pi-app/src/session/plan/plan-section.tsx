/**
 * 合并计划节（v1 的 session/composer/bars/agent-plan.tsx 的 v2 版）：
 * plan bar × subagents bar 合并为 **按 Agent 分组的两级视图**，一节替两节
 * （dock 预算两格回收一格）。
 *
 * 双形态：仅主 Agent → 退化为 Plan todos——无组头，计划平铺直达；存在主 agent
 * 以外的 agents → 升级为 agents-plan_todos——「Pi Agent」作为第一组、与子 agent
 * 同构列出。
 *
 * 归属的画法（两级视图的全部语法，几何常量见下）：
 * - 一个 agent 一组；分隔线（divide-y）只画在组与组之间，绝不夹在 agent 与它
 *   自己的 todos 之间；
 * - 每个 agent 一条**状态色**竖线（进行中蓝 / 完成绿 / 失败红 / 其余安静）：从
 *   agent 图标正下方起，贯到它最后一条待办的圆心止；待办的图标骑在线上（圆底遮线，
 *   轨道式）——todos 视觉上「挂在这条线上」；
 * - caret 在左（树的惯例），与 agent 图标同属头行；待办文字与 agent 名同列对齐；
 * - 没有 plan 投影的 run 无从展开：不画 caret，头行不是按钮，只剩 ↗ / 中止。
 *
 * 视觉语言：agent 图标用 lucide Bot / BotCheck，名字、状态文字与竖线统一走状态色
 * （进行中 --info 蓝、完成/已交付 --success 绿、失败 destructive、其余安静），不再
 * 给 agent 随机分配身份色；running 图标呼吸（breathe，keyframes 自声明在
 * globals.css，1.6s，reduceMotion 关停）。todo 三态图标：未执行 Circle / 进行中
 * 蓝色 CircleChevronsRight / 已完成绿色 CircleCheckBig（--info / --success）。
 *
 * 两级层级（todos 的分组）：散件在前（与分组共存时立「草稿」小标签）；分组标题
 * 更重且带 done/total 与状态词，组内条目二级缩进——平铺用左侧引导线，轨道用第二
 * 条竖线 + 主→子分支，父子关系一眼可辨。
 *
 * 头行不挂 hover 提示（原生 title 提示词已移除）：状态是可见的安静文字（running
 * 带活时长），prompt 摘录随名折行、最多两行，全文在只读镜像页签。title 只留给
 * 纯图标动作钮（↗ / 中止 / 提升 / 删除）。标题统计：多 Agent 态两 chip「运行
 * n/m」「主任务 a/b」；单 Agent 态保留 n/m。
 *
 * 展开默认：主组有计划项即开（与单 Agent 形态「展开即见计划」一致）；在飞的 sub
 * （queued/running）默认开、落定收。已完成的 sub（settled/failed/aborted/
 * interrupted）收纳在「查看更多」开关之后——一次展开才见组行，组行二次展开才见
 * todos；已交付（settled 或 collected）的 sub 不再显示自己的 todos 与进度。节开合
 * 归 store 单值风琴，组开合是组级 signal，收纳开关是组内 signal。
 *
 * 折叠摘要 = ticker：spinner 任一 working 即转；标题区垂直 slide 播放 working
 * Agent（主恒首、running sub 按 startedAt 升序）的当前动作，约 3s/帧、**单向**
 * 循环（始终从下往上：末帧之后从下方接进第一帧的克隆，过渡走完无过渡地跳回
 * 第一帧本体，再继续往上——不倒退、不跳变）；
 * hover 暂停离开续播、点击开合不受影响；单 working 静态、无 working 静态摘要
 * （全完成绿点态）；reduceMotion 不自动播。
 *
 * 展开体分组：主 Agent 恒首，plan 全部编辑能力内迁（勾选重开/删除/promote/
 * 添加；行的提升与删除 hover 或聚焦时揭示）；在飞 sub（startedAt 升序）在上；
 * 已完成 sub 收纳在「查看更多」后、最新在前。sub 组只读（勾选不可点，防跨会话误写）。
 *
 * 两个写入口都是按需展开的内联编辑器（没有常驻表单）：节头最右的纸飞机钮展开
 * **委派面板**（代理 / 模型 / 思考档位三个选择器 + 多行委托事项；模型与档位是
 * composer 同一套选择浮层的 field 紧凑形，是这一次运行的覆盖，走派发命令本身
 * ——本对话 override 那条命令在首条消息发出后被拒）；
 * 每个 agent 头行最右的「+」展开**追加待办**（多行文本，每行一条；Enter 换行，
 * ⌘/Ctrl+Enter 提交）。主 plan 的「+」写 captain 的计划；在飞 sub 的「+」经
 * `_zu/todos/write { runId }` 写那条运行自己的计划（落定的 run 没有 future，不画）。
 * 单 Agent 平铺形态没有 agent 头行，主计划的「+」落在节头。开合与草稿住
 * store/composer（planInline / planAddDrafts / dispatch*）：至多一个内联编辑器开着。
 * 出场谓词：可操作会话（非只读镜像）节头常驻——空态给一行诚实话，派发与追加
 * 的入口不缺席；只读镜像沿旧谓词（清单并集）。数据是事件驱动投影
 * （sessionPlans / sessionSubagents），不轮询。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSignal } from "@preact/signals-react";
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Circle,
  CircleCheckBig,
  CircleChevronsRight,
  CornerDownRight,
  Plus,
  Send,
  Square,
  X,
} from "lucide-react";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { AgentIcon } from "@/session/agent-icon";
import { STATUS_SPINE_TONE, STATUS_TONE, statusLabel, subagentTodosHidden } from "@/session/plan/subagent-status";
import { openSubagentSheet } from "@/bridge/shell";
import {
  abortInFlight,
  abortSubagentRun,
  dispatchSubagentRun,
  planCurrentItem,
  planErrorOf,
  planFor,
  planGroupStatus,
  planHasItems,
  planProgress,
  sessionReadOnly,
  subagentsFor,
  viewFor,
  writeTodo,
  loadSessionModels,
  type SessionPlan,
} from "@/store/sessions";
import {
  composerFor,
  setComposerDispatchDraft,
  setPlanAddDraft,
  setPlanInline,
  type PlanInline,
} from "@/store/composer";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PickerMenu, type PickerGroup } from "@/components/picker";
import { modelMenuLabel, modelPickerGroups } from "@/session/model-options";
import {
  DEFAULT_OVERRIDE,
  dispatchableAgents,
  effortAllowed,
  effortLevelsFor,
  overrideValue,
} from "@/session/loadout/subagent-options";
import { isMacPlatform } from "@/ui/platform";
import type { SubagentRun, SubagentStatus, Todo, TodoFile, TodoGroup } from "@steer/pi-contracts";
import { cn } from "cn";
import { reducedMotion } from "@/ui/motion";
import { DockSection } from "./section";

/** 主 Agent 组名：literal，免 i18n */
const MAIN_AGENT = "Pi Agent";
/** Braille 点阵 spinner：TUI 的进度 glyph（与工具卡页脚同一个惯例） */
const BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
/** ticker 帧间隔（约 3s/帧）、单帧行高（垂直 slide 的位移单位）与一帧的过渡时长 */
const TICKER_MS = 3000;
const TICKER_H = 14;
const TICKER_SLIDE_MS = 200;

// --- agent → todos 的挂接几何（px）------------------------------------------------
//
// 头行自左向右：caret 槽 | 间距 | agent 图标 | 间距 | 名。竖线的 x 落在图标中心线
// 上，故挂接容器的左缘 = 图标中心；待办的图标绝对定位骑在容器左缘（圆心 =
// 线心），文字从「半圆 + 间距」起——恰与 agent 名同列：
//
//   ▸  [bot]  scout · 找一下名册的入口              运行中 42s  1/3  ↗ ■
//          ┊
//          ◉  读失败用例
//          ┊
//          ○  定位触发路径
const CARET_W = 14;
const LEAD_GAP = 6;
const AGENT_ICON_W = 16;
/** 头行的上下内边距（与行高 16 相加恰是 min-h-7 的 28——行高不由 min-height 撑） */
const HEAD_PAD_Y = 6;
/** 竖线中心相对组左缘的 x（caret 槽 + 间距 + 图标半径）与线宽 */
const SPINE_X = CARET_W + LEAD_GAP + AGENT_ICON_W / 2;
const SPINE_W = 2;
/** 头行那一段竖线的起点：图标底缘（内边距 + 图标边长）——caret 与图标只占
 *  头行的第一行，折成两行也不动，故是常量 */
const SPINE_HEAD_TOP = HEAD_PAD_Y + AGENT_ICON_W;
const TOGGLE_W = 14;
/** 待办文字起点：轨道排布 = 半圆 + 间距（图标骑线）；平铺排布 = 图标 + 间距（图标在流内） */
const TRACK_TEXT_X = TOGGLE_W / 2 + 7;
const FLAT_TEXT_X = TOGGLE_W + 8;
/** 组内条目的二级缩进（轨道排布 = 第二条竖线相对 agent 主竖线的偏移；
 *  平铺排布走左边框 + 内边距，不占这个常量） */
const GROUP_INDENT = 14;
/** 追加编辑器的虚线圆圆心离编辑器行顶的距离 = 框内第一行文字的圆心（边框 1 +
 *  上内边距 8 + 半行 8）：圆与第一行文字齐 */
const ADD_CIRCLE_MID = 17;

/** 行内的 role=button 键道（Tab 停驻由 tabIndex 承担；Enter/Space 触发） */
function onActivate(onPress: () => void) {
  return (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onPress();
  };
}

/** 输入法组合期间的回车是选字不是提交（isComposing；Safari 只给 keyCode 229） */
function isComposing(event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): boolean {
  return event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
}

/** 出场谓词（单一函数）：**可操作的会话节头常驻**——桥活着且非只读镜像，无论
 * 有无待办、有无子代理、投影到没到，节头（纸飞机派发 +「+」追加）都在。这是
 * 派发子代理与追加待办的唯一常驻入口，不能随清单退场（否则空会话没有任何
 * 主动派发/追加的门）。只读镜像维持现状：镜像没有这些面，投影天然缺席——
 * 沿旧谓词（plan 有条目 ∨ runs 非空 ∨ open）不画。 */
export function agentPlanSectionVisible(sessionId: string, open = false): boolean {
  if (!sessionReadOnly.value) return true;
  const planRec = planFor(sessionId);
  const subRec = subagentsFor(sessionId);
  const planVisible = planRec !== undefined && planRec.enabled !== undefined && (planHasItems(planRec.plan) || open);
  const subVisible = subRec !== undefined && (subRec.runs.length > 0 || open);
  return planVisible || subVisible;
}

/** 开页签动作的注入口（照 subagent-results 现状）：默认外壳通道，组件测试递记录器 */
export type OpenSheet = (captainId: string, runId: string, title: string) => void;

// 六态文案（statusLabel）与色调（STATUS_TONE）住在 session/plan/subagent-status.ts
// ——转录里的 dispatch 卡行尾状态文字与名册同词同色，单一出处。

/** 主 Agent 的状态文字三态：在飞「运行中」/ 全完成「全部完成」/ 否则「空闲」——名册
 * 的 queued「排队中」说的是子代理排队，主 Agent 的 idle 不借用那个词 */
function mainStatusLabel(status: SubagentStatus): string {
  if (status === "running") return t(K.subagents.running);
  if (status === "settled") return t(K.agentPlan.mainDone);
  return t(K.agentPlan.mainIdle);
}

/** Braille spinner：自己的帧（共享帧会被别处 interval 推着跳）；reduceMotion 停帧。
 * useReactive 必须有：不调则 spin.value 的读数归到最近祖先的订阅，帧跳变成整节
 * 子树重渲染。 */
function BrailleSpinner(props: { active: boolean; testID?: string }) {
  useReactive();
  const spin = useSignal(0);
  const still = reducedMotion.value;
  useEffect(() => {
    if (!props.active || still) return;
    const timer = setInterval(() => (spin.value = (spin.value + 1) % BRAILLE.length), 80);
    return () => clearInterval(timer);
  }, [props.active, still]);
  return (
    <span data-testid={props.testID} className={cn("flex-none text-xs leading-[12px]", props.active ? "text-brand" : "text-faint")}>
      {props.active ? BRAILLE[spin.value] : "⠸"}
    </span>
  );
}

/** 头行状态文字：六态文案直接可见（不靠颜色、不靠 hover），色调走共享的
 *  STATUS_TONE（进行中蓝、完成绿、失败红、其余安静）。running 带活时长。 */
function StatusText(props: { status: SubagentStatus; text: string; elapsed?: string; testID: string }) {
  return (
    <span
      data-testid={props.testID}
      data-status={props.status}
      aria-label={props.text}
      className={cn("flex shrink-0 items-center gap-1 whitespace-nowrap text-2xs tabular-nums", STATUS_TONE[props.status])}
    >
      {props.text}
      {props.elapsed ? <span className="text-faint">{props.elapsed}</span> : null}
    </span>
  );
}

/** 行上的图标动作钮（↗ 镜像、中止、提升、删除共用的无框幽灵形）：纯图标才配 title */
const ICON_ACTION =
  "flex h-5 w-5 flex-none cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground active:opacity-70 focus-visible:bg-hover focus-visible:outline-none motion-reduce:transition-none";

/** ↗ 镜像图标钮：开/聚焦只读镜像页签（同 run 单实例归宿主）。钮在头行（开合钮）
 *  里面，点击与键盘都截停冒泡——不触发头行的开合。 */
function MirrorButton(props: { testID: string; onPress: () => void }) {
  const label = t(K.subagents.openMirror);
  return (
    <div
      role="button"
      tabIndex={0}
      data-testid={props.testID}
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.stopPropagation();
        props.onPress();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        onActivate(props.onPress)(event);
      }}
      className={ICON_ACTION}
    >
      <ArrowUpRight className="size-3" aria-hidden="true" />
    </div>
  );
}

/** 方点中止控件：存在与可用性都来自后端 stopControl 能力位，在途禁用降级。钮在
 *  头行（开合钮）里面，点击与键盘都截停冒泡——不触发头行的开合。 */
function StopButton(props: { testID: string; pending: boolean; onPress: () => void }) {
  const label = t(K.subagents.abort);
  return (
    <div
      role="button"
      tabIndex={0}
      data-testid={props.testID}
      aria-label={label}
      title={label}
      aria-disabled={props.pending || undefined}
      onClick={(event) => {
        event.stopPropagation();
        if (!props.pending) props.onPress();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (props.pending) return;
        onActivate(props.onPress)(event);
      }}
      className={cn(ICON_ACTION, props.pending && "opacity-40")}
    >
      <Square className={cn("size-[9px]", props.pending ? "text-faint" : "text-muted-foreground")} fill="currentColor" aria-hidden="true" />
    </div>
  );
}

/** 运行时长：秒 → 分秒 → 时分 → 日时（长跑不撑破头行）；落定取 settledAt，在飞取 now */
function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600)}h`;
}

/** 主脊柱的一段（agent 竖线）：每一行自画自己这一段（末行只画到行高一半 =
 *  待办图标圆心），线长随行数自然伸缩、不量高度。indent = 组内条目让开主
 *  竖线的二级缩进。颜色走状态色（进行中蓝、完成绿……）。 */
function MainSpine(props: { end?: boolean; tone: string; indent?: number }) {
  const indent = props.indent ?? 0;
  return (
    <span
      aria-hidden="true"
      data-spine={props.end ? "end" : "through"}
      className={cn("absolute top-0", props.tone)}
      style={{ left: -indent - SPINE_W / 2, width: SPINE_W, height: props.end ? "50%" : "100%" }}
    />
  );
}

/** 组内二级竖线（分组层级）：骑在组内容缩进后的轨道上，末条只到图标圆心 */
function SubSpine(props: { end?: boolean; tone: string }) {
  return (
    <span
      aria-hidden="true"
      data-subspine={props.end ? "end" : "through"}
      className={cn("absolute top-0", props.tone)}
      style={{ left: -SPINE_W / 2, width: SPINE_W, height: props.end ? "50%" : "100%" }}
    />
  );
}

/** todo 三态图标（主/sub 共用）：未执行 Circle / 进行中蓝 CircleChevronsRight /
 *  已完成绿 CircleCheckBig */
function TodoStateIcon(props: { status: Todo["status"] }) {
  if (props.status === "done") {
    return <CircleCheckBig data-todo-icon="done" className="size-3.5 text-success" aria-hidden="true" />;
  }
  if (props.status === "in_progress") {
    return <CircleChevronsRight data-todo-icon="in-progress" className="size-3.5 text-info" aria-hidden="true" />;
  }
  return <Circle data-todo-icon="pending" className="size-3.5 text-faint" aria-hidden="true" />;
}

/** 待办图标的壳：圆底不透明——骑线时遮住身后的竖线（轨道上的节点）。track =
 *  骑在 agent 竖线上（绝对定位，圆心 = 容器左缘）；否则在行内流式排布。 */
function toggleClass(opts: { track: boolean; interactive: boolean }): string {
  return cn(
    "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-background group-hover:bg-hover",
    opts.track && "absolute top-1/2 z-10 -translate-y-1/2",
    opts.interactive && "cursor-pointer hover:opacity-75 active:opacity-70",
  );
}

/** 计划里的行动作（提升 / 删除）：平时不占视线，行 hover 或行内聚焦才显——键盘走
 *  group-focus-within 同样可达，DOM 恒在 */
const ROW_ACTION =
  "group-hover:flex group-focus-within:flex hidden h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:text-foreground active:opacity-70 focus-visible:bg-hover focus-visible:outline-none";

/** 计划的一行（主 plan 可编辑 / sub 只读 × 轨道 / 平铺，四种组合同一件）：三态
 *  图标、标题（最多两行）、来源轻量标记；可编辑时删除恒在 DOM、hover 或行内
 *  聚焦才显，散件另有「提升为任务」。勾是命令不是本地翻转——点击发 update op，
 *  等应答的计划回来重画。 */
function TodoRow(props: {
  todo: Todo;
  track: boolean;
  /** 组内条目：轨道排布骑在二级竖线上，平铺排布让开组左边的引导线 */
  inGroup?: boolean;
  firstInGroup?: boolean;
  /** 该 agent 的状态色类（竖线用，与 STATUS_TONE 同语义） */
  tone: string;
  /** 主脊柱的末行：线段只画到本行一半（= 图标圆心），线到此为止 */
  end: boolean;
  /** 组内二级竖线的末行 */
  subEnd?: boolean;
  testID: string;
  toggleTestID: string;
  /** 传入即可编辑（主 plan）：勾选发 update op、删除发 remove op */
  edit?: { sessionId: string; onPromote?: () => void };
}) {
  const todo = props.todo;
  const done = todo.status === "done";
  const edit = props.edit;
  const flip = () => {
    if (edit) void writeTodo(edit.sessionId, { kind: "update", id: todo.id, status: done ? "pending" : "done" });
  };
  const remove = () => {
    if (edit) void writeTodo(edit.sessionId, { kind: "remove", id: todo.id });
  };
  return (
    <div
      data-testid={props.testID}
      className={cn(
        "group relative flex min-h-6 items-center rounded-md pr-1.5 hover:bg-hover",
        !props.track && (props.inGroup ? "gap-2 pl-0" : "gap-2 pl-1.5"),
      )}
      style={props.track ? { paddingLeft: TRACK_TEXT_X } : undefined}
    >
      {props.track ? <MainSpine end={props.end} tone={props.tone} indent={props.inGroup ? GROUP_INDENT : 0} /> : null}
      {props.track && props.inGroup ? <SubSpine end={props.subEnd} tone={props.tone} /> : null}
      {props.track && props.inGroup && props.firstInGroup ? (
        <span
          aria-hidden="true"
          data-branch="true"
          className={cn("absolute top-1/2 -translate-y-1/2", props.tone)}
          style={{ left: -GROUP_INDENT, width: GROUP_INDENT, height: SPINE_W }}
        />
      ) : null}
      <div
        role={edit ? "button" : undefined}
        tabIndex={edit ? 0 : undefined}
        data-testid={props.toggleTestID}
        aria-label={t(done ? K.plan.reopen : K.plan.complete)}
        aria-checked={done}
        onClick={edit ? flip : undefined}
        onKeyDown={edit ? onActivate(flip) : undefined}
        className={toggleClass({ track: props.track, interactive: !!edit })}
        style={props.track ? { left: -TOGGLE_W / 2 } : undefined}
      >
        <TodoStateIcon status={todo.status} />
      </div>
      <span className={cn("line-clamp-2 min-w-0 flex-1 text-xs leading-4", done ? "text-muted-foreground" : "text-foreground")}>{todo.title}</span>
      {todo.origin === "user" ? <span className="shrink-0 text-3xs text-faint">{t(K.plan.byYou)}</span> : null}
      {edit?.onPromote ? (
        <div
          role="button"
          tabIndex={0}
          data-testid={`plan-promote-${todo.id}`}
          aria-label={t(K.plan.promote)}
          title={t(K.plan.promote)}
          onClick={edit.onPromote}
          onKeyDown={onActivate(edit.onPromote)}
          className={ROW_ACTION}
        >
          <CornerDownRight className="size-3" aria-hidden="true" />
        </div>
      ) : null}
      {edit ? (
        <div
          role="button"
          tabIndex={0}
          data-testid={`plan-remove-${todo.id}`}
          aria-label={t(K.plan.remove)}
          title={t(K.plan.remove)}
          onClick={remove}
          onKeyDown={onActivate(remove)}
          className={ROW_ACTION}
        >
          <X className="size-3" aria-hidden="true" />
        </div>
      ) : null}
    </div>
  );
}

/** 「草稿」分区标签（只在散件与分组同时存在时立，避免只有散件时标签是噪声）；
 *  轨道排布时主竖线从行后穿过（线不断） */
function LooseLabelRow(props: { title: string; track: boolean; tone: string }) {
  return (
    <div
      className={cn("relative flex min-h-6 items-center pr-1.5", !props.track && "pl-1.5")}
      style={props.track ? { paddingLeft: TRACK_TEXT_X } : undefined}
    >
      {props.track ? <MainSpine tone={props.tone} /> : null}
      <span className="min-w-0 truncate text-2xs font-medium text-muted-foreground">{props.title}</span>
    </div>
  );
}

/** 分组标题行：比条目更重（semibold + 前景色）并给完成数 + 状态词（蓝/绿语义色）；
 *  轨道排布时骑在 agent 主竖线上，组内条目在它下方二级缩进。 */
function GroupHeaderRow(props: {
  group: TodoGroup;
  testID: string;
  track: boolean;
  tone: string;
  end: boolean;
}) {
  const status = planGroupStatus(props.group);
  const done = props.group.todos.filter((todo) => todo.status === "done").length;
  const total = props.group.todos.length;
  const statusText = t(status === "done" ? K.plan.groupDone : status === "active" ? K.plan.groupActive : K.plan.groupPending);
  const statusTone = status === "done" ? "text-success" : status === "active" ? "text-info" : "text-faint";
  return (
    <div
      data-testid={props.testID}
      className={cn("relative flex min-h-6 items-center gap-1.5 rounded-md pr-1.5", !props.track && "pl-1.5")}
      style={props.track ? { paddingLeft: TRACK_TEXT_X } : undefined}
    >
      {props.track ? <MainSpine end={props.end} tone={props.tone} /> : null}
      <span className="min-w-0 flex-1 truncate text-2xs font-semibold text-foreground">{props.group.title}</span>
      {total > 0 ? (
        <span className="shrink-0 text-3xs tabular-nums text-faint">{`${done}/${total}`}</span>
      ) : null}
      <span className={cn("shrink-0 text-3xs", statusTone)}>{statusText}</span>
    </div>
  );
}

/** 一个分组（二级层级）：组标题 + 组内条目。组内条目在平铺形态走左侧引导线 +
 *  缩进；轨道形态缩进一档、改骑二级竖线（主竖线在更左侧继续贯穿），层级一眼可辨。 */
function TodoGroup(props: {
  group: TodoGroup;
  track: boolean;
  tone: string;
  groupTestID: string;
  itemTestID: (id: string) => string;
  toggleTestID: (id: string) => string;
  /** 这是最后一个顶层节点：主竖线在组末终结 */
  lastTop: boolean;
  edit?: { sessionId: string };
}) {
  const hasTodos = props.group.todos.length > 0;
  return (
    <div className={cn("flex flex-col", !props.track && "mt-1 first:mt-0")}>
      <GroupHeaderRow
        group={props.group}
        testID={props.groupTestID}
        track={props.track}
        tone={props.tone}
        end={!hasTodos && props.lastTop}
      />
      {hasTodos ? (
        <div
          data-group-body={props.group.id}
          className={cn("relative flex flex-col", !props.track && "ml-1.5 border-l border-line pl-2")}
          style={props.track ? { marginLeft: GROUP_INDENT } : undefined}
        >
          {props.group.todos.map((todo, index) => (
            <TodoRow
              key={todo.id}
              todo={todo}
              track={props.track}
              inGroup
              firstInGroup={index === 0}
              tone={props.tone}
              end={props.lastTop && index === props.group.todos.length - 1}
              subEnd={index === props.group.todos.length - 1}
              testID={props.itemTestID(todo.id)}
              toggleTestID={props.toggleTestID(todo.id)}
              edit={props.edit ? { sessionId: props.edit.sessionId } : undefined}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 计划体（双形态、主/sub 共用）：track = 挂在 agent 竖线上（容器左缘 = 线心）；
 *  平铺 = 无组头直达（单 Agent 形态）。散件在前（仅当同时有分组时才立「草稿」
 *  标签），其后每组「标题行 + 二级缩进的组内条目」。 */
function PlanRows(props: {
  plan: TodoFile;
  testID: string;
  track: boolean;
  tone: string;
  itemTestID: (id: string) => string;
  toggleTestID: (id: string) => string;
  groupTestID: (groupId: string) => string;
  /** 传入即可编辑（主 plan） */
  edit?: { sessionId: string };
}) {
  const plan = props.plan;
  const showLooseLabel = plan.todos.length > 0 && plan.groups.length > 0;
  const lastTopIsGroup = plan.groups.length > 0;
  return (
    <div
      data-testid={props.testID}
      className={cn("flex flex-col", !props.track && "pb-1")}
      style={props.track ? { marginLeft: SPINE_X } : undefined}
    >
      {showLooseLabel ? <LooseLabelRow title={t(K.plan.loose)} track={props.track} tone={props.tone} /> : null}
      {plan.todos.map((todo, index) => (
        <TodoRow
          key={todo.id}
          todo={todo}
          track={props.track}
          tone={props.tone}
          end={!lastTopIsGroup && index === plan.todos.length - 1}
          testID={props.itemTestID(todo.id)}
          toggleTestID={props.toggleTestID(todo.id)}
          edit={
            props.edit
              ? {
                  sessionId: props.edit.sessionId,
                  onPromote: () => void writeTodo(props.edit!.sessionId, { kind: "promote", id: todo.id }),
                }
              : undefined
          }
        />
      ))}
      {plan.groups.map((group, index) => (
        <TodoGroup
          key={group.id}
          group={group}
          track={props.track}
          tone={props.tone}
          groupTestID={props.groupTestID(group.id)}
          itemTestID={props.itemTestID}
          toggleTestID={props.toggleTestID}
          lastTop={index === plan.groups.length - 1}
          edit={props.edit}
        />
      ))}
    </div>
  );
}

/** 一个 agent 一组（主/sub 同构）。头行：左 caret（树惯例）+ 状态图标（Bot /
 *  BotCheck，running 呼吸）+ 名与摘录（折行最多两行）+ 状态文字 + 进度 + ↗/中止
 *  （↗/中止自己截停冒泡，不开合）。有展开体（tree）时头行才是开合钮、才画 caret；
 *  竖线的头行段从图标底缘接到行底，展开体的左缘正落在同一条线上。 */
function AgentGroup(props: {
  groupKey: string;
  name: string;
  excerpt: string;
  status: SubagentStatus;
  /** 状态文字：名册六态（statusLabel）或主 Agent 三态（mainStatusLabel） */
  statusText: string;
  /** running 的活时长（主 Agent 没有起点，不传） */
  elapsed?: string;
  progress: { done: number; total: number };
  /** 展开体：有计划项才传（= 可展开）；不传则头行不是按钮、不画 caret */
  tree?: ReactNode;
  open: boolean;
  onToggle: () => void;
  mirror?: () => void;
  stop?: { pending: boolean; onPress: () => void };
  /** 头行最右的「+」（有就给）：展开该 agent 的「追加待办」 */
  add?: () => void;
  /** 展开着的内联编辑器（画在头行与展开体之间） */
  inline?: ReactNode;
}) {
  // 呼吸动画读 reducedMotion 信号：系统偏好中途变了要跟着重渲染
  useReactive();
  const expandable = props.tree !== undefined;
  return (
    <div
      data-testid={`agent-group-${props.groupKey}`}
      data-status={props.status}
      className={cn("flex flex-col", props.open && expandable ? "pb-2" : "pb-1")}
    >
      {/* 头行是网格：第一行 = 名字的第一行（行高 16），caret 与吉祥物只占第一行——摘录
          折到第二行时它们不跟着居中飘走；文字、状态、进度、动作钮跨两行。 */}
      <div
        role={expandable ? "button" : undefined}
        tabIndex={expandable ? 0 : undefined}
        data-testid={`agent-head-${props.groupKey}`}
        aria-label={`${props.name} · ${props.statusText}`}
        aria-expanded={expandable ? props.open : undefined}
        onClick={expandable ? props.onToggle : undefined}
        onKeyDown={expandable ? onActivate(props.onToggle) : undefined}
        className={cn(
          "relative grid content-start items-center gap-x-1.5 rounded-sm pr-1.5",
          expandable && "cursor-pointer hover:bg-hover active:opacity-70 focus-visible:bg-hover focus-visible:outline-none",
        )}
        style={{
          gridTemplateColumns: [
            `${CARET_W}px`,
            `${AGENT_ICON_W}px`,
            "minmax(0,1fr)",
            "auto",
            // 动作钮一列：没有 ↗/中止（主组）就不立这一列，免得白留一道列间距
            ...(props.add || props.mirror || props.stop ? ["auto"] : []),
          ].join(" "),
          paddingTop: HEAD_PAD_Y,
          paddingBottom: HEAD_PAD_Y,
        }}
      >
        {(props.open && expandable) || props.inline ? (
          // 头行这一段线：从图标底缘到行底，接上挂接容器或内联编辑器（绝对定位，
          // 画在 hover 底色之上）
          <span
            aria-hidden="true"
            data-spine="head"
            className={cn("absolute bottom-0", STATUS_SPINE_TONE[props.status])}
            style={{ left: SPINE_X - SPINE_W / 2, top: SPINE_HEAD_TOP, width: SPINE_W }}
          />
        ) : null}
        {/* caret 展开旋转 90°；reduce-motion 无过渡。不可展开时留等宽空槽——各行
            图标对齐——但不占 caret 的 testID（有 testID 即「可展开」） */}
        <span
          data-testid={expandable ? `agent-caret-${props.groupKey}` : undefined}
          aria-hidden="true"
          className="flex h-4 items-center justify-center"
        >
          {expandable ? (
            <ChevronRight className={cn("size-3 text-faint transition-transform duration-100 motion-reduce:transition-none", props.open && "rotate-90")} />
          ) : null}
        </span>
        <div
          data-testid={`agent-pulse-${props.groupKey}`}
          className="flex h-4 flex-none items-center"
          style={{ animation: props.status === "running" && !reducedMotion.value ? "breathe 1600ms ease-in-out infinite" : undefined }}
        >
          <AgentIcon status={props.status} size={AGENT_ICON_W} />
        </div>
        <span className="row-span-2 line-clamp-2 min-w-0 text-xs leading-4">
          <span className={cn("font-semibold", STATUS_TONE[props.status])}>{props.name}</span>
          {props.excerpt ? <span className="text-muted-foreground">{` · ${props.excerpt}`}</span> : null}
        </span>
        <span className="row-span-2 flex shrink-0 items-center gap-1.5">
          <StatusText
            status={props.status}
            text={props.statusText}
            elapsed={props.elapsed}
            testID={props.groupKey === "main" ? "agent-chip-main" : `subagent-chip-${props.groupKey}`}
          />
          {props.progress.total > 0 ? (
            <span data-testid={`agent-prog-${props.groupKey}`} className="text-2xs tabular-nums text-faint">
              {`${props.progress.done}/${props.progress.total}`}
            </span>
          ) : null}
        </span>
        {props.add || props.mirror || props.stop ? (
          // 动作钮 20px 高，跨两行时按盒高参与行 sizing 会把单行头行撑到 32——负外边距
          // 抵掉多出的 4px，有钮的头行与没钮的同高
          <span className="row-span-2 -my-1 flex shrink-0 items-center">
            {props.add ? (
              <HeaderIconButton testID={`agent-add-${props.groupKey}`} label={t(K.plan.addItem)} onPress={props.add}>
                <Plus className="size-3.5" aria-hidden="true" />
              </HeaderIconButton>
            ) : null}
            {props.mirror ? <MirrorButton testID={`subagent-mirror-${props.groupKey}`} onPress={props.mirror} /> : null}
            {props.stop ? <StopButton testID={`subagent-abort-${props.groupKey}`} pending={props.stop.pending} onPress={props.stop.onPress} /> : null}
          </span>
        ) : null}
      </div>
      {props.inline}
      {props.open && expandable ? props.tree : null}
    </div>
  );
}

/** 头行里的图标钮（「+」与节头的纸飞机）：住在开合钮（role=button 的头行 / 摘要
 *  行）里面，点击与键盘都截停冒泡——不触发外层的开合。纯图标才配 title。 */
function HeaderIconButton(props: { testID: string; label: string; onPress: () => void; expanded?: boolean; children: ReactNode }) {
  return (
    <div
      role="button"
      tabIndex={0}
      data-testid={props.testID}
      aria-label={props.label}
      title={props.label}
      aria-expanded={props.expanded}
      onClick={(event) => {
        event.stopPropagation();
        props.onPress();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        onActivate(props.onPress)(event);
      }}
      className={ICON_ACTION}
    >
      {props.children}
    </div>
  );
}

/** 「追加待办」的内联编辑器（主 plan 与在飞 sub 共用）：多行文本，每行一条（title
 *  是单行字段——契约里存前把空白压成单个空格，所以一行一条不丢字）；Enter 换行，
 *  ⌘/Ctrl+Enter 或「添加」钮提交。轨道排布下骑在该 agent 的竖线上：虚线圆占着
 *  待办图标的位置、对齐框内第一行文字，像一条还没落盘的待办；框让开竖线、左缘对齐
 *  待办文字列。后面没有别的行时线止于这个圆（末行规则）。 */
function AddComposer(props: {
  track: boolean;
  /** 该 agent 的状态色类（竖线用） */
  tone: string;
  /** 轨道上它是最后一行：线段只画到虚线圆的圆心 */
  last: boolean;
  testIDs: { input: string; submit: string; cancel: string };
  value: string;
  onChange: (text: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const mod = isMacPlatform() ? "⌘" : "Ctrl+";
  const submit = () => {
    if (props.value.trim()) props.onSubmit();
  };
  return (
    <div
      className="relative flex items-start rounded-md"
      // 轨道排布：骑在该 agent 的竖线上；平铺排布：与待办行同一左内边距。右缘统一留 6
      style={{ marginLeft: props.track ? SPINE_X : 6, paddingRight: 6 }}
    >
      {props.track ? (
        props.last ? (
          <span
            aria-hidden="true"
            data-spine="end"
            className={cn("absolute top-0", props.tone)}
            style={{ left: -SPINE_W / 2, width: SPINE_W, height: ADD_CIRCLE_MID }}
          />
        ) : (
          <MainSpine tone={props.tone} />
        )
      ) : null}
      {props.track ? (
        <span
          aria-hidden="true"
          className="absolute z-10 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-dashed border-line bg-background"
          style={{ left: -TOGGLE_W / 2, top: ADD_CIRCLE_MID - TOGGLE_W / 2 }}
        />
      ) : null}
      {/* 框让开竖线 / 待办图标：左缘对齐待办文字列。框 = 文本区 + 底部动作行：动作行在
          流内，文本长到上限在框里滚也不会从钮底下穿过去；焦点环由框统一画 */}
      <div
        className="min-w-0 flex-1 rounded-lg border border-input bg-background shadow-xs has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/50"
        style={{ marginLeft: props.track ? TRACK_TEXT_X : FLAT_TEXT_X }}
      >
        <Textarea
          autoFocus
          rows={2}
          data-testid={props.testIDs.input}
          aria-label={t(K.plan.addItem)}
          placeholder={t(K.plan.addPlaceholder, { mod })}
          value={props.value}
          onChange={(event) => props.onChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            // Esc 收起（草稿留着，与「取消」同义）。输入法组合期间不拦
            if (event.key === "Escape" && !isComposing(event)) {
              event.preventDefault();
              event.stopPropagation();
              props.onCancel();
              return;
            }
            // 普通 Enter 换行（多行文本）；主修饰键 + Enter 才提交。输入法组合期间的
            // 回车是选字（isComposing；Safari 只给 keyCode 229）
            if (event.key !== "Enter" || isComposing(event) || !(event.metaKey || event.ctrlKey)) return;
            event.preventDefault();
            submit();
          }}
          className="min-h-12 max-h-40 resize-none overflow-y-auto rounded-lg border-0 bg-transparent px-3 pt-2 pb-1 text-xs leading-4 shadow-none focus-visible:ring-0 dark:bg-transparent"
        />
        <div className="flex items-center justify-end gap-1 px-2 pb-1.5">
          <Button variant="ghost" size="xs" data-testid={props.testIDs.cancel} onClick={props.onCancel}>
            {t(K.plan.cancel)}
          </Button>
          <Button size="xs" data-testid={props.testIDs.submit} disabled={!props.value.trim()} onClick={submit}>
            {t(K.plan.add)}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** 委派面板：代理、模型、思考档位三个选择器（4:5:3 分一行，极窄才折行）+ 多行
 *  委托事项。代理名单来自 loadout 的 subagents 面（没有投影——旧后端——退回手输
 *  名字）；模型与档位就是 composer 页脚那两个菜单（同一个 PickerMenu、同一份条目
 *  形状，只是触发钮换成 field 紧凑形），缺省「默认」（不覆盖：随代理定义与本对话
 *  配置），档位选项随所选模型走 SDK 实际支持档。 */
function DispatchPanel(props: { sessionId: string; busy?: boolean; onSubmit: () => void; onCancel: () => void }) {
  const draft = composerFor(props.sessionId);
  const agents = dispatchableAgents(props.sessionId);
  const mod = isMacPlatform() ? "⌘" : "Ctrl+";
  const agent = draft.dispatchAgent.trim();
  const task = draft.dispatchTask.trim();
  const model = draft.dispatchModel;
  const thinking = draft.dispatchThinking;
  const [modelOpen, setModelOpen] = useState(false);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const set = (patch: { agent?: string; task?: string; model?: string; thinking?: string }) =>
    setComposerDispatchDraft(props.sessionId, patch);
  const canSend = agent !== "" && task !== "" && !props.busy;
  const send = () => {
    if (canSend) props.onSubmit();
  };
  // 换了模型：已选档位它不支持就退回「默认」，不让 trigger 举着一个这个模型不认的
  // 档位。选中即合上（覆写是本地草稿，没有「等应答」一说）
  const pickModel = (nextModel: string) => {
    const next: { model: string; thinking?: string } = { model: nextModel };
    if (!effortAllowed(thinking, effortLevelsFor(props.sessionId, nextModel))) next.thinking = DEFAULT_OVERRIDE;
    set(next);
    setModelOpen(false);
  };
  // 「默认」组在前，其后是与 composer 模型菜单同一份条目（model-options）
  const modelGroupsPicker: PickerGroup[] = [
    {
      key: "default",
      items: [
        {
          value: DEFAULT_OVERRIDE,
          label: t(K.subagents.dispatchDefault),
          testID: "subagent-dispatch-model-default",
          checked: model === DEFAULT_OVERRIDE,
          onSelect: pickModel,
        },
      ],
    },
    ...modelPickerGroups(props.sessionId, {
      itemTestID: (item) => `subagent-dispatch-model-${item.provider}/${item.id}`,
      checked: (value) => model === value,
      onSelect: pickModel,
    }),
  ];
  const pickThinking = (value: string) => {
    set({ thinking: value });
    setThinkingOpen(false);
  };
  const thinkingGroups: PickerGroup[] = [
    {
      key: "default",
      items: [
        {
          value: DEFAULT_OVERRIDE,
          label: t(K.subagents.dispatchDefault),
          testID: "subagent-dispatch-thinking-default",
          checked: thinking === DEFAULT_OVERRIDE,
          onSelect: pickThinking,
        },
      ],
    },
    {
      key: "levels",
      items: effortLevelsFor(props.sessionId, model === DEFAULT_OVERRIDE ? "" : model).map((level) => ({
        value: level,
        label: level,
        testID: `subagent-dispatch-thinking-${level}`,
        checked: thinking === level,
        onSelect: pickThinking,
      })),
    },
  ];
  return (
    <div data-testid="subagent-dispatch" className="mb-1 mt-1 flex flex-col gap-1.5 rounded-lg border border-line bg-muted/40 p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {agents.length > 0 ? (
          <Select value={draft.dispatchAgent} onValueChange={(value) => set({ agent: String(value) })}>
            <SelectTrigger size="sm" data-testid="subagent-dispatch-agent" aria-label={t(K.subagents.dispatchAgent)} className="min-w-28 flex-[4] text-xs">
              <SelectValue>{draft.dispatchAgent || t(K.subagents.dispatchAgent)}</SelectValue>
            </SelectTrigger>
            <SelectContent className="text-xs">
              {agents.map((name) => (
                <SelectItem key={name} value={name} data-testid={`subagent-dispatch-agent-${name}`}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input
            data-testid="subagent-dispatch-agent"
            aria-label={t(K.subagents.dispatchAgent)}
            value={draft.dispatchAgent}
            placeholder={t(K.subagents.dispatchAgent)}
            onChange={(event) => set({ agent: event.currentTarget.value })}
            className="h-7 min-w-28 flex-[4] bg-background text-xs"
          />
        )}
        <PickerMenu
          open={modelOpen}
          onOpenChange={(next) => {
            setModelOpen(next);
            // 与 composer 同一条规矩：开菜单即拉目录（可复用不重拉）
            if (next) void loadSessionModels(props.sessionId);
          }}
          variant="field"
          trigger={
            <span className="min-w-0 truncate">
              {model === DEFAULT_OVERRIDE || model === "" ? t(K.subagents.dispatchDefault) : modelMenuLabel(props.sessionId, model)}
            </span>
          }
          triggerTestID="subagent-dispatch-model"
          triggerLabel={t(K.subagents.dispatchModel)}
          triggerClassName="min-w-32 flex-[5]"
          menuTestID="subagent-dispatch-model-menu"
          searchTestID="subagent-dispatch-model-search"
          searchPlaceholder={t(K.session.modelsSearch)}
          groups={modelGroupsPicker}
        />
        <PickerMenu
          open={thinkingOpen}
          onOpenChange={setThinkingOpen}
          variant="field"
          trigger={<span className="min-w-0 truncate">{thinking === DEFAULT_OVERRIDE || thinking === "" ? t(K.subagents.dispatchDefault) : thinking}</span>}
          triggerTestID="subagent-dispatch-thinking"
          triggerLabel={t(K.subagents.dispatchThinking)}
          triggerClassName="min-w-20 flex-[3]"
          menuTestID="subagent-dispatch-thinking-menu"
          searchable={false}
          groups={thinkingGroups}
        />
      </div>
      <Textarea
        autoFocus
        rows={3}
        data-testid="subagent-dispatch-task"
        aria-label={t(K.subagents.dispatchTask)}
        placeholder={t(K.subagents.dispatchTask, { mod })}
        value={draft.dispatchTask}
        onChange={(event) => set({ task: event.currentTarget.value })}
        onKeyDown={(event) => {
          // Esc 收起面板（与「取消」同义；选择浮层开着时焦点在弹层里，Esc 先归它）
          if (event.key === "Escape" && !isComposing(event)) {
            event.preventDefault();
            event.stopPropagation();
            props.onCancel();
            return;
          }
          if (event.key !== "Enter" || isComposing(event) || !(event.metaKey || event.ctrlKey)) return;
          event.preventDefault();
          send();
        }}
        className="min-h-19 max-h-48 resize-none overflow-y-auto bg-background text-xs leading-4"
      />
      <div className="flex items-center justify-end gap-1.5">
        <Button variant="ghost" size="xs" data-testid="subagent-dispatch-cancel" onClick={props.onCancel}>
          {t(K.plan.cancel)}
        </Button>
        <Button size="xs" data-testid="subagent-dispatch-send" disabled={!canSend} onClick={send}>
          <Send className="size-3" aria-hidden="true" />
          {t(K.subagents.dispatch)}
        </Button>
      </div>
    </div>
  );
}

/** ticker 的一帧：working Agent 的名 + 当前动作摘录 */
interface Frame {
  key: string;
  name: string;
  excerpt: string;
}

export function AgentPlanSection(props: {
  sessionId: string;
  open: boolean;
  onToggle: () => void;
  bodyMax?: number;
  openSheet?: OpenSheet;
}) {
  useReactive();
  const openSheet: OpenSheet = props.openSheet ?? ((captainId, runId, title) => void openSubagentSheet(captainId, runId, title));
  // 内联编辑器（追加待办 / 委派面板）的开合与草稿住 composer store：dock 恒挂载本节
  // （退场只是不画内容），节退场再进场、极矮视口 bar 区退场都不丢
  const inline: PlanInline | null = composerFor(props.sessionId).planInline;
  const addOpenFor = (group: string) => inline?.kind === "add" && inline.group === group;
  const record = (): SessionPlan | undefined => planFor(props.sessionId);
  const subRecord = () => subagentsFor(props.sessionId);
  const runs = () => subRecord()?.runs ?? [];
  const file = () => record()?.plan;
  const streaming = () => viewFor(props.sessionId)?.streaming === true;
  const shown = () => agentPlanSectionVisible(props.sessionId, props.open);

  // 主 Agent 有效状态：在飞（streaming 或计划有进行项）→running；全完成→settled；否则 queued
  const mainStatus = (): SubagentStatus => {
    const plan = file();
    const item = plan ? planCurrentItem(plan) : null;
    if (streaming() || item?.active === true) return "running";
    if (plan) {
      const prog = planProgress(plan);
      if (prog.total > 0 && prog.done === prog.total) return "settled";
    }
    return "queued";
  };
  const mainProg = () => {
    const plan = file();
    return plan ? planProgress(plan) : { done: 0, total: 0 };
  };
  const allDone = () => {
    const prog = mainProg();
    return prog.total > 0 && prog.done === prog.total;
  };

  // 分区：在飞（queued+running，startedAt 升序）在前、落定（其余四态，最新在前）在后
  const isActive = (run: SubagentRun) => run.status === "queued" || run.status === "running";
  const activeRuns = () => runs().filter(isActive).sort((a, b) => a.startedAt - b.startedAt);
  const finishedRuns = () =>
    runs().filter((run) => !isActive(run)).sort((a, b) => (b.settledAt ?? b.startedAt) - (a.settledAt ?? a.startedAt));
  const runningCount = () => runs().filter((run) => run.status === "running").length;
  // 双形态开关：有主 agent 以外的 agents 即 agents-plan_todos
  const multiAgent = () => runs().length > 0;
  // 「运行 n/m」chip 分子：主 Agent 按 mainStatus 计入（与 ticker 帧同一口径），名册全体计入分母
  const runningTotal = () => (mainStatus() === "running" ? 1 : 0) + runningCount();
  // ticker 帧序：主恒首（working 时），running sub 按 startedAt 升序；settled/queued 不播
  const frames = (): Frame[] => {
    const out: Frame[] = [];
    if (mainStatus() === "running") {
      const plan = file();
      out.push({ key: "main", name: MAIN_AGENT, excerpt: (plan ? planCurrentItem(plan)?.title : null) ?? "" });
    }
    for (const run of runs().filter((r) => r.status === "running").sort((a, b) => a.startedAt - b.startedAt)) {
      const cur = run.plan ? planCurrentItem(run.plan) : null;
      out.push({ key: run.runId, name: run.agent, excerpt: cur?.title ?? run.task });
    }
    return out;
  };

  // 播放相位：帧序键控的 signal——plan 内容更新（帧数不变）不重置相位。
  //
  // 单向循环：帧列后面接一帧第一帧的克隆，相位 0..n 走到 n（克隆到位）后，等
  // 过渡走完再无过渡地跳回 0（两个位置画面相同，跳回看不出来），下一拍继续往上。
  // 帧数不变时内容更新不动相位。
  const frameIndex = useSignal(0);
  /** 这一拍不走过渡（从克隆帧跳回第一帧本体） */
  const snapping = useSignal(false);
  const hovered = useSignal(false);
  const frameList = frames();
  const playing = frameList.length > 1 && !reducedMotion.value && !hovered.value;
  const framesLenRef = useRef(frameList.length);
  framesLenRef.current = frameList.length;
  // 帧列：多帧时末尾接第一帧的克隆
  const rows = frameList.length > 1 ? [...frameList, frameList[0]!] : frameList;
  // 帧数变了（在飞的 agent 增减）：相位落回第一帧，不留在已经不存在的位置
  useEffect(() => {
    if (frameIndex.value > framesLenRef.current) {
      snapping.value = true;
      frameIndex.value = 0;
    }
  }, [frameList.length]);
  useEffect(() => {
    if (!playing) return;
    let snapTimer: number | null = null;
    const timer = setInterval(() => {
      const n = framesLenRef.current;
      if (n <= 1) return;
      if (frameIndex.value >= n) {
        // 暂停打断了上一次的跳回（还停在克隆帧上）：先无过渡地回到第一帧
        snapping.value = true;
        frameIndex.value = 0;
        return;
      }
      if (snapping.value) {
        // 上一拍刚跳回：这一拍恢复过渡，从第一帧往上走
        snapping.value = false;
      }
      frameIndex.value += 1;
      if (frameIndex.value === n) {
        // 克隆帧到位：等过渡走完再无过渡地跳回第一帧本体
        snapTimer = window.setTimeout(() => {
          snapTimer = null;
          snapping.value = true;
          frameIndex.value = 0;
        }, TICKER_SLIDE_MS + 60);
      }
    }, TICKER_MS);
    return () => {
      clearInterval(timer);
      if (snapTimer !== null) window.clearTimeout(snapTimer);
    };
  }, [playing, frameIndex, snapping]);
  const idx = Math.min(frameIndex.value, rows.length - 1);

  // 运行时长活更：展开着且有 running sub 时每秒现读 now（状态行「42s」不冻结）
  const hasRunning = runningCount() > 0;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!props.open || !hasRunning) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [props.open, hasRunning]);

  // 组级开合：显式开合存 signal；缺省值按当前状态定——主组有计划项即开（与单 Agent
  // 形态「展开即见计划」一致），sub 在飞开、落定收（落定已收纳在「查看更多」后面）。
  // 节开合仍归 store 单值风琴。
  const groupOpen = useSignal<Record<string, boolean>>({});
  const showFinished = useSignal(false);
  const isGroupOpen = (key: string, fallback: boolean) => groupOpen.value[key] ?? fallback;
  const toggleGroup = (key: string, fallback: boolean) => {
    groupOpen.value = { ...groupOpen.value, [key]: !isGroupOpen(key, fallback) };
  };

  const failure = () => planErrorOf(props.sessionId);
  const sid = props.sessionId;

  // 追加待办：多行文本每行一条，逐条上桥；第一条失败即停（原因落各自的安静失败
  // 行），全部成功才清草稿、收编辑器
  const submitAdd = async (group: string, run?: { runId: string; execution?: string }) => {
    const lines = (composerFor(sid).planAddDrafts[group] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    for (const title of lines) {
      if (!(await writeTodo(sid, { kind: "add", title, origin: "user" }, run))) return;
    }
    if (lines.length === 0) return;
    setPlanAddDraft(sid, group, "");
    setPlanInline(sid, null);
  };
  // hasRows：编辑器之后**此刻**还有没有可见行（决定竖线止于虚线圆还是穿过去）。
  // 分组形态里树体只在组展开时画：组收着时编辑器就是组内末行，哪怕该组有计划
  // 项——所以调用处传的是组的 open（有计划项 ∧ 组此刻展开），不是「有无计划项」
  const addComposer = (
    group: string,
    run: { runId: string; execution?: string } | undefined,
    hasRows: boolean,
    status: SubagentStatus,
  ) => (
    <AddComposer
      track={multiAgent()}
      tone={STATUS_SPINE_TONE[status]}
      last={!hasRows}
      testIDs={{
        input: run ? `subplan-add-input-${run.runId}` : "plan-add-input",
        submit: run ? `subplan-add-${run.runId}` : "plan-add",
        cancel: run ? `subplan-add-cancel-${run.runId}` : "plan-add-cancel",
      }}
      value={composerFor(sid).planAddDrafts[group] ?? ""}
      onChange={(text) => setPlanAddDraft(sid, group, text)}
      onSubmit={() => void submitAdd(group, run)}
      onCancel={() => setPlanInline(sid, null)}
    />
  );
  // 「+」：开（或收）该组的追加编辑器，并把组展开——新条目落进视线。节收着时
  // 先展开节（与纸飞机同一句话）：平铺形态的「+」住在节头上，编辑器画在展开体
  // 里——不开节，点了就只是没反应
  const toggleAdd = (group: string) => {
    if (addOpenFor(group)) {
      setPlanInline(sid, null);
      return;
    }
    if (!props.open) props.onToggle();
    setPlanInline(sid, { kind: "add", group });
    groupOpen.value = { ...groupOpen.value, [group]: true };
  };
  // 纸飞机：节收着时先展开节，再开（或收）委派面板。名单里一个都没选过时先替
  // 用户选头一个——开面板 → 写事项 → 派发，两步
  const toggleDispatch = () => {
    const opening = inline?.kind !== "dispatch";
    if (!props.open) props.onToggle();
    setPlanInline(sid, opening ? { kind: "dispatch" } : null);
    if (opening && composerFor(sid).dispatchAgent.trim() === "") {
      const first = dispatchableAgents(sid)[0];
      if (first) setComposerDispatchDraft(sid, { agent: first });
    }
  };
  // 派发在途（发出到应答之间）：「派发」钮禁用——委托事项要等成功才清，靠它挡重复提交
  const dispatching = useSignal(false);
  const submitDispatch = () => {
    const draft = composerFor(sid);
    const task = draft.dispatchTask.trim();
    const agent = draft.dispatchAgent.trim();
    if (!agent || !task || dispatching.value) return;
    const model = overrideValue(draft.dispatchModel);
    const thinking = overrideValue(draft.dispatchThinking);
    // 档位草稿与所选模型脱节时不带（面板换模型时已会退回「默认」，这里兜底）
    const thinkingToSend = effortAllowed(thinking, effortLevelsFor(sid, model)) ? thinking : "";
    dispatching.value = true;
    void dispatchSubagentRun(sid, agent, task, { model, thinking: thinkingToSend }).then((ok) => {
      dispatching.value = false;
      // 成功才清委托事项、收面板；失败时面板与草稿都留着（原因在安静失败行），改一改可以再发
      if (!ok) return;
      setComposerDispatchDraft(sid, { task: "" });
      setPlanInline(sid, null);
    });
  };

  const planReady = record()?.enabled !== undefined;
  const hasPlanItems = !!file() && planHasItems(file()!);
  // 主组何时出：投影已到，且（多 Agent 态恒出，或单 Agent 态有计划项才出平铺）
  const mainShown = planReady && (multiAgent() || hasPlanItems);
  const groupsShown = mainShown || runs().length > 0;
  // 主组此刻展开：树体只在展开时画，追加编辑器之后有没有可见行看的也是它
  const mainGroupOpen = hasPlanItems && isGroupOpen("main", true);
  const bothEmpty = !hasPlanItems && runs().length === 0;
  const mainExcerpt = () => {
    const plan = file();
    return (plan ? planCurrentItem(plan)?.title : null) ?? "";
  };
  // 一个 run 组（在飞与已完成收纳区共用）：已交付（settled/collected）的 sub 不再
  // 展示它的 todos 与进度；其余可展开看自己的计划。
  const renderRunGroup = (run: SubagentRun) => {
    const hideTodos = subagentTodosHidden(run);
    const progress = !hideTodos && run.plan ? planProgress(run.plan) : { done: 0, total: 0 };
    const has = !hideTodos && !!run.plan && planHasItems(run.plan);
    const open = has && isGroupOpen(run.runId, isActive(run));
    const target = run.stopControl ? { runId: run.runId, execution: run.stopControl.execution } : { runId: run.runId };
    return (
      <AgentGroup
        key={run.runId}
        groupKey={run.runId}
        name={run.agent}
        excerpt={run.task}
        status={run.status}
        statusText={statusLabel(run.status)}
        elapsed={run.status === "running" ? formatDuration(now - run.startedAt) : undefined}
        progress={progress}
        tree={
          run.plan && has ? (
            <PlanRows
              plan={run.plan}
              track
              tone={STATUS_SPINE_TONE[run.status]}
              testID={`subplan-tree-${run.runId}`}
              itemTestID={(id) => `subplan-item-${run.runId}-${id}`}
              toggleTestID={(id) => `subplan-toggle-${run.runId}-${id}`}
              groupTestID={(id) => `subplan-group-${run.runId}-${id}`}
            />
          ) : undefined
        }
        // 落定的 run 没有 future：不给「+」
        inline={addOpenFor(run.runId) ? addComposer(run.runId, target, open, run.status) : null}
        add={isActive(run) ? () => toggleAdd(run.runId) : undefined}
        open={open}
        onToggle={() => toggleGroup(run.runId, isActive(run))}
        mirror={() => openSheet(run.captainId || sid, run.runId, run.task)}
        stop={
          run.stopControl
            ? {
                pending: abortInFlight(sid, run.runId, run.stopControl.execution),
                onPress: () => {
                  const stop = run.stopControl;
                  if (stop) void abortSubagentRun(sid, stop.runId, stop.execution);
                },
              }
            : undefined
        }
      />
    );
  };

  if (!shown()) return null;
  const active = activeRuns();
  const finished = finishedRuns();
  const mainStat = mainStatus();
  const mainTone = STATUS_SPINE_TONE[mainStat];
  return (
    <DockSection
      testID="agent-plan"
      summaryTestID="agent-plan-banner"
      summaryLabel={t(K.agentPlan.banner)}
      open={props.open}
      onToggle={props.onToggle}
      bodyMax={props.bodyMax}
      icon={
        frameList.length === 0 && allDone() ? (
          <span data-testid="agent-plan-done" className="flex-none">
            <Check className="size-[11px] text-success" aria-hidden="true" />
          </span>
        ) : (
          <BrailleSpinner active={frameList.length > 0} testID="agent-plan-spinner" />
        )
      }
      title={
        frameList.length > 0 ? (
          // 垂直 slide：固定行高 overflow hidden 容器 + 帧列 translateY；reduceMotion 与
          // 跳回第一帧的那一拍无过渡
          <div
            data-testid="agent-plan-ticker"
            className="min-w-0 flex-1 overflow-hidden"
            style={{ height: TICKER_H }}
            onPointerEnter={() => (hovered.value = true)}
            onPointerLeave={() => (hovered.value = false)}
          >
            <div
              data-testid="agent-plan-ticker-col"
              style={{
                transform: `translateY(${-idx * TICKER_H}px)`,
                transition: reducedMotion.value || snapping.value ? undefined : `transform ${TICKER_SLIDE_MS}ms ease`,
              }}
            >
              {rows.map((frame, rowIndex) => (
                <div
                  key={`${frame.key}:${rowIndex}`}
                  data-testid={rowIndex === frameList.length ? `agent-frame-${frame.key}-loop` : `agent-frame-${frame.key}`}
                  style={{ height: TICKER_H }}
                >
                  <span className="block truncate text-2xs text-muted-foreground" style={{ lineHeight: `${TICKER_H}px` }}>
                    <span className="font-semibold text-foreground">{frame.name}</span>
                    {frame.excerpt ? ` · ${frame.excerpt}` : ""}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <span data-testid="agent-plan-static" className="min-w-0 flex-1 truncate text-2xs text-muted-foreground">
            {allDone() ? t(K.plan.allDone, mainProg()) : mainExcerpt() || t(K.sheet.planTitle)}
          </span>
        )
      }
      actions={
        <span className="flex flex-none items-center gap-1.5">
          {record()?.enabled === false && hasPlanItems ? (
            <span data-testid="plan-banner-disabled" className="shrink-0 text-3xs text-faint">
              {t(K.plan.disabled)}
            </span>
          ) : null}
          {/* 标题统计：多 Agent 态两 chip「运行 n/m」「主任务 a/b」；单 Agent 态保留主 n/m 聚合 */}
          {multiAgent() ? (
            <>
              <span
                data-testid="agent-plan-run-chip"
                title={t(K.agentPlan.runStatLabel)}
                aria-label={t(K.agentPlan.runStatLabel)}
                className="flex-none whitespace-nowrap rounded-full border border-line bg-muted px-2 py-0.5 text-3xs leading-[14px] text-muted-foreground"
              >
                {t(K.agentPlan.runStat, { running: runningTotal(), total: runs().length + 1 })}
              </span>
              <span
                data-testid="agent-plan-main-chip"
                title={t(K.agentPlan.mainStatLabel)}
                aria-label={t(K.agentPlan.mainStatLabel)}
                className="flex-none whitespace-nowrap rounded-full border border-line bg-muted px-2 py-0.5 text-3xs leading-[14px] text-muted-foreground"
              >
                {t(K.agentPlan.mainStat, mainProg())}
              </span>
            </>
          ) : hasPlanItems ? (
            // 单 Agent 态没有 runs，聚合只剩主 n/m 一项；计划还空着不画「0/0」
            // ——空态的诚实是入口在场，不是假计数
            <span
              data-testid="agent-plan-agg"
              title={t(K.plan.aggLabel)}
              aria-label={t(K.plan.aggLabel)}
              className="shrink-0 text-3xs text-faint"
            >
              {`${mainProg().done}/${mainProg().total}`}
            </span>
          ) : null}
          {/* 平铺形态没有 agent 头行：主计划的「+」落在节头（多 Agent 态它在主组头行上） */}
          {planReady && !multiAgent() ? (
            <HeaderIconButton testID="plan-add-toggle" label={t(K.plan.addItem)} expanded={addOpenFor("main")} onPress={() => toggleAdd("main")}>
              <Plus className="size-3.5" aria-hidden="true" />
            </HeaderIconButton>
          ) : null}
          <HeaderIconButton
            testID="agent-dispatch-toggle"
            label={t(K.subagents.dispatchToggle)}
            expanded={inline?.kind === "dispatch"}
            onPress={toggleDispatch}
          >
            <Send className="size-3.5" aria-hidden="true" />
          </HeaderIconButton>
        </span>
      }
      body={
        <>
          {subRecord()?.error ? (
            <div data-testid="subagent-op-failed" className="px-3 pt-1.5 text-3xs text-faint">
              {t(K.subagents.opFailed, { reason: subRecord()?.error ?? "" })}
            </div>
          ) : null}
          {/* 委派面板紧挨节头的纸飞机（列表长时不必滚到节底去找它）；派发失败的原因
              行就在它上方 */}
          {inline?.kind === "dispatch" ? (
            <DispatchPanel sessionId={sid} busy={dispatching.value} onSubmit={submitDispatch} onCancel={() => setPlanInline(sid, null)} />
          ) : null}
          {/* 平铺形态的「追加待办」编辑器：计划还空着时也在（第一条待办就是从这加的） */}
          {planReady && !multiAgent() && addOpenFor("main") ? (
            <div className="pt-0.5 pb-1">{addComposer("main", undefined, hasPlanItems, mainStat)}</div>
          ) : null}
          {/* 空态能力守恒：节开着两清单全空 → 一句安静话（「+」与纸飞机仍在节头；
              追加编辑器开着时那句让位） */}
          {bothEmpty && !inline ? (
            <div data-testid="agent-plan-empty" className="flex items-center justify-center px-3 py-6">
              <span className="text-center text-2xs leading-[17px] text-muted-foreground">{failure() ?? t(K.agentPlan.empty)}</span>
            </div>
          ) : null}
          {/* 双形态：仅主 Agent → Plan todos（平铺无组头直达，追加编辑器与列表同列）；有其他
              agents → agents-plan_todos（按 Agent 分组：主恒首、在飞 sub 在上；已完成的
              sub 收纳到「查看更多」之后，二次展开才显示组行，组本身默认收起）。
              分隔线只在组与组之间（divide-y）——agent 与它自己的 todos 之间没有线 */}
          {groupsShown ? (
            <>
              <div data-testid="agent-groups" className="divide-y divide-line">
                {mainShown && !multiAgent() ? (
                  <div className="flex flex-col pb-1">
                    <PlanRows
                      plan={file() ?? { v: 1, todos: [], groups: [] }}
                      track={false}
                      tone={mainTone}
                      testID="plan-flat"
                      itemTestID={(id) => `plan-item-${id}`}
                      toggleTestID={(id) => `plan-toggle-${id}`}
                      groupTestID={(id) => `plan-group-${id}`}
                      edit={{ sessionId: sid }}
                    />
                  </div>
                ) : null}
                {mainShown && multiAgent() ? (
                  <AgentGroup
                    groupKey="main"
                    name={MAIN_AGENT}
                    excerpt={mainExcerpt()}
                    status={mainStat}
                    statusText={mainStatusLabel(mainStat)}
                    progress={mainProg()}
                    tree={
                      hasPlanItems ? (
                        <PlanRows
                          plan={file() ?? { v: 1, todos: [], groups: [] }}
                          track
                          tone={mainTone}
                          testID="agent-tree-main"
                          itemTestID={(id) => `plan-item-${id}`}
                          toggleTestID={(id) => `plan-toggle-${id}`}
                          groupTestID={(id) => `plan-group-${id}`}
                          edit={{ sessionId: sid }}
                        />
                      ) : undefined
                    }
                    inline={addOpenFor("main") ? addComposer("main", undefined, mainGroupOpen, mainStat) : null}
                    add={() => toggleAdd("main")}
                    open={mainGroupOpen}
                    onToggle={() => toggleGroup("main", true)}
                  />
                ) : null}
                {active.map(renderRunGroup)}
              </div>
              {finished.length > 0 ? (
                <div className="mt-0.5 flex flex-col">
                  <div
                    role="button"
                    tabIndex={0}
                    data-testid="agent-finished-toggle"
                    aria-expanded={showFinished.value}
                    aria-label={showFinished.value ? t(K.agentPlan.finishedHide) : t(K.agentPlan.finishedShow)}
                    onClick={() => (showFinished.value = !showFinished.value)}
                    onKeyDown={onActivate(() => (showFinished.value = !showFinished.value))}
                    className="flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-2xs text-muted-foreground transition-colors duration-100 hover:bg-hover hover:text-foreground active:opacity-70 focus-visible:bg-hover focus-visible:outline-none motion-reduce:transition-none"
                  >
                    <ChevronRight
                      className={cn(
                        "size-2.5 flex-none text-faint transition-transform duration-100 motion-reduce:transition-none",
                        showFinished.value && "rotate-90",
                      )}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {showFinished.value ? t(K.agentPlan.finishedHide) : t(K.agentPlan.finishedShow)}
                    </span>
                    <span
                      data-testid="agent-finished-count"
                      className="flex-none rounded-full border border-line bg-muted px-1.5 text-3xs leading-4 tabular-nums text-muted-foreground"
                    >
                      {finished.length}
                    </span>
                  </div>
                  {showFinished.value ? (
                    <div data-testid="agent-finished-groups" className="divide-y divide-line">
                      {finished.map(renderRunGroup)}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
          {failure() ? (
            <div data-testid="plan-op-failed" className="pb-1.5 text-3xs text-faint">
              {t(K.plan.opFailed, { reason: failure() ?? "" })}
            </div>
          ) : null}
        </>
      }
    />
  );
}

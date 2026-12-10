/**
 * 合并计划节（1207 issue_3 / 旧批 19，阶段 B；agents-plan_todos 双形态改造）：
 * plan bar × subagents bar 合并为 **按 Agent 分组的树形** plan 视图，一节替两节
 * （dock 预算两格回收一格）。
 *
 * 双形态（✔ 定稿）：仅主 Agent → 退化为 Plan todos——无组头，计划平铺直达；
 * 存在主 agent 以外的 agents → 升级为 agents-plan_todos——「Pi Agent」作为树根
 * 第一组、与子 agent 同构列出。树形挂接：agent 行 = 父节点（狐獴＋专属色名＋
 * 摘录＋chip＋进度＋↗/中止＋caret），todos 以竖线引导缩进一级挂其下（组标题/
 * 草稿 = 灰色微型行分区，不占交互位）。身份色：agent-colors.ts——7 基色轮转
 * ±6° 抖动、S 50–62%、明度走 --agent-fg-l 主题自适应；running 狐獴呼吸
 * （pulse 1.6s，reduceMotion 关停）。标题统计：多 Agent 态两 chip「运行 n/m」
 * 「主任务 a/b」取代旧聚合；单 Agent 态保留 n/m。todo 三态图标（done 绿底白勾/
 * in_progress 蓝点/pending 空心）沿用 PlanToggle/ReadOnlyToggle，本改造不动。
 * 展开默认（✔ 定稿）：多 Agent 态首次展开仅到 agents 级——组全收起，todos 须
 * 二次点开对应 agent。
 *
 * 折叠摘要 = ticker：spinner 任一 working 即转；标题区垂直 slide 播放 working
 * Agent（主恒首、running sub 按 startedAt 升序）的当前动作（名 bold＋当前项/任务
 * 摘录，单行省略），约 3s/帧循环；hover 暂停离开续播、点击开合不受影响；单
 * working 静态、无 working 静态摘要（全完成绿点态）；reduceMotion 不自动播。
 * 右侧聚合去文本化「n/m · ⠹k」。相位按帧序键控——plan 内容更新不重置播放相位。
 *
 * 展开体分组：主 Agent（「Pi Agent」literal）恒首，现有 plan 全部编辑能力内迁
 * （勾选重开/删除/promote/添加）；running sub 次（startedAt 升序）；settled sub
 * 最新在前。组开合 = 组级 local signal（节开合仍 store 单值风琴），组默认全收起。
 *
 * 组头与 run 行元素同构：狐獴 icon（状态映射＋agent 专属色，running 呼吸）＋
 * agent 名 bold（专属色）＋任务摘录（单行
 * 省略＋tooltip）＋settled verdict＋六态去文本化 chip（tooltip/aria 保留文案）＋
 * progress n/m（无 plan=0/0）＋↗ 镜像钮＋方点中止＋caret。窄宽先缩摘录。
 * 交互三分（§7）：组头主体/caret=组开合；↗=openSubagentSheet 开/聚焦只读镜像
 * 页签（同 run 单实例归宿主）；中止方点独立不冒泡。sub 组只读（勾选不可点，防
 * 跨会话误写）；无 plan 投影降级状态行「时长 · 摘录 ↗」。
 *
 * 底栏：添加输入（主 plan，+ 图标钮）＋「派发 ➤ 图标钮」展开派发形（现 subagents
 * 节派发形迁入）。退场谓词 = 两节并集；空态能力守恒（节开着清单全空仍保留）。
 * 数据是事件驱动投影（sessionPlans / sessionSubagents），不轮询。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSignal } from "@preact/signals-react";
import { If, Text, View, type StyleObject } from "../../../ui/nsh";
import { Input } from "../../../ui/input";
import { Dot, Glyph, reduceMotion } from "../../../ui/glyphs";
import { Mascot, mascotState } from "../../../ui/mascot";
import { AGENT_COLOR, agentColorStyle } from "./agent-colors";
import { token } from "../../../ui/tokens";
import { K, t } from "../../../ui/i18n";
import { useReactive } from "../../../ui/reactive";
import { openSubagentSheet } from "../../../bridge/shell";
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
  subagentsFor,
  viewFor,
  writeTodo,
  type SessionPlan,
} from "../../../store/sessions";
import { composerFor, setComposerDispatchDraft, setComposerPlanDraft } from "../../../store/composer";
import type { SubagentRun, SubagentStatus, Todo, TodoFile } from "@steer/pi-contracts";
import { Section } from "../section";

/** 主 Agent 组名：literal，免 i18n（§6 去文本化修订） */
const MAIN_AGENT = "Pi Agent";
/** Braille 点阵 spinner：TUI 的进度 glyph（与工具卡页脚同一个惯例） */
const BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
/** ticker 帧间隔（约 3s/帧，§5 目视定）与单帧行高（垂直 slide 的位移单位） */
const TICKER_MS = 3000;
const TICKER_H = 14;

/** 树形缩进（✔ 定稿竖线引导）：agent → todos 的挂接样式——左移＋左竖线＋右留白 */
const TREE_INDENT: StyleObject = { marginLeft: 14, paddingLeft: "var(--space-5)", borderLeft: `1px solid ${token("line")}` };

/** when 谓词（layers[] 契约，单一函数）：两节并集——plan 有条目 ∨ runs 非空 ∨
 * open。投影未到不画（enabled unknown / 名册缺席）；open 计入保能力守恒（节开着
 * 清单全空仍保留：空态一句话＋添加/派发两形可用）。 */
export function agentPlanSectionVisible(sessionId: string, open = false): boolean {
  const planRec = planFor(sessionId);
  const subRec = subagentsFor(sessionId);
  const planVisible = planRec !== undefined && planRec.enabled !== undefined && (planHasItems(planRec.plan) || open);
  const subVisible = subRec !== undefined && (subRec.runs.length > 0 || open);
  return planVisible || subVisible;
}

/** 开页签动作的注入口类型（照 subagents 现状）：默认外壳通道，组件测试递记录器 */
export type OpenSheet = (captainId: string, runId: string, title: string) => void;

/** 六态文案（i18n 词表键与状态名一一对应）：去文本化后仅存 tooltip/aria */
function statusLabel(status: SubagentStatus): string {
  switch (status) {
    case "queued":
      return t(K.subagents.queued);
    case "running":
      return t(K.subagents.running);
    case "settled":
      return t(K.subagents.settled);
    case "failed":
      return t(K.subagents.failed);
    case "aborted":
      return t(K.subagents.aborted);
    case "interrupted":
      return t(K.subagents.interrupted);
  }
}

/** Braille spinner：自己的帧（共享帧会被别处 interval 推着跳）；reduceMotion 停帧。
 * useReactive 必须有：本仓无 signals-react Babel transform，不调则 spin.value
 * 的读数归到最近祖先（AgentPlanSection）的订阅，帧跳变成整节子树重渲染。 */
function BrailleSpinner(props: { active: boolean; testID?: string }) {
  useReactive();
  const spin = useSignal(0);
  const still = reduceMotion();
  useEffect(() => {
    if (!props.active || still) return;
    const timer = setInterval(() => (spin.value = (spin.value + 1) % BRAILLE.length), 80);
    return () => clearInterval(timer);
  }, [props.active, still]);
  return (
    <Text
      testID={props.testID}
      class="text-ui-sm leading-[12px]"
      style={{ color: props.active ? token("brand") : token("faint"), flex: "none" }}
    >
      {props.active ? BRAILLE[spin.value] : "⠸"}
    </Text>
  );
}

/** 六态去文本化 chip：running=braille spinner(brand) / settled=绿勾 check(up) /
 * failed=红叉 close(destructive) / aborted·interrupted=⊘(warn) / queued=○(faint)。
 * 视觉去文本，tooltip＋aria-label 保留六态文案（a11y/SC 不回归）。 */
function StatusChip(props: { status: SubagentStatus; testID: string }) {
  const label = statusLabel(props.status);
  let icon: ReactNode;
  switch (props.status) {
    case "running":
      icon = <BrailleSpinner active />;
      break;
    case "settled":
      icon = <Glyph name="check" size={11} tint={token("up")} />;
      break;
    case "failed":
      icon = <Glyph name="close" size={11} tint={token("destructive")} />;
      break;
    case "aborted":
    case "interrupted":
      icon = <Text class="text-ui-sm leading-[12px]" style={{ color: token("warn") }}>{"⊘"}</Text>;
      break;
    case "queued":
      icon = <Text class="text-ui-sm leading-[12px]" style={{ color: token("faint") }}>{"○"}</Text>;
      break;
  }
  return (
    <View
      testID={props.testID}
      accessibilityLabel={label}
      tooltip={label}
      class="flex-none items-center justify-center"
      style={{ width: 14, height: 14 }}
    >
      {icon}
    </View>
  );
}

/** ↗ 镜像图标钮：开/聚焦只读镜像页签（同 run 单实例归宿主）；独立不冒泡 */
function MirrorButton(props: { testID: string; onPress: () => void }) {
  const label = t(K.subagents.openMirror);
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={label}
      tooltip={label}
      class="h-[18px] w-[18px] flex-none items-center justify-center rounded-(--radius-small) border border-line hover:bg-hover active:opacity-70"
      onPress={(event) => {
        event?.stopPropagation();
        props.onPress();
      }}
    >
      <Text class="text-ui-2xs leading-[10px] text-muted-foreground">{"↗"}</Text>
    </View>
  );
}

/** 方点中止控件：存在与可用性都来自后端 stopControl 能力位（Q45），在途禁用降级 */
function StopButton(props: { testID: string; pending: boolean; onPress: () => void }) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={t(K.subagents.abort)}
      tooltip={t(K.subagents.abort)}
      disabled={props.pending}
      class={
        "h-[18px] w-[18px] flex-none items-center justify-center rounded-(--radius-small) border border-line hover:bg-hover active:opacity-70" +
        (props.pending ? " opacity-40" : "")
      }
      onPress={(event) => {
        event?.stopPropagation();
        props.onPress();
      }}
    >
      <Glyph name="stop" size={8} tint={props.pending ? token("faint") : token("muted-foreground")} />
    </View>
  );
}

/** 运行时长（去文本化状态行用）：<60s 秒，否则分+秒；落定取 settledAt，在飞取 now */
function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
}

/** 勾选圆（主 plan 可编辑）：pending 空心、in_progress 蓝点、done 绿底白勾。
 * 勾是命令不是本地翻转——点击发 update op，等应答的计划回来重画。 */
function PlanToggle(props: { sessionId: string; todo: Todo }) {
  const done = props.todo.status === "done";
  return (
    <View
      role="button"
      testID={`plan-toggle-${props.todo.id}`}
      accessibilityLabel={t(done ? K.plan.reopen : K.plan.complete)}
      accessibilityState={{ checked: done }}
      class="h-[15px] w-[15px] shrink-0 items-center justify-center rounded-(--radius-full) border border-line hover:bg-hover active:opacity-70"
      style={{ backgroundColor: done ? token("up") : "transparent" }}
      onPress={() => void writeTodo(props.sessionId, { kind: "update", id: props.todo.id, status: done ? "pending" : "done" })}
    >
      <If when={done}>
        <Glyph name="check" size={9} tint={token("background")} />
      </If>
      <If when={props.todo.status === "in_progress"}>
        <Dot tint={token("info")} size={7} />
      </If>
    </View>
  );
}

/** 主 plan 一行：勾选圆、标题、来源轻量标记、promote（仅散件）、安静删除 */
function PlanItemRow(props: { sessionId: string; todo: Todo; onPromote?: () => void }) {
  const todo = props.todo;
  const done = todo.status === "done";
  return (
    <View testID={`plan-item-${todo.id}`} class="flex-row items-center gap-2 px-3 py-1" style={{ opacity: done ? 0.75 : 1 }}>
      <PlanToggle sessionId={props.sessionId} todo={todo} />
      <Text class={done ? "flex-1 text-ui-sm text-muted-foreground" : "flex-1 text-ui-sm text-foreground"} numberOfLines={2}>
        {todo.title}
      </Text>
      <If when={todo.origin === "user"}>
        <Text tooltip={t(K.plan.byYou)} class="text-ui-2xs text-faint">{t(K.plan.byYou)}</Text>
      </If>
      <If when={!!props.onPromote}>
        <View
          role="button"
          testID={`plan-promote-${todo.id}`}
          accessibilityLabel={t(K.plan.promote)}
          class="h-6 items-center justify-center rounded-(--radius-control) border border-line px-2 hover:bg-hover active:opacity-70"
          onPress={props.onPromote}
        >
          <Text class="text-ui-2xs-half text-muted-foreground">{t(K.plan.promote)}</Text>
        </View>
      </If>
      <View
        role="button"
        testID={`plan-remove-${todo.id}`}
        accessibilityLabel={t(K.plan.remove)}
        class="h-6 w-6 items-center justify-center rounded-(--radius-control) hover:bg-hover active:opacity-70"
        onPress={() => void writeTodo(props.sessionId, { kind: "remove", id: todo.id })}
      >
        <Glyph name="close" size={11} tint={token("faint")} />
      </View>
    </View>
  );
}

/** sub plan 只读勾选圆：呈现状态但不可点（防跨会话误写）——无 onPress/role */
function ReadOnlyToggle(props: { runId: string; todo: Todo }) {
  const done = props.todo.status === "done";
  return (
    <View
      testID={`subplan-toggle-${props.runId}-${props.todo.id}`}
      accessibilityLabel={t(done ? K.plan.reopen : K.plan.complete)}
      accessibilityState={{ checked: done }}
      class="h-[15px] w-[15px] shrink-0 items-center justify-center rounded-(--radius-full) border border-line"
      style={{ backgroundColor: done ? token("up") : "transparent" }}
    >
      <If when={done}>
        <Glyph name="check" size={9} tint={token("background")} />
      </If>
      <If when={props.todo.status === "in_progress"}>
        <Dot tint={token("info")} size={7} />
      </If>
    </View>
  );
}

/** sub plan 只读一行：勾选圆（不可点）、标题、来源标记；无 promote/remove */
function ReadOnlyItem(props: { runId: string; todo: Todo }) {
  const done = props.todo.status === "done";
  return (
    <View testID={`subplan-item-${props.runId}-${props.todo.id}`} class="flex-row items-center gap-2 px-3 py-1" style={{ opacity: done ? 0.75 : 1 }}>
      <ReadOnlyToggle runId={props.runId} todo={props.todo} />
      <Text class={done ? "flex-1 text-ui-sm text-muted-foreground" : "flex-1 text-ui-sm text-foreground"} numberOfLines={2}>
        {props.todo.title}
      </Text>
      <If when={props.todo.origin === "user"}>
        <Text tooltip={t(K.plan.byYou)} class="text-ui-2xs text-faint">{t(K.plan.byYou)}</Text>
      </If>
    </View>
  );
}

/** 无 plan 投影的降级状态行：「时长 · 摘录 ↗」（↗ 同开镜像）。名册无 per-run
 * 活动投影，摘录如实回退任务文本（落定行优先 verdict）——见最终报告开放项。 */
function NoPlanLine(props: { run: SubagentRun; now: number; openSheet: OpenSheet }) {
  const run = props.run;
  const end = run.settledAt ?? props.now;
  const duration = formatDuration(end - run.startedAt);
  const excerpt = run.status === "settled" ? (run.verdict ?? run.task) : run.task;
  return (
    <View testID={`subagent-noplan-${run.runId}`} class="flex-row items-center gap-1.5 px-3 py-1.5">
      <Text class="flex-none text-ui-xs text-faint">{duration}</Text>
      <Text class="text-ui-xs text-faint">{"·"}</Text>
      <Text class="min-w-0 flex-1 text-ui-xs text-muted-foreground" numberOfLines={1} tooltip={excerpt}>{excerpt}</Text>
      <MirrorButton
        testID={`subagent-noplan-mirror-${run.runId}`}
        onPress={() => props.openSheet(run.captainId || "", run.runId, run.task)}
      />
    </View>
  );
}

/** sub 组展开体（树形挂接）：竖线引导缩进容器；有 plan 投影画只读计划
 * （散件道＋组微型行），无投影降级状态行——都在缩进容器内 */
function SubPlanBody(props: { run: SubagentRun; now: number; openSheet: OpenSheet }) {
  const runId = props.run.runId;
  const plan = props.run.plan;
  const has = !!plan && planHasItems(plan);
  const loose = has ? plan!.todos : [];
  const groups = has ? plan!.groups : [];
  return (
    <View testID={`subplan-tree-${runId}`} class="flex-col pb-1.5" style={{ gap: "var(--space-1)", ...TREE_INDENT }}>
      <If when={!has}>
        <NoPlanLine run={props.run} now={props.now} openSheet={props.openSheet} />
      </If>
      <If when={loose.length > 0}>
        <Text class="px-3 pb-0.5 pt-1.5 text-ui-2xs-half text-faint">{t(K.plan.loose)}</Text>
        {loose.map((todo) => (
          <ReadOnlyItem key={todo.id} runId={runId} todo={todo} />
        ))}
      </If>
      {groups.map((group) => (
        <View key={group.id}>
          <MicroGroupRow testID={`subplan-group-${runId}-${group.id}`} title={group.title} status={planGroupStatus(group)} />
          {group.todos.map((todo) => (
            <ReadOnlyItem key={todo.id} runId={runId} todo={todo} />
          ))}
        </View>
      ))}
    </View>
  );
}

/** 组的微型行（树形分区，主/sub 共用）：状态点＋组标题＋组状态文案——灰色小字，
 * 不占交互位（原 border-b 组头行的紧凑化） */
function MicroGroupRow(props: { testID: string; title: string; status: "pending" | "active" | "done" }) {
  return (
    <View testID={props.testID} class="mt-1 flex-row items-center gap-1.5 px-3 pb-0.5 pt-1.5">
      <Dot tint={props.status === "done" ? token("up") : props.status === "active" ? token("info") : token("faint")} size={5} />
      <Text class="min-w-0 flex-1 text-ui-xs text-muted-foreground" numberOfLines={1} tooltip={props.title}>
        {props.title}
      </Text>
      <Text class="flex-none text-ui-2xs text-faint">
        {t(props.status === "done" ? K.plan.groupDone : props.status === "active" ? K.plan.groupActive : K.plan.groupPending)}
      </Text>
    </View>
  );
}

/** 主 Agent 计划体（双形态共用）：散件道＋组微型行＋全部编辑能力（勾选重开/
 * 删除/promote）。indented=true 包竖线引导缩进容器（agents-plan_todos 树形，
 * testID agent-tree-main）；false 平铺（Plan todos 形态，testID plan-flat）。 */
function MainPlanTodos(props: { sessionId: string; plan: TodoFile; indented: boolean }) {
  return (
    <View
      testID={props.indented ? "agent-tree-main" : "plan-flat"}
      class="flex-col pb-1.5"
      style={props.indented ? { gap: "var(--space-1)", ...TREE_INDENT } : { gap: "var(--space-1)" }}
    >
      <If when={props.plan.todos.length > 0}>
        <Text class="px-3 pb-0.5 pt-1.5 text-ui-2xs-half text-faint">{t(K.plan.loose)}</Text>
        {props.plan.todos.map((todo) => (
          <PlanItemRow
            key={todo.id}
            sessionId={props.sessionId}
            todo={todo}
            onPromote={() => void writeTodo(props.sessionId, { kind: "promote", id: todo.id })}
          />
        ))}
      </If>
      {props.plan.groups.map((group) => (
        <View key={group.id}>
          <MicroGroupRow testID={`plan-group-${group.id}`} title={group.title} status={planGroupStatus(group)} />
          {group.todos.map((todo) => (
            <PlanItemRow key={todo.id} sessionId={props.sessionId} todo={todo} />
          ))}
        </View>
      ))}
    </View>
  );
}

/** 组头（主/sub 同构）：狐獴（专属色＋running 呼吸）＋名 bold（专属色）＋摘录＋verdict＋chip＋progress＋↗＋中止＋caret。
 * 主体与 caret 都是组开合钮；↗/中止是兄弟钮（独立不冒泡）。窄宽先缩摘录。 */
function GroupHeader(props: {
  groupKey: string;
  /** 身份色索引（agent-colors.ts）：主 0、子按 startedAt 升序——狐獴与名的着色 */
  colorIndex: number;
  name: string;
  excerpt: string;
  verdict?: string;
  status: SubagentStatus;
  progress: { done: number; total: number };
  open: boolean;
  onToggle: () => void;
  mirror?: () => void;
  stop?: { pending: boolean; onPress: () => void };
}) {
  const noPlan = props.progress.total === 0;
  return (
    <View
      testID={`agent-group-${props.groupKey}`}
      class="flex-row items-center gap-2 border-b border-line px-3 pb-1 pt-2"
      style={agentColorStyle(props.colorIndex)}
    >
      {/* 主体 = 组开合钮（flex-1，摘录在其内先缩） */}
      <View
        role="button"
        testID={`agent-head-${props.groupKey}`}
        accessibilityLabel={`${props.name} · ${statusLabel(props.status)}`}
        accessibilityState={{ expanded: props.open }}
        class="min-w-0 flex-1 flex-row items-center gap-2 hover:bg-hover active:opacity-70"
        onPress={props.onToggle}
      >
        {/* 狐獴 = 身份节点：agent 专属色；running 呼吸（复用流式光标的 pulse
            keyframes，1.6s；reduceMotion 关停，wrapper 恒挂保持 testID 稳定） */}
        <View
          testID={`agent-pulse-${props.groupKey}`}
          class="flex-none"
          style={{ animation: props.status === "running" && !reduceMotion() ? "pulse 1600ms ease-in-out infinite" : undefined }}
        >
          <Mascot state={mascotState(props.status)} size={14} tint={AGENT_COLOR} />
        </View>
        <Text class="flex-none text-ui-sm font-semibold" style={{ color: AGENT_COLOR }}>{props.name}</Text>
        <Text class="min-w-0 flex-1 text-ui-xs text-muted-foreground" numberOfLines={1} tooltip={props.excerpt}>
          {props.excerpt}
        </Text>
        <If when={!!props.verdict && props.status === "settled"}>
          <Text testID={`agent-verdict-${props.groupKey}`} class="flex-none text-ui-2xs-half text-faint" numberOfLines={1}>
            {props.verdict}
          </Text>
        </If>
        <StatusChip status={props.status} testID={props.groupKey === "main" ? "agent-chip-main" : `subagent-chip-${props.groupKey}`} />
        <Text
          testID={`agent-prog-${props.groupKey}`}
          tooltip={noPlan ? t(K.subagents.noPlan) : undefined}
          class="flex-none text-ui-2xs text-faint"
        >
          {`${props.progress.done}/${props.progress.total}`}
        </Text>
      </View>
      {/* If 的 children 急切求值：stop/mirror 缺席时属性访问也要防御（不能抛） */}
      <If when={!!props.mirror}>
        <MirrorButton testID={`subagent-mirror-${props.groupKey}`} onPress={props.mirror ?? (() => {})} />
      </If>
      <If when={!!props.stop}>
        <StopButton
          testID={`subagent-abort-${props.groupKey}`}
          pending={props.stop?.pending ?? false}
          onPress={props.stop?.onPress ?? (() => {})}
        />
      </If>
      <View
        role="button"
        testID={`agent-caret-${props.groupKey}`}
        accessibilityLabel={t(K.agentPlan.toggleGroup)}
        accessibilityState={{ expanded: props.open }}
        class="flex-none items-center justify-center hover:bg-hover active:opacity-70"
        style={{ transform: props.open ? "rotate(90deg)" : "none" }}
        onPress={props.onToggle}
      >
        <Glyph name="caret-right" size={9} tint={token("faint")} />
      </View>
    </View>
  );
}

/** ticker 的一帧：working Agent 的名＋当前动作摘录 */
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
  const draft = composerFor(props.sessionId).planDraft;
  const agentDraft = composerFor(props.sessionId).dispatchAgent;
  const taskDraft = composerFor(props.sessionId).dispatchTask;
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
  // 双形态开关（✔ 定稿）：有主 agent 以外的 agents 即 agents-plan_todos
  const multiAgent = () => runs().length > 0;
  // 「运行 n/m」chip 分子：主 Agent 按 mainStatus 计入（与 ticker 帧同一口径），名册全体计入分母
  const runningTotal = () => (mainStatus() === "running" ? 1 : 0) + runningCount();
  // agent 身份色索引：主 0，子按 startedAt 升序 1..n（settled 同序，颜色稳定）。
  // 每渲染只排一次序（原实现每个 run 各排一次，O(n² log n)）
  const colorIndexByRun = new Map(
    [...runs()].sort((a, b) => a.startedAt - b.startedAt).map((run, i) => [run.runId, i + 1] as const),
  );
  const colorIndexOf = (runId: string): number => colorIndexByRun.get(runId) ?? 0;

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

  // 播放相位：帧序键控的 local signal——plan 内容更新（帧数不变）不重置相位
  const frameIndex = useSignal(0);
  const hovered = useSignal(false);
  // hover 暂停：ticker 容器条件挂载，用 callback ref + state 让监听随节点出现/消失
  // 重挂（nsh View 不透传 pointerenter/leave，原生挂监听；照 selection-comments 习语）
  const [tickerNode, setTickerNode] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!tickerNode) return;
    const enter = () => (hovered.value = true);
    const leave = () => (hovered.value = false);
    tickerNode.addEventListener("pointerenter", enter);
    tickerNode.addEventListener("pointerleave", leave);
    return () => {
      tickerNode.removeEventListener("pointerenter", enter);
      tickerNode.removeEventListener("pointerleave", leave);
    };
  }, [tickerNode, hovered]);
  const frameList = frames();
  const playing = frameList.length > 1 && !reduceMotion() && !hovered.value;
  const framesLenRef = useRef(frameList.length);
  framesLenRef.current = frameList.length;
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      frameIndex.value = (frameIndex.value + 1) % Math.max(1, framesLenRef.current);
    }, TICKER_MS);
    return () => clearInterval(timer);
  }, [playing, frameIndex]);
  const idx = frameList.length > 0 ? frameIndex.value % frameList.length : 0;

  // 运行时长活更：展开着且有 running sub 时每秒现读 now（状态行「42s」不冻结）
  const hasRunning = runningCount() > 0;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!props.open || !hasRunning) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [props.open, hasRunning]);

  // 组级开合 local signal：只存显式开合，缺省全收起（✔ 多 Agent 态首次展开仅到
  // agents 级，todos 二次点开对应 agent；节开合仍 store 单值风琴）
  const groupOpen = useSignal<Record<string, boolean>>({});
  const isOpen = (key: string, fallback: boolean) => groupOpen.value[key] ?? fallback;
  const toggleGroup = (key: string, fallback: boolean) => {
    groupOpen.value = { ...groupOpen.value, [key]: !isOpen(key, fallback) };
  };
  // 派发形展开（底栏 ➤）：local signal。随会话页组件实例存活——dock 在
  // showBars 期间恒挂载本节（退场只是不画内容），故节退场再进场不复位
  //（评审修正注释：原「卸载复位」与挂载模型不符）
  const dispatchOpen = useSignal(false);

  const failure = () => planErrorOf(props.sessionId);
  const submitDraft = () => {
    const title = draft.trim();
    if (!title) return;
    setComposerPlanDraft(props.sessionId, "");
    void writeTodo(props.sessionId, { kind: "add", title, origin: "user" });
  };
  const submitDispatch = () => {
    const agent = agentDraft.trim();
    const task = taskDraft.trim();
    if (!agent || !task) return;
    setComposerDispatchDraft(props.sessionId, { task: "" });
    void dispatchSubagentRun(props.sessionId, agent, task);
  };

  const planReady = record()?.enabled !== undefined;
  const hasPlanItems = !!file() && planHasItems(file()!);
  const bothEmpty = !hasPlanItems && runs().length === 0;
  const mainExcerpt = () => {
    const plan = file();
    return (plan ? planCurrentItem(plan)?.title : null) ?? "";
  };

  // If 的 children 急切求值：投影未到时全部防御读，不能抛
  return (
    <If when={shown()}>
      <Section
        testID="agent-plan"
        summaryTestID="agent-plan-banner"
        summaryLabel={t(K.agentPlan.banner)}
        open={props.open}
        onToggle={props.onToggle}
        bodyMax={props.bodyMax}
        icon={
          frameList.length === 0 && allDone() ? (
            <View testID="agent-plan-done" style={{ flex: "none" }}>
              <Glyph name="check" size={11} tint={token("up")} />
            </View>
          ) : (
            <BrailleSpinner active={frameList.length > 0} testID="agent-plan-spinner" />
          )
        }
        title={
          frameList.length > 0 ? (
            // 垂直 slide：固定行高 overflow hidden 容器 + 帧列 translateY；reduceMotion 无过渡
            <div
              ref={setTickerNode}
              data-testid="agent-plan-ticker"
              className="min-w-0 flex-1"
              style={{ height: TICKER_H, overflow: "hidden" }}
            >
              <div
                data-testid="agent-plan-ticker-col"
                style={{
                  transform: `translateY(${-idx * TICKER_H}px)`,
                  transition: reduceMotion() ? undefined : "transform 200ms ease",
                }}
              >
                {frameList.map((frame) => (
                  <div key={frame.key} data-testid={`agent-frame-${frame.key}`} style={{ height: TICKER_H }}>
                    <Text class="text-ui-xs text-muted-foreground" numberOfLines={1} style={{ lineHeight: `${TICKER_H}px` }}>
                      <Text style={{ fontWeight: 600, color: token("foreground") }}>{frame.name}</Text>
                      {frame.excerpt ? ` · ${frame.excerpt}` : ""}
                    </Text>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <Text testID="agent-plan-static" class="min-w-0 flex-1 text-ui-xs text-muted-foreground" numberOfLines={1}>
              {allDone() ? t(K.plan.allDone, mainProg()) : (mainExcerpt() || t(K.sheet.planTitle))}
            </Text>
          )
        }
        actions={
          <View class="flex-none flex-row items-center gap-1.5">
            <If when={record()?.enabled === false && hasPlanItems}>
              <Text testID="plan-banner-disabled" class="text-ui-2xs-half text-faint" style={{ flex: "none" }}>
                {t(K.plan.disabled)}
              </Text>
            </If>
            {/* 标题统计（✔ 定稿）：多 Agent 态两 chip「运行 n/m」「主任务 a/b」取代旧
                聚合「n/m · ⠹k」；单 Agent 态保留主 n/m 聚合 */}
            <If when={multiAgent()}>
              <View
                testID="agent-plan-run-chip"
                tooltip={t(K.agentPlan.runStatLabel)}
                accessibilityLabel={t(K.agentPlan.runStatLabel)}
                class="flex-none items-center rounded-(--radius-full) border border-line bg-muted px-2 py-0.5"
                style={{ whiteSpace: "nowrap" }}
              >
                <Text class="text-ui-2xs leading-[14px] text-muted-foreground">
                  {t(K.agentPlan.runStat, { running: runningTotal(), total: runs().length + 1 })}
                </Text>
              </View>
              <View
                testID="agent-plan-main-chip"
                tooltip={t(K.agentPlan.mainStatLabel)}
                accessibilityLabel={t(K.agentPlan.mainStatLabel)}
                class="flex-none items-center rounded-(--radius-full) border border-line bg-muted px-2 py-0.5"
                style={{ whiteSpace: "nowrap" }}
              >
                <Text class="text-ui-2xs leading-[14px] text-muted-foreground">
                  {t(K.agentPlan.mainStat, mainProg())}
                </Text>
              </View>
            </If>
            <If when={!multiAgent()}>
              {/* 单 Agent 态没有 runs，聚合只剩主 n/m 一项——单件直达，不留空 wrapper */}
              <Text
                testID="agent-plan-agg"
                tooltip={t(K.plan.aggLabel)}
                accessibilityLabel={t(K.plan.aggLabel)}
                class="flex-none text-ui-2xs text-faint"
              >
                {`${mainProg().done}/${mainProg().total}`}
              </Text>
            </If>
          </View>
        }
        body={
          <>
            <If when={!!subRecord()?.error}>
              <Text testID="subagent-op-failed" class="px-3 pt-1.5 text-ui-2xs-half text-faint">
                {t(K.subagents.opFailed, { reason: subRecord()?.error ?? "" })}
              </Text>
            </If>
            {/* 空态能力守恒：节开着两清单全空 → 一句安静话（添加/派发形仍在底栏） */}
            <If when={bothEmpty}>
              <View testID="agent-plan-empty" class="items-center justify-center px-3 py-6">
                <Text class="text-center text-ui-xs-half leading-[17px] text-muted-foreground">
                  {failure() ?? t(K.agentPlan.empty)}
                </Text>
              </View>
            </If>
            {/* 双形态（✔ 定稿）：仅主 Agent → Plan todos（平铺无组头）；有其他
                agents → agents-plan_todos（「Pi Agent」树根第一组、todos 二次展开） */}
            <If when={planReady && (multiAgent() || hasPlanItems)}>
              <View class="flex-col">
                <If when={multiAgent()}>
                  <GroupHeader
                    groupKey="main"
                    colorIndex={0}
                    name={MAIN_AGENT}
                    excerpt={mainExcerpt()}
                    status={mainStatus()}
                    progress={mainProg()}
                    open={isOpen("main", false)}
                    onToggle={() => toggleGroup("main", false)}
                  />
                </If>
                <If when={(!multiAgent() || isOpen("main", false)) && hasPlanItems}>
                  <MainPlanTodos
                    sessionId={props.sessionId}
                    plan={file() ?? { v: 1, todos: [], groups: [] }}
                    indented={multiAgent()}
                  />
                </If>
                <If when={!!failure()}>
                  <Text testID="plan-op-failed" class="px-3 pb-1.5 text-ui-2xs-half text-faint">
                    {t(K.plan.opFailed, { reason: failure() ?? "" })}
                  </Text>
                </If>
              </View>
            </If>
            {/* running sub 组（queued+running，startedAt 升序；✔ 默认收起，todos 二次展开） */}
            {activeRuns().map((run) => (
              <View key={run.runId} class="flex-col">
                <GroupHeader
                  groupKey={run.runId}
                  colorIndex={colorIndexOf(run.runId)}
                  name={run.agent}
                  excerpt={run.task}
                  status={run.status}
                  progress={run.plan ? planProgress(run.plan) : { done: 0, total: 0 }}
                  open={isOpen(run.runId, false)}
                  onToggle={() => toggleGroup(run.runId, false)}
                  mirror={() => openSheet(run.captainId || props.sessionId, run.runId, run.task)}
                  stop={
                    run.stopControl
                      ? {
                          pending: abortInFlight(props.sessionId, run.runId, run.stopControl.execution),
                          onPress: () => {
                            const stop = run.stopControl;
                            if (stop) void abortSubagentRun(props.sessionId, stop.runId, stop.execution);
                          },
                        }
                      : undefined
                  }
                />
                <If when={isOpen(run.runId, false)}>
                  <SubPlanBody run={run} now={now} openSheet={openSheet} />
                </If>
              </View>
            ))}
            {/* settled sub 组（最新在前，默认收起） */}
            {finishedRuns().map((run) => (
              <View key={run.runId} class="flex-col">
                <GroupHeader
                  groupKey={run.runId}
                  colorIndex={colorIndexOf(run.runId)}
                  name={run.agent}
                  excerpt={run.task}
                  verdict={run.verdict}
                  status={run.status}
                  progress={run.plan ? planProgress(run.plan) : { done: 0, total: 0 }}
                  open={isOpen(run.runId, false)}
                  onToggle={() => toggleGroup(run.runId, false)}
                  mirror={() => openSheet(run.captainId || props.sessionId, run.runId, run.task)}
                />
                <If when={isOpen(run.runId, false)}>
                  <SubPlanBody run={run} now={now} openSheet={openSheet} />
                </If>
              </View>
            ))}
          </>
        }
        footer={
          <View class="flex-col gap-2" style={{ flex: 1, minWidth: 0 }}>
            {/* 添加行：回车或 + 钮都提交（origin user）；➤ 展开派发形 */}
            <View class="flex-row items-center gap-2">
              <View style={{ flex: 1, minWidth: 0 }}>
                <Input
                  testID="plan-add-input"
                  value={draft}
                  onChange={({ value }) => setComposerPlanDraft(props.sessionId, value)}
                  onSubmit={({ text }) => {
                    setComposerPlanDraft(props.sessionId, text);
                    submitDraft();
                  }}
                  submitBehavior="submit"
                  placeholder={t(K.plan.addPlaceholder)}
                  style={{
                    minHeight: 30,
                    paddingHorizontal: "var(--space-4)",
                    paddingVertical: "var(--space-2)",
                    fontSize: "var(--text-ui-sm)",
                    color: token("foreground"),
                    placeholderColor: token("faint"),
                    caretColor: token("primary"),
                    borderWidth: 1,
                    borderColor: token("border"),
                    borderRadius: "var(--radius-control)",
                    backgroundColor: token("background"),
                  }}
                />
              </View>
              <View
                role="button"
                testID="plan-add"
                accessibilityLabel={t(K.plan.addItem)}
                tooltip={t(K.plan.addItem)}
                class="h-7 w-7 flex-none items-center justify-center rounded-(--radius-control) border border-line hover:bg-hover active:opacity-70"
                onPress={submitDraft}
              >
                <Glyph name="plus" size={13} tint={token("foreground")} />
              </View>
              <View
                role="button"
                testID="agent-dispatch-toggle"
                accessibilityLabel={t(K.subagents.dispatchToggle)}
                tooltip={t(K.subagents.dispatchToggle)}
                accessibilityState={{ expanded: dispatchOpen.value }}
                class="h-7 w-7 flex-none items-center justify-center rounded-(--radius-control) border border-line hover:bg-hover active:opacity-70"
                onPress={() => (dispatchOpen.value = !dispatchOpen.value)}
              >
                <Text class="text-ui-sm leading-[12px] text-foreground">{"➤"}</Text>
              </View>
            </View>
            {/* 派发形（现 subagents 节派发形迁入）：➤ 展开后才在 */}
            <If when={dispatchOpen.value}>
              <View class="flex-row items-center gap-2">
                <View style={{ width: 128, flex: "none" }}>
                  <Input
                    testID="subagent-dispatch-agent"
                    value={agentDraft}
                    onChange={({ value }) => setComposerDispatchDraft(props.sessionId, { agent: value })}
                    placeholder={t(K.subagents.dispatchAgent)}
                    style={{
                      minHeight: 30,
                      paddingHorizontal: "var(--space-4)",
                      paddingVertical: "var(--space-2)",
                      fontSize: "var(--text-ui-sm)",
                      color: token("foreground"),
                      placeholderColor: token("faint"),
                      caretColor: token("primary"),
                      borderWidth: 1,
                      borderColor: token("border"),
                      borderRadius: "var(--radius-control)",
                      backgroundColor: token("background"),
                    }}
                  />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Input
                    testID="subagent-dispatch-task"
                    value={taskDraft}
                    onChange={({ value }) => setComposerDispatchDraft(props.sessionId, { task: value })}
                    onSubmit={({ text }) => {
                      setComposerDispatchDraft(props.sessionId, { task: text });
                      submitDispatch();
                    }}
                    submitBehavior="submit"
                    placeholder={t(K.subagents.dispatchTask)}
                    style={{
                      minHeight: 30,
                      paddingHorizontal: "var(--space-4)",
                      paddingVertical: "var(--space-2)",
                      fontSize: "var(--text-ui-sm)",
                      color: token("foreground"),
                      placeholderColor: token("faint"),
                      caretColor: token("primary"),
                      borderWidth: 1,
                      borderColor: token("border"),
                      borderRadius: "var(--radius-control)",
                      backgroundColor: token("background"),
                    }}
                  />
                </View>
                <View
                  role="button"
                  testID="subagent-dispatch-send"
                  accessibilityLabel={t(K.subagents.dispatch)}
                  tooltip={t(K.subagents.dispatch)}
                  class="h-7 flex-none items-center justify-center rounded-(--radius-control) border border-line px-3 hover:bg-hover active:opacity-70"
                  onPress={submitDispatch}
                >
                  <Glyph name="send" size={12} tint={token("foreground")} />
                </View>
              </View>
            </If>
          </View>
        }
      />
    </If>
  );
}

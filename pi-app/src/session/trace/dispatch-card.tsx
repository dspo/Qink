/**
 * dispatch 工具行（trace 泳道的派发卡）：模型经 dispatch 工具派发/续派/注入/
 * 停止子代理，转录里不再是一整行 JSON 扳手行，而是一张自带状态的单行卡——
 *
 *   [狐獴] 已派发 scout · 检查 src 下所有 clamp 调用点…        运行中  [↗]
 *
 * 行首动词按「动作 × 阶段」（正在派发/已派发/派发失败…，进行中带 shimmer、失败
 * destructive）；名字是 agent 名（font-semibold，身份色与计划节名册同一套映射，
 * 同一个子代理两处同色；还没关联到运行时显示 runId，次要色）；摘录是 task 的
 * 首个非空行（失败时让位给失败原因）；行尾是名册六态的状态文字（statusLabel/
 * STATUS_TONE 与名册同源，「正在…」阶段没有）；↗ 开只读镜像页签，放在触发条
 * 外面——它不是开合的一部分。没有 footer（状态已在行上），没有右侧尖角（触发条
 * 的 hover 转前景色就是可展开的暗示）。
 *
 * 阶段推导（dispatchViewOf，纯函数、单测钉死）：details.run.runId → rawInput.runId
 * → spawn/resume 按 agent+task 完全相等取 startedAt 最新，三级关联到名册；关联到
 * 即 dispatched（wait=true 时工具调用还 in_progress，但 zu.dispatch 条目已让名册
 * 出现这条运行——行上就该是「已派发 · 运行中」）；失败行按 entry.status 判。
 * details 是模型可控数据：只读、验形状（runId 必须是非空 string），不插 HTML、
 * 不 eval（tool-cards.ts 文件头的纪律）。
 *
 * 开合位照 tool-row 的模块 signal 表（按 toolCallId；虚拟化列表会回收行，状态
 * 不活在行里）；拖选文本不触发开合（CompactTool 同款 handleOpenChange）。默认
 * 收拢。展开正文：任务全文（自然语言，Geist Sans、pre-wrap）、运行事实一行
 * （runId · 状态 · execution，等宽）、结果泳道（output 非空时，CodeBlock 同度）。
 */
import { signal } from "@preact/signals-react";
import { useRef, type ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { cn } from "cn";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { Mascot, mascotState } from "@/ui/mascot";
import { reducedMotion } from "@/ui/motion";
import { AGENT_COLOR, agentColorStyle, subagentColorIndexOf } from "@/session/composer/bars/agent-colors";
import { STATUS_TONE, statusLabel } from "@/session/plan/subagent-status";
import { subagentsFor } from "@/store/sessions";
import { openSubagentSheet } from "@/bridge/shell";
import { registerToolCard, type ToolCardProps } from "@/session/tool-cards";
import { CodeBlock, CodeBlockContent } from "@/components/ui/code-block";
import { TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger } from "@/components/ui/trace";
import type { SubagentRun } from "@steer/pi-contracts";
import type { ToolEntry } from "@/store/transcript";

// ── 阶段推导（纯函数）────────────────────────────────────────────────────

export type DispatchAction = "spawn" | "resume" | "inject" | "abort";
export type DispatchPhase = "dispatching" | "dispatched" | "failed";

export interface DispatchView {
  action: DispatchAction;
  phase: DispatchPhase;
  /** 关联到的名册运行（名册投影已验过形状）；未关联或名册未到时缺席 */
  run?: SubagentRun;
  /** 行上的名字：agent 名；还没关联到运行、只知 runId 时是 runId（次要色） */
  display: string;
  /** 名字是不是 runId（abort/inject 在名册未到时的形态） */
  displayIsRunId: boolean;
  /** 任务全文（rawInput.task 优先，关联运行的兜底）；inject/abort 没有 */
  task: string;
  /** 失败原因（output 首个非空行）；仅 phase = failed */
  reason?: string;
}

const ACTIONS: readonly DispatchAction[] = ["spawn", "resume", "inject", "abort"];

/** details.run.runId 的形状验证：details 与 run 都是对象、runId 是非空 string 才采信 */
function runIdOfDetails(entry: Pick<ToolEntry, "meta">): string | undefined {
  const details = entry.meta?.details;
  if (!details || typeof details !== "object") return undefined;
  const run = (details as Record<string, unknown>).run;
  if (!run || typeof run !== "object") return undefined;
  const runId = (run as Record<string, unknown>).runId;
  return typeof runId === "string" && runId ? runId : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 首个非空行（去两端空白）；没有非空行返回空串 */
function firstLine(text: string): string {
  return (text.split("\n").find((line) => line.trim().length > 0) ?? "").trim();
}

/**
 * 一条 dispatch 工具调用 → 卡上该画什么的视图。关联规则的优先级：
 * ① meta.details.run.runId（结果已到）→ 名册按 runId 找；
 * ② rawInput.runId（resume/inject/abort）→ 名册按 runId 找；
 * ③ spawn/resume 且名册里有 agent 与 task 完全相等的运行 → startedAt 最新的一条
 *    （覆盖 wait=true：工具调用还 in_progress，名册已经先到了）。
 * entry.status === "failed" 恒为 failed（reason = output 首行）；有关联运行恒为
 * dispatched（无论调用是否结束）；否则在飞是 dispatching、已 completed 又关联不到
 * （名册未到/旧会话）也是 dispatched（无状态文字、无 ↗，摘要照常）。
 */
export function dispatchViewOf(
  entry: Pick<ToolEntry, "status" | "rawInput" | "output" | "meta">,
  runs: readonly SubagentRun[],
): DispatchView {
  const raw = isRecord(entry.rawInput) ? entry.rawInput : {};
  const action: DispatchAction =
    ACTIONS.includes(raw.action as DispatchAction) ? (raw.action as DispatchAction)
    : typeof raw.runId === "string" && raw.runId ? "resume"
    : "spawn";
  const agent = typeof raw.agent === "string" && raw.agent ? raw.agent : undefined;
  const task = typeof raw.task === "string" && raw.task ? raw.task : undefined;
  const rawRunId = typeof raw.runId === "string" && raw.runId ? raw.runId : undefined;

  const byDetails = () => runs.find((candidate) => candidate.runId === runIdOfDetails(entry));
  const byRawId = () => (rawRunId ? runs.find((candidate) => candidate.runId === rawRunId) : undefined);
  const byAgentTask = () => {
    if ((action !== "spawn" && action !== "resume") || !agent || !task) return undefined;
    let best: SubagentRun | undefined;
    for (const candidate of runs) {
      if (candidate.agent !== agent || candidate.task !== task) continue;
      if (best === undefined || candidate.startedAt >= best.startedAt) best = candidate;
    }
    return best;
  };
  const run = byDetails() ?? byRawId() ?? byAgentTask();

  if (entry.status === "failed") {
    return { action, phase: "failed", ...(run ? { run } : {}), ...nameOf(run, agent, rawRunId), task: task ?? "", reason: firstLine(entry.output ?? "") };
  }
  if (run) {
    return { action, phase: "dispatched", run, ...nameOf(run, agent, rawRunId), task: task ?? run.task };
  }
  const inFlight = entry.status === "pending" || entry.status === "in_progress";
  return { action, phase: inFlight ? "dispatching" : "dispatched", ...nameOf(run, agent, rawRunId), task: task ?? "" };
}

/** 行上的名字：关联运行用它的 agent 名；否则 rawInput.agent；再否则 runId（次要色） */
function nameOf(
  run: SubagentRun | undefined,
  agent: string | undefined,
  rawRunId: string | undefined,
): Pick<DispatchView, "display" | "displayIsRunId"> {
  if (run) return { display: run.agent, displayIsRunId: false };
  if (agent) return { display: agent, displayIsRunId: false };
  if (rawRunId) return { display: rawRunId, displayIsRunId: true };
  return { display: "", displayIsRunId: false };
}

/** 动词：动作 × 阶段的 i18n 键（词表见 locales；「正在…」只属于 dispatching） */
const VERB_KEYS: Record<DispatchAction, Record<DispatchPhase, string>> = {
  spawn: { dispatching: K.traceDispatch.spawnDispatching, dispatched: K.traceDispatch.spawnDispatched, failed: K.traceDispatch.spawnFailed },
  resume: { dispatching: K.traceDispatch.resumeDispatching, dispatched: K.traceDispatch.resumeDispatched, failed: K.traceDispatch.resumeFailed },
  inject: { dispatching: K.traceDispatch.injectDispatching, dispatched: K.traceDispatch.injectDispatched, failed: K.traceDispatch.injectFailed },
  abort: { dispatching: K.traceDispatch.abortDispatching, dispatched: K.traceDispatch.abortDispatched, failed: K.traceDispatch.abortFailed },
};

// ── 开合位（模块表，照 tool-row 同款约定）────────────────────────────────

/** 每个 toolCallId 一个开合位：状态活在模块表里，不活在会被窗口化回收的行里 */
const expanded = signal<Record<string, boolean>>({});

function isOpen(id: string): boolean {
  return expanded.value[id] ?? false;
}

function setOpen(id: string, next: boolean): void {
  expanded.value = { ...expanded.value, [id]: next };
}

/** 测试复位：模块表跨用例共享 */
export function resetDispatchExpansion(): void {
  expanded.value = {};
}

// ── 开页签动作的注入口（照 plan-section / subagent-results 现状）：默认外壳
//    通道，组件测试递记录器 ────────────────────────────────────────────────

export type OpenSheet = (captainId: string, runId: string, title: string) => void;

const defaultOpenSheet: OpenSheet = (captainId, runId, title) => void openSubagentSheet(captainId, runId, title);
let openSheet: OpenSheet = defaultOpenSheet;

/** 测试注入口：替换开页签动作（bun 同进程并行跑文件、共享全局 window，组件测试
 *  不能依赖全局通道的现场）；传 undefined 恢复默认外壳通道 */
export function setDispatchOpenSheet(fn: OpenSheet | undefined): void {
  openSheet = fn ?? defaultOpenSheet;
}

// ── 卡体 ─────────────────────────────────────────────────────────────────

/** 吉祥物边长：与计划节名册头行同款（plan-section 的 MASCOT_W） */
const MASCOT_W = 16;

/** 展开正文与正文标签同度的等宽小字 */
const FACTS = "font-mono text-2xs leading-4 text-faint";

/** 行上的图标动作钮（↗ 镜像）：名册 MirrorButton 同款的无框幽灵形 */
const ICON_ACTION =
  "flex h-5 w-5 flex-none cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground active:opacity-70 focus-visible:bg-hover focus-visible:outline-none motion-reduce:transition-none";

/** 行内的 role=button 键道（Tab 停驻由 tabIndex 承担；Enter/Space 触发） */
function onActivate(onPress: () => void) {
  return (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onPress();
  };
}

/**
 * 一张 dispatch 卡。触发条自身的 hover 转前景色就是可展开的暗示，没有右侧尖角
 * （TraceCollapsibleTrigger 与工具行、思考行同一个组件）。
 */
export function DispatchCard(props: ToolCardProps): ReactNode {
  useReactive();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const runs = () => subagentsFor(props.sessionId)?.runs ?? [];
  const view = () => dispatchViewOf({ status: props.status, rawInput: props.rawInput, output: props.output ?? "", meta: { details: props.details } }, runs());
  const run = () => view().run;
  // 身份色索引与名册同一份映射（找不到回 0）：只有关联到运行才真的用色
  const colorIndex = () => (run() ? subagentColorIndexOf(runs(), run()!.runId) : 0);
  const verb = () => t(VERB_KEYS[view().action][view().phase]);
  const excerpt = () => (view().phase === "failed" ? view().reason ?? "" : firstLine(view().task));
  // 行尾状态文字：该运行的名册六态（「正在…」阶段没有；没关联到也没有）
  const status = () => (run() && view().phase !== "dispatching" ? statusLabel(run()!.status) : "");
  const open = () => isOpen(props.entryId ?? "dispatch");
  // 拖选文本不触发开合：选区落在本行内时点击不算（CompactTool 同款交互）
  const handleOpenChange = (next: boolean) => {
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed && rootRef.current?.contains(selection.anchorNode)) return;
    setOpen(props.entryId ?? "dispatch", next);
  };
  const openMirror = () => {
    const target = run();
    if (!target) return;
    openSheet(target.captainId || props.sessionId || "", target.runId, target.task);
  };
  // 读屏的触发条形状：动词 名字 · 任务首行 · 状态文字（动词与名字同词组，空格连接）
  const headline = () => {
    const head = [verb(), view().display].filter(Boolean).join(" ");
    return [head, excerpt(), status()].filter(Boolean).join(" · ");
  };
  // 狐獴：表情照名册映射；未关联时「正在…」default、失败 dead；running 呼吸
  const face = () => (run() ? mascotState(run()!.status) : view().phase === "failed" ? "dead" : "default");
  const tint = () => (run() ? AGENT_COLOR : "var(--muted-foreground)");
  const pulsing = () => run()?.status === "running" && !reducedMotion.value;

  return (
    <div ref={rootRef} data-testid="dispatch-card" className="select-text" style={agentColorStyle(colorIndex())}>
      {/* ↗ 与触发条同线：容器顶对齐（展开后正文变高，居中会让钮飘到卡中部），
          钮自身 20px 在 24px 的首行里微调 2px 居中 */}
      <div className="flex min-w-0 items-start gap-1">
        <TraceCollapsible open={open()} onOpenChange={handleOpenChange} className="min-w-0 flex-1">
          <TraceCollapsibleTrigger
            data-testid="dispatch-toggle"
            title={headline()}
            aria-label={headline()}
            className="w-full gap-1.5 py-0.5"
          >
            {/* running 呼吸：keyframes 是 globals.css 自声明的 breathe（不借 Tailwind 的 pulse） */}
            <span aria-hidden="true" className="mt-0.5 flex size-4 flex-none items-center" style={{ animation: pulsing() ? "breathe 1600ms ease-in-out infinite" : undefined }}>
              <Mascot state={face()} size={MASCOT_W} tint={tint()} />
            </span>
            <span
              data-testid="dispatch-verb"
              className={cn(
                "flex-none whitespace-nowrap",
                view().phase === "failed" ? "text-destructive" : view().phase === "dispatching" ? "shimmer motion-reduce:shimmer-none" : "",
              )}
            >
              {verb()}
            </span>
            {view().display ? (
              <span
                data-testid="dispatch-agent"
                className={cn("min-w-0 flex-none truncate font-semibold", view().displayIsRunId && "font-normal text-muted-foreground")}
                style={view().displayIsRunId ? undefined : { color: run() ? AGENT_COLOR : "var(--muted-foreground)" }}
              >
                {view().display}
              </span>
            ) : null}
            {excerpt() ? (
              <span data-testid="dispatch-task" className="min-w-0 flex-1 truncate">
                {`· ${excerpt()}`}
              </span>
            ) : (
              <span className="min-w-0 flex-1" />
            )}
            {status() && run() ? (
              <span
                data-testid="dispatch-status"
                data-status={run()!.status}
                // 16px 高的子项在 20px 的首行里下沉 2px 居中（触发条子项顶对齐）
                className={cn("mt-0.5 flex-none whitespace-nowrap text-2xs leading-4 tabular-nums", STATUS_TONE[run()!.status])}
              >
                {status()}
              </span>
            ) : null}
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent className="border-line">
            <div data-testid="dispatch-body" className="flex flex-col gap-2">
              {view().task ? (
                <div className="flex flex-col gap-1">
                  <span className={FACTS}>{t(K.traceDispatch.taskLabel)}</span>
                  {/* 任务是自然语言：Geist Sans（默认 sans）、pre-wrap、行高 20px 与工具行同度 */}
                  <div data-testid="dispatch-task-full" className="whitespace-pre-wrap text-[13px] leading-5 text-foreground">
                    {view().task}
                  </div>
                </div>
              ) : null}
              {run() ? (
                <div className={FACTS}>
                  {/* 运行事实：runId 与世代是标识（原样），状态走名册同一份文案 */}
                  {[run()!.runId, statusLabel(run()!.status), run()!.execution].filter(Boolean).join(" · ")}
                </div>
              ) : null}
              {(props.output ?? "").length > 0 ? (
                <div className="flex flex-col gap-1">
                  <span className={FACTS}>{t(K.traceDispatch.resultLabel)}</span>
                  <CodeBlock size="sm" className="border-none bg-inset" data-testid="dispatch-output">
                    <CodeBlockContent wrap className="max-h-[360px] text-muted-foreground">
                      {props.output}
                    </CodeBlockContent>
                  </CodeBlock>
                </div>
              ) : null}
            </div>
          </TraceCollapsibleContent>
        </TraceCollapsible>
        {/* ↗ 在触发条外面：它不是开合的一部分（名册同款动作） */}
        {run() ? (
          <div
            role="button"
            tabIndex={0}
            data-testid="dispatch-mirror"
            aria-label={t(K.subagents.openMirror)}
            title={t(K.subagents.openMirror)}
            onClick={openMirror}
            onKeyDown={onActivate(openMirror)}
            className={cn(ICON_ACTION, "mt-0.5")}
          >
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </div>
        ) : null}
      </div>
    </div>
  );
}

// 装配期注册（tool-row.tsx 引本模块）：always = pending/in_progress、还没有
// details 时也走卡（「正在派发」活在执行中）；同名再注册是替换，重载安全
registerToolCard("dispatch", DispatchCard, { always: true });

/**
 * 子代理结果暂存节：待引导的只读结果卡，置于用户暂存区上方。投影 = 名册里
 * 「终态可交付且模型还没读过」的运行（store 的 subagentStagingRuns，即已落定、
 * 即将在下一交付点进入主会话上下文的结果）。v1 的
 * session/composer/bars/subagent-results.tsx 是行为规格。
 *
 * 为什么独立成节而不并入暂存区：数据源（名册投影 vs 客户端暂存队列）、动作集
 * （只读 vs 可编辑可撤）、生命周期（后端交付即退场 vs 用户投递才退场）三者皆
 * 不同，混进同一条数组会污染 clear/remove 语义。「优先」的表达是位置——工作
 * 产出排在待发内容之上。
 *
 * 只读的诚实性：本节没有任何撤回/编辑/移除动作——交付由 harness 在 turn 边界
 * 自动完成，UI 撤不回，按钮不能许诺做不到的语义。唯一动作是 ↗ 镜像页签
 * （openSubagentSheet，与合并计划节同一入口）看完整转录。
 *
 * 数据与收敛全是既有信号，零新 wire 面：落定写 zu.delivery 条目 → 名册重拉
 * （本卡出现）；交付批 message_end → store 乐观置 collected + 权威重拉（本卡
 * 退场，转录 subagent 横幅接管）。不轮询。
 */
import { ArrowUpRight } from "lucide-react";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { openSubagentSheet } from "@/bridge/shell";
import { subagentStagingRuns } from "@/store/sessions";
import { composerFor, setOpenSection } from "@/store/composer";
import type { SubagentRun } from "@steer/pi-contracts";
import { cn } from "cn";
import { DockSection } from "./section";

/** 开页签动作的注入口（照合并计划节现状）：默认外壳通道，组件测试递记录器 */
export type OpenSheet = (captainId: string, runId: string, title: string) => void;

/** 退场谓词（dock 预算与本节共用，单一函数）：没有待交付结果就退场 */
export function subagentResultsVisible(sessionId: string): boolean {
  return subagentStagingRuns(sessionId).length > 0;
}

export function SubagentResultsSection(props: {
  sessionId: string;
  bodyMax?: number;
  openSheet?: OpenSheet;
}) {
  useReactive();
  const runs = subagentStagingRuns(props.sessionId);
  if (runs.length === 0) return null;
  const open = composerFor(props.sessionId).openSection === "subagent-results";
  const openSheet: OpenSheet =
    props.openSheet ?? ((captainId, runId, title) => void openSubagentSheet(captainId, runId, title));
  const title = t(K.session.subagentResults, { count: runs.length });
  return (
    <DockSection
      testID="session-subagent-results"
      summaryTestID="session-subagent-results-summary"
      summaryLabel={title}
      bodyMax={props.bodyMax}
      open={open}
      onToggle={() => setOpenSection(props.sessionId, open ? null : "subagent-results")}
      title={<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{title}</span>}
      body={runs.map((run) => (
        <ResultRow key={run.runId} run={run} sessionId={props.sessionId} openSheet={openSheet} />
      ))}
    />
  );
}

/** 行内的 role=button 键道（Enter/Space 触发；输入框不接管） */
function onActivate(onPress: () => void) {
  return (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onPress();
  };
}

/**
 * 一行待交付结果：状态点（settled 绿 / failed 红）+ agent 名 + 状态词 + 结果摘录
 * （单行省略，title 挂任务与全文）+ ↗ 镜像钮。只读——文本不带 role=button，
 * 没有编辑/移除/引导开关；交付不由本节发起，也不由本节取消。
 */
function ResultRow(props: { run: SubagentRun; sessionId: string; openSheet: OpenSheet }) {
  const run = props.run;
  const failed = run.status === "failed";
  const output = run.output?.trim() ?? "";
  const excerpt = output || run.task;
  const full = output ? `${run.task}\n→ ${output}` : run.task;
  const mirrorLabel = t(K.subagents.openMirror);
  return (
    <div data-testid={`session-subagent-results-row-${run.runId}`} className="flex items-center gap-2 px-2.5 py-2">
      <span aria-hidden="true" className={cn("size-[7px] shrink-0 rounded-full", failed ? "bg-destructive" : "bg-success")} />
      <span className="shrink-0 text-xs font-bold text-foreground">{run.agent}</span>
      <span className="shrink-0 text-xs text-muted-foreground">{failed ? t(K.subagents.failed) : t(K.subagents.settled)}</span>
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={full}>
        {excerpt}
      </span>
      <div
        role="button"
        tabIndex={0}
        data-testid={`session-subagent-results-mirror-${run.runId}`}
        aria-label={mirrorLabel}
        title={mirrorLabel}
        onClick={(event) => {
          event.stopPropagation();
          props.openSheet(run.captainId || props.sessionId, run.runId, run.task);
        }}
        onKeyDown={onActivate(() => props.openSheet(run.captainId || props.sessionId, run.runId, run.task))}
        className="flex h-[18px] w-[18px] shrink-0 cursor-pointer items-center justify-center rounded-md border border-line text-muted-foreground transition-colors duration-100 hover:bg-hover active:opacity-70 focus-visible:bg-hover motion-reduce:transition-none"
      >
        <ArrowUpRight className="size-2.5" aria-hidden="true" />
      </div>
    </div>
  );
}

/**
 * 子代理结果暂存节：待引导的只读结果卡，置于用户暂存区（QueueSection）上方。
 * 投影 = 名册里「终态可交付且模型还没读过」的运行（sessions.subagentStagingRuns，
 * 即已落定、即将在下一交付点进入主会话上下文的结果）。
 *
 * 为什么独立成节而不并入 QueueSection：数据源（_zu/subagents 名册投影 vs 客户端
 * 暂存队列）、动作集（只读 vs 可编辑可撤）、生命周期（后端交付即退场 vs 用户
 * 投递才退场）三者皆不同，混进同一条 entries 数组会污染 clear/remove 语义。
 * 「优先」的表达是位置——proximity 阶梯上工作产出排在待发内容之上。
 *
 * 只读的诚实性：本节没有任何撤回/编辑/移除动作——交付由 harness 在 turn 边界
 * 自动完成，UI 撤不回，按钮不能许诺做不到的语义。唯一动作是 ↗ 镜像页签
 * （openSubagentSheet，与合并计划节同一入口）看完整转录。
 *
 * 数据与收敛全是既有信号，零新 wire 面：落定写 zu.delivery 条目 → 名册重拉
 * （本卡出现）；交付批 message_end → sessions.markSubagentRunsDelivered 乐观置
 * collected ＋权威重拉（本卡退场，转录 subagent 横幅接管）。不轮询。
 */
import { If, Text, View } from "../../../ui/nsh";
import { Dot } from "../../../ui/glyphs";
import { token } from "../../../ui/tokens";
import { K, t } from "../../../ui/i18n";
import { useReactive } from "../../../ui/reactive";
import { openSubagentSheet } from "../../../bridge/shell";
import { subagentStagingRuns } from "../../../store/sessions";
import { composerFor, setOpenSection } from "../../../store/composer";
import type { SubagentRun } from "@steer/pi-contracts";
import { Section } from "../section";

/** 开页签动作的注入口（照 agent-plan 现状）：默认外壳通道，组件测试递记录器 */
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
    <Section
      testID="session-subagent-results"
      summaryTestID="session-subagent-results-summary"
      summaryLabel={title}
      bodyMax={props.bodyMax}
      open={open}
      onToggle={() => setOpenSection(props.sessionId, open ? null : "subagent-results")}
      title={
        <Text class="min-w-0 flex-1 text-ui-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
          {title}
        </Text>
      }
      body={runs.map((run) => (
        <ResultRow key={run.runId} run={run} sessionId={props.sessionId} openSheet={openSheet} />
      ))}
    />
  );
}

/**
 * 一行待交付结果：状态点（settled 绿 / failed 红）＋agent 名＋状态词＋结果摘录
 * （单行省略，tooltip 挂任务与全文）＋↗ 镜像钮。只读——文本不带 role=button，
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
    <View testID={`session-subagent-results-row-${run.runId}`} class="flex-row items-center gap-2 px-2.5 py-2">
      <Dot tint={failed ? token("destructive") : token("up")} size={7} />
      <Text class="flex-none text-ui-xs font-bold text-foreground">{run.agent}</Text>
      <Text class="flex-none text-ui-xs text-muted-foreground">
        {failed ? t(K.subagents.failed) : t(K.subagents.settled)}
      </Text>
      <Text
        class="min-w-0 flex-1 text-ui-sm text-muted-foreground"
        style={{ numberOfLines: 1 }}
        tooltip={full}
      >
        {excerpt}
      </Text>
      <View
        role="button"
        testID={`session-subagent-results-mirror-${run.runId}`}
        accessibilityLabel={mirrorLabel}
        tooltip={mirrorLabel}
        class="h-[18px] w-[18px] flex-none items-center justify-center rounded-(--radius-small) border border-line hover:bg-hover active:opacity-70"
        onPress={(event) => {
          event?.stopPropagation();
          props.openSheet(run.captainId || props.sessionId, run.runId, run.task);
        }}
      >
        <Text class="text-ui-2xs leading-[10px] text-muted-foreground">{"↗"}</Text>
      </View>
    </View>
  );
}

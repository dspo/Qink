/**
 * 子代理节（统一折叠节语法，composer/bars）：摘要行（运行数 + 活动点）+
 * 展开体（run 列表 + 派发形）。侧栏抽屉已退役——但 run 的**转录**不在展开体
 * 里内嵌：行头是直达入口，点它请宿主开（或聚焦）那条运行的只读页签
 * （openSubagentSheet，main 的 subagent-sheet 设计）——转录的完整投影
 * （工具卡、思考、图片）属于一个会话面，不属于节里的一块内嵌区域。
 *
 * 行语义沿 main 的名册设计：status chip（六态，色点之外必带文字与 aria-label）、
 * 中止钮只跟 stopControl 能力位走（Q45）且在途禁用降级、中止钮是行头的兄弟
 * （点击互不冒泡）；分区两区——运行中（queued/running，startedAt 升序）在前、
 * 已结束（其余四态，最新在前）在后，空分区连标题不画。
 * 行布局是单行密度（User 决定）：chip + 代理名 + 任务摘录（单行省略）+ 中止钮。
 * 开合走 store/composer 的 openSection 单值（风琴）；展开着时清单清空也保留节
 * （能力守恒：空态一句话 + 派发形仍可用），收起后才随空清单退场。
 */
import { If, Text, View } from "../../../ui/nsh";
import { Input } from "../../../ui/input";
import { Dot, Glyph } from "../../../ui/glyphs";
import { token } from "../../../ui/tokens";
import { K, t } from "../../../ui/i18n";
import { useReactive } from "../../../ui/reactive";
import { openSubagentSheet } from "../../../bridge/shell";
import { abortInFlight, abortSubagentRun, dispatchSubagentRun, subagentsFor } from "../../../store/sessions";
import { composerFor, setComposerDispatchDraft } from "../../../store/composer";
import type { SubagentRun, SubagentStatus } from "@steer/pi-contracts";
import { Section } from "../section";

/** when 谓词（layers[] 契约）：有运行才画；投影未到不画 */
export function subagentSectionVisible(sessionId: string, open = false): boolean {
  const record = subagentsFor(sessionId);
  return record !== undefined && (record.runs.length > 0 || open);
}

/** 六态的文案（i18n 的词表键与状态名一一对应） */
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

/** 状态点的色：running 蓝、queued 灰、settled 绿、failed 红、aborted/interrupted 暗橙 */
function statusTint(status: SubagentStatus): string {
  switch (status) {
    case "queued":
      return token("faint");
    case "running":
      return token("info");
    case "settled":
      return token("up");
    case "failed":
      return token("destructive");
    case "aborted":
    case "interrupted":
      return token("warn");
  }
}

/** status chip：色点 + 文字标签——不只靠颜色传达状态，aria-label 给读屏与 SC */
function StatusChip(props: { run: SubagentRun }) {
  const label = statusLabel(props.run.status);
  return (
    <View
      testID={`subagent-chip-${props.run.runId}`}
      accessibilityLabel={label}
      class="flex-row items-center gap-1 rounded-full border border-line px-1.5"
      style={{ height: 18, flex: "none" }}
    >
      <Dot tint={statusTint(props.run.status)} size={6} />
      <Text class="text-[10px] text-muted-foreground">{label}</Text>
    </View>
  );
}

/**
 * 开页签动作的注入口类型（照 visualize-card 的 openDeliverable）：默认外壳通道。
 * 组件测试递自己的记录器——bun 同进程并行跑测试文件、共享全局 window，靠 mock
 * 全局 QWebChannel 现场做断言会吃到竞态。
 */
export type OpenSheet = (captainId: string, runId: string, title: string) => void;

/**
 * 一行运行（单行密度）。行头（chip + 代理名 + 任务摘录）是直达的**按钮**：
 * 点它请宿主开（或聚焦）那条运行的只读页签，不在节里展开转录。中止钮是行头
 * 的**兄弟**而不是子项——点击互不冒泡，中止不会顺手开页签。钮的存在与可用性
 * 都来自后端（存在 = stopControl 能力位，可用 = 不在途），status 只负责画 chip。
 */
function RunRow(props: { sessionId: string; run: SubagentRun; openSheet: OpenSheet; first: boolean }) {
  useReactive();
  const run = props.run;
  const stop = run.stopControl;
  const pending = abortInFlight(props.sessionId, run.runId, stop?.execution);
  // 直达页签：地址两段取自行本身（captainId 是后端给的事实，行里没带时回到本会话）
  const open = () => props.openSheet(run.captainId || props.sessionId, run.runId, run.task);
  return (
    <View
      testID={`subagent-run-${run.runId}`}
      class={`flex-row items-center gap-2 px-2.5 py-1.5 ${props.first ? "" : "border-t border-line"}`}
    >
      <View
        role="button"
        testID={`subagent-head-${run.runId}`}
        accessibilityLabel={`${run.agent} · ${run.runId} · ${t(K.subagents.openSession)}`}
        class="min-w-0 flex-1 flex-row items-center gap-1.5 hover:underline"
        onPress={open}
      >
        <StatusChip run={run} />
        <Text class="text-[12px] font-semibold text-foreground" style={{ flex: "none" }}>
          {run.agent}
        </Text>
        <If when={!!run.verdict && run.status === "settled"}>
          <Text class="text-[10.5px] text-faint" style={{ flex: "none" }} numberOfLines={1}>
            {run.verdict}
          </Text>
        </If>
        <Text class="min-w-0 flex-1 text-[11px] text-muted-foreground" numberOfLines={1} tooltip={run.task}>
          {run.task}
        </Text>
      </View>
      <If when={stop !== undefined}>
        <View
          role="button"
          testID={`subagent-abort-${run.runId}`}
          accessibilityLabel={t(K.subagents.abort)}
          disabled={pending}
          class={
            "h-6 w-6 flex-none items-center justify-center rounded-lg border border-line hover:bg-hover active:opacity-70" +
            (pending ? " opacity-40" : "")
          }
          onPress={() => {
            if (stop) void abortSubagentRun(props.sessionId, stop.runId, stop.execution);
          }}
        >
          <Glyph name="stop" size={10} tint={pending ? token("faint") : token("destructive")} />
        </View>
      </If>
    </View>
  );
}

export function SubagentSection(props: {
  sessionId: string;
  open: boolean;
  onToggle: () => void;
  bodyMax?: number;
  openSheet?: OpenSheet;
}) {
  useReactive();
  // 默认交外壳通道（宿主缺席时它自己降级成一行日志）
  const openSheet: OpenSheet = props.openSheet ?? ((captainId, runId, title) => void openSubagentSheet(captainId, runId, title));
  const agentDraft = composerFor(props.sessionId).dispatchAgent;
  const taskDraft = composerFor(props.sessionId).dispatchTask;
  const record = () => subagentsFor(props.sessionId);
  const runs = () => record()?.runs ?? [];
  const active = () => runs().filter((run) => run.status === "running" || run.status === "queued").length;
  // when 谓词单一函数（open 计入：展开着时清单清空也保留节——能力守恒），
  // 收起后才随空清单退场。投影未到不画。
  const shown = () => subagentSectionVisible(props.sessionId, props.open);
  // 分区（main 名册设计）：在飞 = queued + running；其余四态都是「已停止」
  const isActive = (run: SubagentRun) => run.status === "queued" || run.status === "running";
  const activeRuns = () => runs().filter(isActive).sort((a, b) => a.startedAt - b.startedAt);
  const finishedRuns = () =>
    runs()
      .filter((run) => !isActive(run))
      .sort((a, b) => (b.settledAt ?? b.startedAt) - (a.settledAt ?? a.startedAt));
  const submitDispatch = () => {
    const agent = agentDraft.trim();
    const task = taskDraft.trim();
    if (!agent || !task) return;
    setComposerDispatchDraft(props.sessionId, { task: "" });
    void dispatchSubagentRun(props.sessionId, agent, task);
  };
  // If 的 children 是急切求值的 JSX：投影未到时全部防御读，不能抛
  return (
    <If when={shown()}>
      <Section
        summaryTestID="subagent-banner"
        summaryLabel={t(K.subagents.title)}
        open={props.open}
        onToggle={props.onToggle}
        bodyMax={props.bodyMax}
        icon={<Glyph name="branch" size={11} tint={active() > 0 ? token("info") : token("faint")} />}
        title={
          <Text class="min-w-0 flex-1 text-[11px] text-muted-foreground" numberOfLines={1}>
            {t(K.subagents.count, { count: runs().length })}
          </Text>
        }
        actions={
          <If when={active() > 0}>
            <Dot tint={token("info")} size={6} />
          </If>
        }
        body={
          <>
            <If when={!!record()?.error}>
              <Text testID="subagent-op-failed" class="px-2.5 pt-1.5 text-[10.5px] text-faint">
                {t(K.subagents.opFailed, { reason: record()?.error ?? "" })}
              </Text>
            </If>
            <If when={runs().length === 0}>
              <View testID="subagent-empty" class="items-center justify-center px-3 py-6">
                <Text class="text-center text-[11.5px] leading-[17px] text-muted-foreground">{t(K.subagents.empty)}</Text>
              </View>
            </If>
            <If when={runs().length > 0}>
              <View testID="subagent-list" class="flex-col">
                <If when={activeRuns().length > 0}>
                  <Text testID="subagent-group-running" class="px-2.5 pb-0.5 pt-1 text-[10.5px] font-medium uppercase text-faint">
                    {t(K.subagents.groupRunning)}
                  </Text>
                  {activeRuns().map((run, index) => (
                    <RunRow key={run.runId} sessionId={props.sessionId} run={run} openSheet={openSheet} first={index === 0} />
                  ))}
                </If>
                <If when={finishedRuns().length > 0}>
                  <Text testID="subagent-group-finished" class="px-2.5 pb-0.5 pt-1 text-[10.5px] font-medium uppercase text-faint">
                    {t(K.subagents.groupFinished)}
                  </Text>
                  {finishedRuns().map((run, index) => (
                    <RunRow
                      key={run.runId}
                      sessionId={props.sessionId}
                      run={run}
                      openSheet={openSheet}
                      first={index === 0 && activeRuns().length === 0}
                    />
                  ))}
                </If>
              </View>
            </If>
          </>
        }
        footer={
          <>
            <View style={{ width: 128, flex: "none" }}>
              <Input
                testID="subagent-dispatch-agent"
                value={agentDraft}
                onChange={({ value }) => setComposerDispatchDraft(props.sessionId, { agent: value })}
                placeholder={t(K.subagents.dispatchAgent)}
                style={{
                  minHeight: 30,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  fontSize: 12,
                  color: token("foreground"),
                  placeholderColor: token("faint"),
                  caretColor: token("primary"),
                  borderWidth: 1,
                  borderColor: token("border"),
                  borderRadius: 8,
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
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  fontSize: 12,
                  color: token("foreground"),
                  placeholderColor: token("faint"),
                  caretColor: token("primary"),
                  borderWidth: 1,
                  borderColor: token("border"),
                  borderRadius: 8,
                  backgroundColor: token("background"),
                }}
              />
            </View>
            <View
              role="button"
              testID="subagent-dispatch-send"
              accessibilityLabel={t(K.subagents.dispatch)}
              class="h-7 flex-none items-center justify-center rounded-lg border border-line px-3 hover:bg-hover active:opacity-70"
              onPress={submitDispatch}
            >
              <Text class="text-[11px] text-foreground">{t(K.subagents.dispatch)}</Text>
            </View>
          </>
        }
      />
    </If>
  );
}

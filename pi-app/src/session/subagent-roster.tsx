/**
 * 子代理名册面板（ view.tsx 的 SubagentsBody + subagent-row.tsx 移植到
 * 本仓库原语与令牌）：会话页转录区右侧的**非模态**覆盖层（inspector 形态，
 * plan-panel 同款）——不用 Dialog：无遮罩、无焦点陷阱，面板开着时对话转录仍
 * 可滚动、composer 与停靠栈仍可交互，两者同层共存。挂载点在 chat-view 的转录
 * 容器（position relative）里，纵向永远被约束在转录区内——底部不压 composer
 * 上方的停靠栈；内容超高在面板内部滚（Q32 全局不画滚动条）。
 *
 * 画 captain 会话委派的子代理运行（`_zu/subagents/list` 一条只读通道）：面板
 * 分两区——**运行中**（queued/running，startedAt 升序）在前，**已结束**（其余四态，
 * 最新在前）在后；空分区连标题不画。每行一个运行——status chip
 * （queued/running/settled/failed/aborted/interrupted 六态，色点之外必带文字与
 * aria-label）、代理名、任务、运行 id；**带停止能力位（`run.stopControl`）的行才有
 * 中止钮**（Q45）：能力位是后端确认「这一代此刻真可停」才给的投影字段，页面不再
 * 按 status 字符串猜能不能停（重启遗留的在飞形状、已请求过停止的行都不再给出一个
 * 按下去语义不确定的钮）。中止请求在途时该行禁用降级（`abortInFlight`）。
 * 行头是**直达入口**：点它请宿主开（或聚焦）那条运行的只读页签，名册自己不再
 * 展开转录——转录的完整投影（工具卡、思考、图片）属于一个会话面，不属于面板里
 * 的一块内嵌区域；压扁的 `_zu/subagents/transcript` 通道因此零消费者。
 * 底部是手动派发表单（代理名 + 任务），与模型的 dispatch 工具走同一个管理器。
 * 数据是事件驱动的投影（store 的 sessionSubagents，刷新源见 sessions.ts），
 * 这里没有轮询。
 */
import { useSignal } from "@preact/signals-react";
import { signal } from "@preact/signals-core";
import { If, Scroll, Text, View } from "../ui/nsh";
import { Input } from "../ui/input";
import { Dot, Glyph, motionStyle, shadowRaised } from "../ui/glyphs";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { useReactive } from "../ui/reactive";
import { SHEET_FONT } from "../ui/fonts";
import { openSubagentSheet } from "../bridge/shell";
import { abortInFlight, abortSubagentRun, dispatchSubagentRun, subagentsFor } from "../store/sessions";
import type { SubagentRun, SubagentStatus } from "@steer/pi-contracts";

/** 面板开着的会话 id（一次一个）：横幅是唯一入口，面板自己的关闭钮收起。
 * 非模态——点面板外不关闭，开着不影响对话的任何交互。 */
export const subagentPanelSession = signal<string | null>(null);

export function openSubagentPanel(sessionId: string): void {
  subagentPanelSession.value = sessionId;
}

function closeSubagentPanel(): void {
  subagentPanelSession.value = null;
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
    case "running":
      return token("info");
    case "queued":
      return token("faint");
    case "settled":
      return token("up");
    case "failed":
      return token("destructive");
    case "aborted":
    case "interrupted":
      return token("warn");
  }
}

/**
 * status chip：色点 + 文字标签——不只靠颜色传达状态（色弱与自检的文本断言
 * 都读文字），aria-label 给读屏与 SC 的无障碍断言。
 */
function StatusChip(props: { run: SubagentRun }) {
  const label = statusLabel(props.run.status);
  return (
    <View
      testID={`subagent-chip-${props.run.runId}`}
      accessibilityLabel={label}
      class="flex-row items-center gap-1 rounded-full border border-line px-1.5"
      style={{ height: 18 }}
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
 * 一行运行。行头（chip + 代理名 + 任务 + id）是直达的**按钮**：点它请宿主开（或
 * 聚焦）那条运行的只读页签，不在面板里展开转录——转录的完整投影（工具卡、思考、
 * 图片）属于一个会话面，不属于面板的一块内嵌区。中止钮是行头的**兄弟**而不是子项
 * ——点击互不冒泡，中止不会顺手开页签。钮的存在与可用性都来自后端（存在 =
 * `stopControl` 能力位，可用 = 不在途），status 只负责画 chip，不参与「能不能停」的
 * 判断（Q45）。
 */
function RunRow(props: { sessionId: string; run: SubagentRun; openSheet: OpenSheet }) {
  useReactive();
  const run = props.run;
  // 停止能力位（Q45）：只有后端现算现给过的那一代执行才画钮；store 已保证拿到
  // 的就是两键齐备的形状（半残的整字段丢了）。
  const stop = run.stopControl;
  // 在途门：同名册行的重复/迟到点击不再发第二发 abort（禁用表达照 RoundAction
  // 与 CardButton：View 的 disabled 落 aria-disabled，灰化按 prop 拼类名）。
  const pending = abortInFlight(props.sessionId, run.runId, stop?.execution);
  // 直达页签：地址两段取自行本身（captainId 是后端给的事实，行里没带时回到本会话
  // ——两者同指，不会拆出两个页签），标题用任务文本；宿主据此写页签名（focus-or-create
  // 幂等）。页面不拼地址也不解地址（分隔符进不了页面）
  const open = () => props.openSheet(run.captainId || props.sessionId, run.runId, run.task);
  return (
    <View testID={`subagent-run-${run.runId}`} class="rounded-lg border border-line bg-background">
      <View class="flex-row items-start gap-2 px-2 pt-1.5 pb-1">
        <View
          role="button"
          testID={`subagent-head-${run.runId}`}
          accessibilityLabel={`${run.agent} · ${run.runId} · ${t(K.subagents.openSession)}`}
          class="min-w-0 flex-1 flex-col gap-1"
          onPress={open}
        >
          <View class="flex-row items-center gap-1.5">
            <StatusChip run={run} />
            <Text class="text-[12px] font-semibold text-foreground" numberOfLines={1}>
              {run.agent}
            </Text>
            <If when={!!run.verdict && run.status === "settled"}>
              <Text class="text-[10.5px] text-faint" numberOfLines={1}>
                {run.verdict}
              </Text>
            </If>
          </View>
          <Text class="text-[11px] leading-[15px] text-muted-foreground" numberOfLines={2}>
            {run.task}
          </Text>
          <Text class="text-[10px] text-faint" numberOfLines={1} style={{ fontFamily: SHEET_FONT }}>
            {run.runId}
          </Text>
        </View>
        <If when={stop !== undefined}>
          <View
            role="button"
            testID={`subagent-abort-${run.runId}`}
            accessibilityLabel={t(K.subagents.abort)}
            disabled={pending}
            class={
              "mt-0.5 h-6 w-6 items-center justify-center rounded-lg border border-line hover:bg-hover active:opacity-70" +
              (pending ? " opacity-40" : "")
            }
            // runId 与 execution 都用能力位里的（页面两处带上，后端严格比对）
            onPress={() => {
              if (stop) void abortSubagentRun(props.sessionId, stop.runId, stop.execution);
            }}
          >
            <Glyph name="stop" size={10} tint={pending ? token("faint") : token("destructive")} />
          </View>
        </If>
      </View>
    </View>
  );
}

/**
 * 停靠区的名册入口（有运行才显眼）：一个运行的运行数与活动状态，点击开面板。
 * 没有任何运行（清单为空）就整条不画——空会话的停靠栈保持原样。
 */
export function SubagentBanner(props: { sessionId: string }) {
  useReactive();
  const runs = () => subagentsFor(props.sessionId)?.runs ?? [];
  const active = () => runs().filter((run) => run.status === "running" || run.status === "queued").length;
  // If 的 children 是急切求值的 JSX：不画时也不能抛
  return (
    <If when={runs().length > 0}>
      <View
        role="button"
        testID="subagent-banner"
        accessibilityLabel={t(K.subagents.title)}
        class="flex-row items-center gap-2 rounded-xl border border-line bg-card px-3 py-2 hover:bg-hover active:opacity-80"
        style={{ ...motionStyle("fast") }}
        onPress={() => openSubagentPanel(props.sessionId)}
      >
        <Glyph name="branch" size={12} tint={active() > 0 ? token("info") : token("faint")} />
        <Text class="flex-1 text-[12px] text-foreground" numberOfLines={1}>
          {t(K.subagents.count, { count: runs().length })}
        </Text>
        <If when={active() > 0}>
          <Dot tint={token("info")} size={6} />
        </If>
        <Glyph name="caret-right" size={11} tint={token("faint")} />
      </View>
    </If>
  );
}

export function SubagentRoster(props: { sessionId: string; openSheet?: OpenSheet }) {
  useReactive();
  // 默认交外壳通道（宿主缺席时它自己降级成一行日志）
  const openSheet: OpenSheet = props.openSheet ?? ((captainId, runId, title) => void openSubagentSheet(captainId, runId, title));
  const agentDraft = useSignal("");
  const taskDraft = useSignal("");
  const record = () => subagentsFor(props.sessionId);
  const runs = () => record()?.runs ?? [];
  // 分区（User 原话「正在运行的和已停止的」）：按状态的执行阶段分，不按终态类型分。
  // 在飞 = queued + running；settled/failed/aborted/interrupted 四种都是「已停止」。
  const isActive = (run: SubagentRun) => run.status === "queued" || run.status === "running";
  // 运行中：startedAt 升序（先派的最先看到，与开始时间的自然阅读序一致）
  const activeRuns = () => runs().filter(isActive).sort((a, b) => a.startedAt - b.startedAt);
  // 已结束：最新在前——落定时刻优先（没有 settledAt 时回到 startedAt）
  const finishedRuns = () =>
    runs()
      .filter((run) => !isActive(run))
      .sort((a, b) => (b.settledAt ?? b.startedAt) - (a.settledAt ?? a.startedAt));
  const submitDispatch = () => {
    const agent = agentDraft.value.trim();
    const task = taskDraft.value.trim();
    if (!agent || !task) return;
    taskDraft.value = "";
    void dispatchSubagentRun(props.sessionId, agent, task);
  };
  // If 的 children 是急切求值的 JSX：投影未到时全部防御读，不能抛
  return (
    <If when={subagentPanelSession.value === props.sessionId}>
      <View
        testID="subagent-panel"
        class="absolute flex-col border-l border-line bg-card"
        style={{
          top: 0,
          bottom: 0,
          right: 0,
          width: 420,
          zIndex: 30,
          paddingLeft: 14,
          paddingTop: 10,
          paddingBottom: 10,
          boxShadow: shadowRaised(),
          ...motionStyle("medium"),
        }}
      >
        {/* 标题行：面板名与安静的关闭钮（非模态：面板常驻直到显式关闭） */}
        <View class="flex-row items-center gap-2">
          <Glyph name="branch" size={13} tint={token("muted-foreground")} />
          <Text class="flex-1 text-[13px] font-semibold text-foreground">{t(K.subagents.title)}</Text>
          <View
            role="button"
            testID="subagent-close"
            accessibilityLabel={t(K.subagents.close)}
            class="h-6 w-6 items-center justify-center rounded-lg hover:bg-hover active:opacity-70"
            onPress={closeSubagentPanel}
          >
            <Glyph name="close" size={12} tint={token("faint")} />
          </View>
        </View>
        {/* 动作失败的安静行：abort/dispatch 的原因，下一次成功即清 */}
        <If when={!!record()?.error}>
          <Text testID="subagent-op-failed" class="text-[10.5px] text-faint">
            {t(K.subagents.opFailed, { reason: record()?.error ?? "" })}
          </Text>
        </If>
        {/* 名册：两区排序与分区标题；空分区连标题不画，两区都空（runs 为空）
            走上方的既有空态 */}
        <If when={runs().length === 0}>
          <View testID="subagent-empty" class="flex-1 items-center justify-center px-3">
            <Text class="text-center text-[11.5px] leading-[17px] text-muted-foreground">{t(K.subagents.empty)}</Text>
          </View>
        </If>
        <If when={runs().length > 0}>
          <Scroll
            testID="subagent-list"
            class="flex-1"
            style={{ minHeight: 0, marginTop: 8 }}
            contentStyle={{ paddingBottom: 8, gap: 8, paddingRight: 10 }}
          >
            <If when={activeRuns().length > 0}>
              <Text testID="subagent-group-running" class="px-3 pb-0.5 pt-1 text-[10.5px] font-medium uppercase text-faint">
                {t(K.subagents.groupRunning)}
              </Text>
              {activeRuns().map((run) => (
                <RunRow key={run.runId} sessionId={props.sessionId} run={run} openSheet={openSheet} />
              ))}
            </If>
            <If when={finishedRuns().length > 0}>
              <Text testID="subagent-group-finished" class="px-3 pb-0.5 pt-1 text-[10.5px] font-medium uppercase text-faint">
                {t(K.subagents.groupFinished)}
              </Text>
              {finishedRuns().map((run) => (
                <RunRow key={run.runId} sessionId={props.sessionId} run={run} openSheet={openSheet} />
              ))}
            </If>
          </Scroll>
        </If>
        {/* 手动派发：与模型的 dispatch 工具走同一个管理器；代理名 + 任务 */}
        <View class="mt-2 flex-row items-center gap-2 border-t border-line pt-2">
          <View style={{ width: 128 }}>
            <Input
              testID="subagent-dispatch-agent"
              value={agentDraft.value}
              onChange={({ value }) => (agentDraft.value = value)}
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
              value={taskDraft.value}
              onChange={({ value }) => (taskDraft.value = value)}
              onSubmit={({ text }) => {
                taskDraft.value = text;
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
            class="h-7 items-center justify-center rounded-lg border border-line px-2.5 hover:bg-hover active:opacity-70"
            onPress={submitDispatch}
          >
            <Text class="text-[11px] font-medium text-foreground">{t(K.subagents.dispatch)}</Text>
          </View>
        </View>
      </View>
    </If>
  );
}

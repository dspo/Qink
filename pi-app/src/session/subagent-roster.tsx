/**
 * 子代理名册面板（ view.tsx 的 SubagentsBody + subagent-row.tsx 移植到
 * 本仓库原语与令牌）：会话页转录区右侧的**非模态**覆盖层（inspector 形态，
 * plan-panel 同款）——不用 Dialog：无遮罩、无焦点陷阱，面板开着时对话转录仍
 * 可滚动、composer 与停靠栈仍可交互，两者同层共存。挂载点在 chat-view 的转录
 * 容器（position relative）里，纵向永远被约束在转录区内——底部不压 composer
 * 上方的停靠栈；内容超高在面板内部滚（Q32 全局不画滚动条）。
 *
 * 画 captain 会话委派的子代理运行（`_zu/subagents/*` 通道）：每行一个运行
 * ——status chip（queued/running/settled/failed/aborted/interrupted 六态，色点
 * 之外必带文字与 aria-label）、代理名、任务、运行 id；**带停止能力位
 * （`run.stopControl`）的行才有中止钮**（Q45）：能力位是后端确认「这一代此刻真
 * 可停」才给的投影字段，页面不再按 status 字符串猜能不能停（重启遗留的在飞形状、
 * 已请求过停止的行都不再给出一个按下去语义不确定的钮）。中止请求在途时该行
 * 禁用降级（`abortInFlight`）；点行头展开只读转录；settled 的行先给
 * output/verdict 的 Markdown。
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
import { Markdown } from "../markdown";
import { SHEET_FONT } from "../ui/fonts";
import {
  abortInFlight,
  abortSubagentRun,
  dispatchSubagentRun,
  selectSubagentRun,
  subagentTranscripts,
  subagentsFor,
} from "../store/sessions";
import type { PlainMessage, SubagentRun, SubagentStatus } from "@steer/pi-contracts";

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

/** 转录里的一条：task 是带底纹的引用块，回复是 Markdown，其余角色紧凑一行 */
function TranscriptMessage(props: { message: PlainMessage }) {
  const message = props.message;
  if (message.role === "user") {
    return (
      <View testID="subagent-transcript-user" class="rounded-md border border-line bg-inset px-2 py-1.5">
        <Text class="text-[12px] leading-[16px] text-foreground" style={{ fontFamily: SHEET_FONT }}>
          {message.text}
        </Text>
      </View>
    );
  }
  if (message.role === "assistant") {
    return (
      <If when={!!message.text}>
        <View testID="subagent-transcript-assistant" style={{ userSelect: "text" }}>
          <Markdown
            markdown={message.text}
            selectable
            codeBlockScrollbar={false}
            styles={{
              // 名册里的排法比主转录再紧一档：12/17
              root: { gap: 8, fontSize: 12, lineHeight: "17px", fontFamily: SHEET_FONT, fontWeight: 300, color: token("foreground") },
              heading1: { fontSize: 14, lineHeight: "19px" },
              heading2: { fontSize: 13, lineHeight: "18px" },
              code: { color: token("code") },
              codeBlockCode: { color: token("code") },
              link: { color: token("brand") },
            }}
          />
        </View>
      </If>
    );
  }
  // toolResult 等其他角色：紧凑的底纹行（转录的过路事实，不值得整块）
  return (
    <If when={!!message.text}>
      <Text testID="subagent-transcript-other" class="text-[10.5px] text-faint" numberOfLines={3} style={{ fontFamily: SHEET_FONT }}>
        {`${message.role}: ${message.text}`}
      </Text>
    </If>
  );
}

/**
 * 一行运行。行头（chip + 代理名 + 任务 + id）是展开/收起的点击区；中止钮是
 * 它的**兄弟**而不是子项——点击互不冒泡，中止不会顺手把行收起来。钮的存在与
 * 可用性都来自后端（存在 = `stopControl` 能力位，可用 = 不在途），status 只负
 * 责画 chip，不参与「能不能停」的判断（Q45）。
 */
function RunRow(props: { sessionId: string; run: SubagentRun; expanded: boolean; onToggle: () => void }) {
  useReactive();
  const run = props.run;
  // 停止能力位（Q45）：只有后端现算现给过的那一代执行才画钮；store 已保证拿到
  // 的就是两键齐备的形状（半残的整字段丢了）。
  const stop = run.stopControl;
  // 在途门：同名册行的重复/迟到点击不再发第二发 abort（禁用表达照 RoundAction
  // 与 CardButton：View 的 disabled 落 aria-disabled，灰化按 prop 拼类名）。
  const pending = abortInFlight(props.sessionId, run.runId, stop?.execution);
  const transcript = subagentTranscripts.value[run.runId];
  const showOutput = !!run.output && (run.status === "settled" || run.status === "failed");
  const messages = () => (transcript?.status === "ready" ? transcript.messages.filter((message) => message.text) : []);
  return (
    <View testID={`subagent-run-${run.runId}`} class="rounded-lg border border-line bg-background">
      <View class="flex-row items-start gap-2 px-2 pt-1.5 pb-1">
        <View
          role="button"
          testID={`subagent-head-${run.runId}`}
          accessibilityLabel={`${run.agent} · ${run.runId}`}
          accessibilityState={{ expanded: props.expanded }}
          class="min-w-0 flex-1 flex-col gap-1"
          onPress={props.onToggle}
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
            <Glyph name={props.expanded ? "caret-down" : "caret-right"} size={10} tint={token("faint")} />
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
      <If when={props.expanded}>
        <View testID={`subagent-transcript-${run.runId}`} class="flex-col gap-2 border-t border-line px-2 pt-2 pb-2">
          {/* 落定的结果先给 output/verdict 的 Markdown（名单里的运行对象就有） */}
          <If when={showOutput}>
            <View testID={`subagent-output-${run.runId}`} style={{ userSelect: "text" }}>
              <Markdown
                markdown={run.output ?? ""}
                selectable
                codeBlockScrollbar={false}
                styles={{
                  root: { gap: 8, fontSize: 12, lineHeight: "17px", fontFamily: SHEET_FONT, fontWeight: 300, color: token("foreground") },
                  code: { color: token("code") },
                  codeBlockCode: { color: token("code") },
                  link: { color: token("brand") },
                }}
              />
            </View>
          </If>
          <If when={transcript === undefined || transcript.status === "loading"}>
            <Text testID="subagent-transcript-loading" class="text-[11px] text-faint">
              {t(K.session.loading)}
            </Text>
          </If>
          <If when={transcript?.status === "error"}>
            <Text testID="subagent-transcript-error" class="text-[11px] text-faint">
              {transcript?.error ?? ""}
            </Text>
          </If>
          <If when={transcript?.status === "ready"}>
            <If when={messages().length === 0}>
              <Text testID="subagent-transcript-empty" class="text-[11px] text-faint">
                {t(K.subagents.transcript)}
              </Text>
            </If>
            {messages().map((message, index) => (
              <TranscriptMessage key={message.at ?? index} message={message} />
            ))}
          </If>
        </View>
      </If>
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

export function SubagentRoster(props: { sessionId: string }) {
  useReactive();
  /** 展开转录的运行（一次一个）：行头点击开合，收起不改投影 */
  const expandedRunId = useSignal<string | null>(null);
  const agentDraft = useSignal("");
  const taskDraft = useSignal("");
  const record = () => subagentsFor(props.sessionId);
  const runs = () => record()?.runs ?? [];
  const toggle = (runId: string) => {
    const next = expandedRunId.value === runId ? null : runId;
    expandedRunId.value = next;
    if (next) void selectSubagentRun(props.sessionId, next);
  };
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
        {/* 名册：一行一个运行；空态一句安静话 */}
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
            {runs().map((run) => (
              <RunRow
                key={run.runId}
                sessionId={props.sessionId}
                run={run}
                expanded={expandedRunId.value === run.runId}
                onToggle={() => toggle(run.runId)}
              />
            ))}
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

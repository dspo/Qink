/**
 * 计划面板（ view.tsx 的 PlanBody 移植到本仓库原语与令牌）：会话页
 * 转录区右侧的**非模态**覆盖层（inspector 形态）——不用 Dialog：无遮罩、无
 * 焦点陷阱，面板开着时对话转录仍可滚动、composer 与停靠栈仍可交互，两者
 * 同层共存。挂载点在 chat-view 的转录容器（position relative）里，所以纵向
 * 永远被约束在转录区内——底部不会压到 composer 上方的停靠栈（statusText/
 * queued/notice/横幅/ask 卡/审批卡）；横向靠右，给对话留出可见区域。内容
 * 超高在面板内部滚（Q32 全局不画滚动条）。
 *
 * 画会话的共享 TODO 计划——散件道在上、任务组在下。勾选在 done/pending 之间
 * 切换、散件可 promote、条目可删、顶部输入添加（自己的添加 origin 是 user，
 * 带轻量标记）。编辑经 store 的 writeTodo 走 `_zu/todos/write`；不做乐观补
 * 丁——后端是权威，应答带回写后的计划再更新投影。写失败的原因码在页脚安静
 * 一行，下一次成功即清（Q31/Q32/Q33 的全局约定由 theme.css 兜住）。
 */
import { useSignal } from "@preact/signals-react";
import { signal } from "@preact/signals-core";
import { If, Scroll, Text, View } from "../ui/nsh";
import { Input } from "../ui/input";
import { Dot, Glyph, motionStyle, shadowRaised } from "../ui/glyphs";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { useReactive } from "../ui/reactive";
import {
  planErrorOf,
  planFor,
  planGroupStatus,
  planHasItems,
  writeTodo,
  type SessionPlan,
} from "../store/sessions";
import type { Todo } from "@steer/pi-contracts";

/** 面板开着的会话 id（一次一个）：横幅是唯一入口，面板自己的关闭钮收起。
 * 非模态——点面板外不关闭，开着不影响对话的任何交互。 */
export const planPanelSession = signal<string | null>(null);

export function openPlanPanel(sessionId: string): void {
  planPanelSession.value = sessionId;
}

function closePlanPanel(): void {
  planPanelSession.value = null;
}

/**
 * 勾选圆：pending 空心、in_progress 蓝点、done 绿底白勾。勾是命令不是状态
 * 翻转的本地记录——点击发 update op，等应答的计划回来重画。
 */
function PlanToggle(props: { sessionId: string; todo: Todo }) {
  const done = props.todo.status === "done";
  return (
    <View
      role="button"
      testID={`plan-toggle-${props.todo.id}`}
      accessibilityLabel={t(done ? K.plan.reopen : K.plan.complete)}
      accessibilityState={{ checked: done }}
      class="h-[15px] w-[15px] shrink-0 items-center justify-center rounded-full border border-line hover:bg-hover active:opacity-70"
      style={{ backgroundColor: done ? token("up") : "transparent" }}
      onPress={() =>
        void writeTodo(props.sessionId, { kind: "update", id: props.todo.id, status: done ? "pending" : "done" })
      }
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

/** 一行：勾选圆、标题、来源的轻量标记、promote（仅散件）、安静的删除 */
function PlanItemRow(props: { sessionId: string; todo: Todo; onPromote?: () => void }) {
  const todo = props.todo;
  const done = todo.status === "done";
  return (
    <View
      testID={`plan-item-${todo.id}`}
      class="flex-row items-center gap-2 px-3 py-1"
      style={{ opacity: done ? 0.75 : 1 }}
    >
      <PlanToggle sessionId={props.sessionId} todo={todo} />
      <Text class={done ? "flex-1 text-[12px] text-muted-foreground" : "flex-1 text-[12px] text-foreground"} numberOfLines={2}>
        {todo.title}
      </Text>
      <If when={todo.origin === "user"}>
        <Text tooltip={t(K.plan.byYou)} class="text-[10px] text-faint">
          {t(K.plan.byYou)}
        </Text>
      </If>
      <If when={!!props.onPromote}>
        <View
          role="button"
          testID={`plan-promote-${todo.id}`}
          accessibilityLabel={t(K.plan.promote)}
          class="h-6 items-center justify-center rounded-lg border border-line px-2 hover:bg-hover active:opacity-70"
          onPress={props.onPromote}
        >
          <Text class="text-[10.5px] text-muted-foreground">{t(K.plan.promote)}</Text>
        </View>
      </If>
      <View
        role="button"
        testID={`plan-remove-${todo.id}`}
        accessibilityLabel={t(K.plan.remove)}
        class="h-6 w-6 items-center justify-center rounded-lg hover:bg-hover active:opacity-70"
        onPress={() => void writeTodo(props.sessionId, { kind: "remove", id: todo.id })}
      >
        <Glyph name="close" size={11} tint={token("faint")} />
      </View>
    </View>
  );
}

export function PlanPanel(props: { sessionId: string }) {
  useReactive();
  const draft = useSignal("");
  const record = (): SessionPlan | undefined => planFor(props.sessionId);
  // 本次渲染的计划快照（useReactive 已订阅投影信号，应答到达即重渲染）
  const file = record()?.plan;
  const failure = () => planErrorOf(props.sessionId);
  const submitDraft = () => {
    const title = draft.value.trim();
    if (!title) return;
    draft.value = "";
    void writeTodo(props.sessionId, { kind: "add", title, origin: "user" });
  };
  // If 的 children 是急切求值的 JSX：以下全部防御读，投影未到时也不能抛
  return (
    <If when={planPanelSession.value === props.sessionId}>
      <View
        testID="plan-panel"
        class="absolute flex-col gap-2 border-l border-line bg-card"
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
          <Glyph name="check" size={13} tint={token("muted-foreground")} />
          <Text class="flex-1 text-[13px] font-semibold text-foreground">{t(K.sheet.planTitle)}</Text>
          <If when={record()?.enabled === false}>
            <Text testID="plan-panel-disabled" class="text-[10.5px] text-faint">
              {t(K.plan.disabled)}
            </Text>
          </If>
          <View
            role="button"
            testID="plan-close"
            accessibilityLabel={t(K.plan.close)}
            class="h-6 w-6 items-center justify-center rounded-lg hover:bg-hover active:opacity-70"
            onPress={closePlanPanel}
          >
            <Glyph name="close" size={12} tint={token("faint")} />
          </View>
        </View>
        {/* 添加行：回车或按钮都提交；面板自己的添加 origin 是 user */}
        <View class="flex-row items-center gap-2">
          <View style={{ flex: 1, minWidth: 0 }}>
            <Input
              testID="plan-add-input"
              value={draft.value}
              onChange={({ value }) => (draft.value = value)}
              onSubmit={({ text }) => {
                draft.value = text;
                submitDraft();
              }}
              submitBehavior="submit"
              placeholder={t(K.plan.addPlaceholder)}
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
            testID="plan-add"
            accessibilityLabel={t(K.plan.add)}
            class="h-7 items-center justify-center rounded-lg border border-line px-2.5 hover:bg-hover active:opacity-70"
            onPress={submitDraft}
          >
            <Text class="text-[11px] font-medium text-foreground">{t(K.plan.add)}</Text>
          </View>
        </View>
        {/* 空：还没有任何计划（或有失败原因）时的一句安静话 */}
        <If when={!file || !planHasItems(file)}>
          <View testID="plan-empty" class="flex-1 items-center justify-center px-3">
            <Text class="text-center text-[11.5px] leading-[17px] text-muted-foreground">
              {failure() ?? t(K.plan.empty)}
            </Text>
          </View>
        </If>
        <If when={!!file && planHasItems(file)}>
          <Scroll testID="plan-scroll" class="flex-1" style={{ minHeight: 0 }} contentStyle={{ paddingBottom: 8, gap: 2 }}>
            <If when={(file?.todos.length ?? 0) > 0}>
              <Text class="px-3 pb-0.5 pt-1 text-[10.5px] font-medium uppercase text-faint">{t(K.plan.loose)}</Text>
              {(file?.todos ?? []).map((todo) => (
                <PlanItemRow
                  key={todo.id}
                  sessionId={props.sessionId}
                  todo={todo}
                  onPromote={() => void writeTodo(props.sessionId, { kind: "promote", id: todo.id })}
                />
              ))}
            </If>
            {(file?.groups ?? []).map((group) => {
              const status = planGroupStatus(group);
              return (
                <View key={group.id} testID={`plan-group-${group.id}`} class="mt-1.5">
                  <View class="flex-row items-center gap-2 border-b border-line px-3 pb-1 pt-2">
                    <Dot tint={status === "done" ? token("up") : status === "active" ? token("info") : token("faint")} size={6} />
                    <Text class="flex-1 text-[12px] font-semibold text-foreground" numberOfLines={1}>
                      {group.title}
                    </Text>
                    <Text class="text-[10px] text-faint">
                      {t(status === "done" ? K.plan.groupDone : status === "active" ? K.plan.groupActive : K.plan.groupPending)}
                    </Text>
                  </View>
                  {group.todos.map((todo) => (
                    <PlanItemRow key={todo.id} sessionId={props.sessionId} todo={todo} />
                  ))}
                </View>
              );
            })}
          </Scroll>
        </If>
        {/* 写失败的安静行：原因码原样（core 的词表），下一次成功即清 */}
        <If when={!!file && planHasItems(file) && !!failure()}>
          <Text testID="plan-op-failed" class="text-[10.5px] text-faint">
            {t(K.plan.opFailed, { reason: failure() ?? "" })}
          </Text>
        </If>
      </View>
    </If>
  );
}

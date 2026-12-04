/**
 * 计划节（统一折叠节，docs/composer-dock.md §4/§7）：摘要行沿原 plan-banner
 * 语义——计划还有活没干完时显示当前项（进行中的一步在 braille spinner 下
 * 转动，没有进行的就在下一步下停着）；点击语义从「开侧栏」变为「开合展开体」
 * （侧栏已退役，深操作全内联）。全部干完时摘要不退场而是换完成态标识
 * （绿勾 + 「全部完成 n/n」）：折叠入口常驻，随时可再展开回看/重开/删除/添加
 * （issue_6）。enabled:false（todos 扩展被关）时摘要仍在，
 * 带 faint 提示——模型侧已经没有 todo_* 可用。
 *
 * 展开体 = 原 plan-panel 的步骤列表与全部编辑能力内迁：散件道在上、任务组
 * 在下，勾选在 done/pending 之间切换、散件可 promote、条目可删；底栏 = 添加
 * 输入 + 按钮（自己的添加 origin 是 user，带轻量标记）。编辑经 store 的
 * writeTodo 走 `_zu/todos/write`；不做乐观补丁——后端是权威，应答带回写后的
 * 计划再更新投影。写失败的原因码安静一行，下一次成功即清。
 *
 * 数据是事件驱动的投影（store 的 sessionPlans，三个刷新源见 sessions.ts），
 * 这里没有轮询；刷新源：装载的 list、todo_* 工具事件、write 应答。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { If, Text, View } from "../../../ui/nsh";
import { Input } from "../../../ui/input";
import { Dot, Glyph, reduceMotion } from "../../../ui/glyphs";
import { token } from "../../../ui/tokens";
import { K, t } from "../../../ui/i18n";
import { useReactive } from "../../../ui/reactive";
import {
  planCurrentItem,
  planErrorOf,
  planFor,
  planGroupStatus,
  planHasItems,
  planProgress,
  writeTodo,
  type SessionPlan,
} from "../../../store/sessions";
import { composerFor, setComposerPlanDraft } from "../../../store/composer";
import type { Todo } from "@steer/pi-contracts";
import { Section } from "../section";

/** Braille 点阵 spinner：TUI 的进度 glyph（与工具卡页脚同一个惯例） */
const BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function BrailleSpinner(props: { active: boolean }) {
  // 自己的帧：共享一个帧会被别处的 interval 推着跳
  const spin = useSignal(0);
  useSignalEffect(() => {
    if (!props.active || reduceMotion()) return;
    const timer = setInterval(() => (spin.value = (spin.value + 1) % BRAILLE.length), 80);
    return () => clearInterval(timer);
  });
  // 静止时一个暗帧：计划在等，不是坏了
  return (
    <Text testID="plan-banner-spinner" class="text-[12px] leading-[12px]" style={{ color: props.active ? token("brand") : token("faint"), flex: "none" }}>
      {props.active ? BRAILLE[spin.value] : "⠸"}
    </Text>
  );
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

/** when 谓词（layers[] 契约，单一函数）：dock 预算与节内 shown 共用。
 * 有计划条目即保留节（无论是否全 done）：折叠态常驻摘要入口，随时可
 * 再展开回看/重开/删除（issue_6：干完的计划不因折叠而消失）。open 仍计入：
 * 空计划展开着也保留（添加第一条的入口不因空态被收走）；无任何条目且
 * 收起时不画（空态不常驻）。首次 list 应答之前 enabled 是 unknown：不画，
 * 避免 mount 与首答之间的闪烁。 */
export function planSectionVisible(sessionId: string, open = false): boolean {
  const record = planFor(sessionId);
  return record !== undefined && record.enabled !== undefined && (planHasItems(record.plan) || open);
}

export function PlanSection(props: { sessionId: string; open: boolean; onToggle: () => void; bodyMax?: number }) {
  useReactive();
  const draft = composerFor(props.sessionId).planDraft;
  const record = (): SessionPlan | undefined => planFor(props.sessionId);
  const item = () => (record() ? planCurrentItem(record()!.plan) : null);
  const shown = () => planSectionVisible(props.sessionId, props.open);
  // 完成态：有条目且全部 done（total 为 0 的空组不算完——那是另一种空态）
  const allDone = () => {
    const plan = record()?.plan;
    if (!plan) return false;
    const progress = planProgress(plan);
    return progress.total > 0 && progress.done === progress.total;
  };
  const file = () => record()?.plan;
  const failure = () => planErrorOf(props.sessionId);
  const submitDraft = () => {
    const title = draft.trim();
    if (!title) return;
    setComposerPlanDraft(props.sessionId, "");
    void writeTodo(props.sessionId, { kind: "add", title, origin: "user" });
  };
  // If 的 children 是急切求值的 JSX：以下全部防御读，投影未到时也不能抛
  return (
    <If when={shown()}>
      <Section
        summaryTestID="plan-banner"
        bodyMax={props.bodyMax}
        summaryLabel={t(K.plan.banner)}
        open={props.open}
        onToggle={props.onToggle}
        icon={
          allDone() ? (
            // 完成态标识：绿勾替静止 braille，与进行态一眼可分
            <View testID="plan-banner-done" style={{ flex: "none" }}>
              <Glyph name="check" size={11} tint={token("up")} />
            </View>
          ) : (
            <BrailleSpinner active={item()?.active === true} />
          )
        }
        title={
          <Text class="min-w-0 flex-1 text-[11px] text-muted-foreground" numberOfLines={1}>
            {allDone()
              ? t(K.plan.allDone, planProgress(record()!.plan))
              : item()?.title ?? t(K.sheet.planTitle)}
          </Text>
        }
        actions={
          <If when={record()?.enabled === false && !!file() && planHasItems(file()!)}>
            <Text testID="plan-banner-disabled" class="text-[10.5px] text-faint" style={{ flex: "none" }}>
              {t(K.plan.disabled)}
            </Text>
          </If>
        }
        body={
          <>
            {/* 空：还没有任何计划（或有失败原因）时的一句安静话 */}
            <If when={!file() || !planHasItems(file()!)}>
              <View testID="plan-empty" class="items-center justify-center px-3 py-6">
                <Text class="text-center text-[11.5px] leading-[17px] text-muted-foreground">
                  {failure() ?? t(K.plan.empty)}
                </Text>
              </View>
            </If>
            <If when={!!file() && planHasItems(file()!)}>
              <View class="flex-col pb-1.5" style={{ gap: 2 }}>
                <If when={(file()?.todos.length ?? 0) > 0}>
                  <Text class="px-3 pb-0.5 pt-1 text-[10.5px] font-medium uppercase text-faint">{t(K.plan.loose)}</Text>
                  {(file()?.todos ?? []).map((todo) => (
                    <PlanItemRow
                      key={todo.id}
                      sessionId={props.sessionId}
                      todo={todo}
                      onPromote={() => void writeTodo(props.sessionId, { kind: "promote", id: todo.id })}
                    />
                  ))}
                </If>
                {(file()?.groups ?? []).map((group) => {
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
              </View>
            </If>
            {/* 写失败的安静行：原因码原样（core 的词表），下一次成功即清 */}
            <If when={!!file() && planHasItems(file()!) && !!failure()}>
              <Text testID="plan-op-failed" class="px-3 pb-1.5 text-[10.5px] text-faint">
                {t(K.plan.opFailed, { reason: failure() ?? "" })}
              </Text>
            </If>
          </>
        }
        footer={
          <>
            {/* 添加行：回车或按钮都提交；节自己的添加 origin 是 user */}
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
          </>
        }
      />
    </If>
  );
}

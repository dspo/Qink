/**
 *  approvals.tsx 的移植：两条「服务端 → 客户端」请求面。本线的形状是
 * Pi 的 extension_ui_request（不是 ACP 的 permission/elicitation）：
 * - 工具审批是一条 method 为 select 的请求，Store 已把它对到执行中的工具卡
 *   （pendingUi 带 toolCallId）——内联卡在 composer 上方，选项来自请求本身；
 * - 扩展的 confirm/input/editor/无工具归属的 select 是对话框。
 * 两者都不阻塞应用的其余部分；composer 显示「等待你的确认」。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { If, Text, View } from "../ui/nsh";
import { Input } from "../ui/input";
import { Dialog } from "../ui/dialog";
import { Glyph, motionStyle, shadowDialog, shadowRaised } from "../ui/glyphs";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { useReactive } from "../ui/reactive";
import { answerSelect, cancelUi, pendingUi, respondUi, type PendingUiRequest } from "../store/sessions";

function firstFor(sessionId: string, match: (entry: PendingUiRequest) => boolean): PendingUiRequest | null {
  return Object.values(pendingUi.value).find((entry) => entry.sessionId === sessionId && match(entry)) ?? null;
}

/** composer 上方的内联审批卡 */
export function ApprovalCard(props: { sessionId: string }) {
  useReactive();
  const pending = () => firstFor(props.sessionId, (entry) => entry.request.method === "select" && !!entry.toolCallId);
  const count = () =>
    Object.values(pendingUi.value).filter((entry) => entry.sessionId === props.sessionId && entry.request.method === "select" && !!entry.toolCallId)
      .length;
  const request = () => pending()?.request;
  const options = () => {
    const req = request();
    return req?.method === "select" ? req.options : [];
  };
  return (
    <If when={!!pending()}>
      <View
        testID="session-approval"
        class="rounded-xl border border-warn bg-card"
        style={{ gap: 8, paddingHorizontal: 12, paddingVertical: 10, ...motionStyle("fast"), boxShadow: shadowRaised() }}
      >
        <View class="flex-row items-center gap-2">
          <Glyph name="alert" size={12} tint={token("warn")} />
          <Text class="text-[11.5px] font-semibold text-foreground">{t(K.session.approvalTitle)}</Text>
          <View style={{ flex: 1 }} />
          <If when={count() > 1}>
            <Text class="text-[10.5px] text-faint">{`1/${count()}`}</Text>
          </If>
        </View>
        <Text class="text-[12px] text-foreground" style={{ numberOfLines: 3 }}>
          {(() => {
            const req = request();
            return req?.method === "select" ? req.title : "tool call";
          })()}
        </Text>
        <View class="flex-row items-center gap-2">
          {options().map((option, index) => (
            <ApprovalButton
              key={option}
              testID={options().length === 3 ? APPROVAL_TESTIDS_BY_INDEX[index]! : `approval-option-${index}`}
              label={option}
              primary={index === 0}
              destructive={index === options().length - 1 && options().length > 1}
              onPress={() => pending() && answerSelect(pending()!.request.id, option)}
            />
          ))}
        </View>
      </View>
    </If>
  );
}

/** 三选项审批的稳定 testID 按「下标 + 顺序约定」键（允许一次 / 始终允许 /
 * 拒绝），不依赖选项字面量——真实 Pi 给英文选项时同样成立（评审 nit 8）。
 * 顺序约定与 primary=首项 / destructive=末项 一致；非三选项按序号兜底 */
const APPROVAL_TESTIDS_BY_INDEX = ["approval-allow-once", "approval-allow-always", "approval-reject"];

function ApprovalButton(props: { testID: string; label: string; primary?: boolean; destructive?: boolean; onPress: () => void }) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      class={
        props.primary
          ? "h-7 items-center justify-center rounded-lg bg-primary px-3 active:opacity-80"
          : "h-7 items-center justify-center rounded-lg border border-line px-3 hover:bg-hover active:opacity-70"
      }
      onPress={props.onPress}
    >
      <Text
        class={
          props.primary
            ? "text-[11.5px] font-medium text-primary-foreground"
            : props.destructive
              ? "text-[11.5px] font-medium text-destructive"
              : "text-[11.5px] font-medium text-foreground"
        }
      >
        {props.label}
      </Text>
    </View>
  );
}

/** 扩展的表单对话框（confirm / input / editor / 无工具归属的 select） */
export function ElicitationDialog(props: { sessionId: string }) {
  useReactive();
  const pending = () =>
    firstFor(
      props.sessionId,
      (entry) =>
        entry.request.method === "confirm" ||
        entry.request.method === "input" ||
        entry.request.method === "editor" ||
        (entry.request.method === "select" && !entry.toolCallId),
    );
  const request = () => pending()?.request;
  const draft = useSignal("");
  // 换一条请求就重置草稿（editor 带预填）
  const shownId = useSignal<string | null>(null);
  useSignalEffect(() => {
    const current = pending();
    if (!current) return;
    if (shownId.value === current.request.id) return;
    shownId.value = current.request.id;
    draft.value = current.request.method === "editor" ? (current.request.prefill ?? "") : "";
  });
  const close = () => pending() && cancelUi(pending()!.request.id);
  const accept = () => {
    const current = pending();
    if (!current) return;
    const req = current.request;
    if (req.method === "confirm") {
      respondUi(req.id, () => ({ type: "extension_ui_response", id: req.id, confirmed: true }));
    } else if (req.method === "select") {
      answerSelect(req.id, draft.value);
    } else {
      respondUi(req.id, () => ({ type: "extension_ui_response", id: req.id, value: draft.value }));
    }
  };
  const method = () => request()?.method;
  const options = () => {
    const req = request();
    return req?.method === "select" ? req.options : [];
  };
  return (
    <Dialog
      testID="session-elicitation"
      open={!!pending()}
      animation="fade"
      class="m-auto w-[520px] gap-4 rounded-xl border border-border bg-card p-5"
      style={{ boxShadow: shadowDialog() }}
      backdropClass="bg-scrim"
      onCancel={close}
    >
      <Text class="text-[14px] font-semibold text-foreground">{t(K.session.elicitationTitle)}</Text>
      <Text class="text-[12px] leading-[18px] text-muted-foreground">
        {(() => {
          const req = request();
          if (!req) return "";
          if (req.method === "confirm") return req.message;
          return "title" in req ? req.title : "";
        })()}
      </Text>
      <If when={method() === "confirm"}>
        <View class="flex-row items-center gap-2">
          <ApprovalButton
            testID="elicit-yes"
            label={t(K.dialog.confirm)}
            primary
            onPress={() => {
              const current = pending();
              if (current) respondUi(current.request.id, () => ({ type: "extension_ui_response", id: current.request.id, confirmed: true }));
            }}
          />
          <ApprovalButton
            testID="elicit-no"
            label={t(K.dialog.cancel)}
            onPress={() => {
              const current = pending();
              if (current) respondUi(current.request.id, () => ({ type: "extension_ui_response", id: current.request.id, confirmed: false }));
            }}
          />
        </View>
      </If>
      <If when={method() === "select"}>
        <View style={{ gap: 2 }}>
          {options().map((option) => (
            <View
              key={option}
              role="button"
              testID={`elicit-option-${option}`}
              class={draft.value === option ? "rounded-lg bg-accent px-2.5 py-1.5" : "rounded-lg px-2.5 py-1.5 hover:bg-hover"}
              onPress={() => (draft.value = option)}
            >
              <Text class="text-[12px] text-foreground">{option}</Text>
            </View>
          ))}
        </View>
      </If>
      <If when={method() === "input" || method() === "editor"}>
        <Input
          testID="elicit-input"
          value={draft.value}
          onChange={({ value }) => (draft.value = value)}
          multiline={method() === "editor"}
          placeholder={(() => {
            const req = request();
            return req?.method === "input" ? (req.placeholder ?? "") : "";
          })()}
          style={{
            minHeight: method() === "editor" ? 120 : 34,
            paddingHorizontal: 10,
            fontSize: 13,
            color: token("foreground"),
            placeholderColor: token("faint"),
            caretColor: token("primary"),
            borderWidth: 1,
            borderColor: token("border"),
            borderRadius: 8,
            backgroundColor: token("background"),
          }}
        />
      </If>
      <If when={method() !== "confirm"}>
        <View class="flex-row justify-end gap-2">
          <ApprovalButton testID="elicit-decline" label={t(K.dialog.cancel)} onPress={close} />
          <ApprovalButton testID="elicit-accept" label={t(K.dialog.confirm)} primary onPress={accept} />
        </View>
      </If>
    </Dialog>
  );
}

/**
 * 扩展对话框（审批卡一条已随审批门整体移除，本文件只剩扩展
 * 对话框一条）：「服务端 → 客户端」请求面的形状是 Pi 的 extension_ui_request
 * （不是 ACP 的 permission/elicitation）——扩展的 confirm/input/editor/select
 * 是对话框。不阻塞应用的其余部分；composer 显示「等待你的确认」。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { If, Text, View } from "../ui/nsh";
import { Input } from "../ui/input";
import { Dialog } from "../ui/dialog";
import { shadowDialog } from "../ui/glyphs";
import { token } from "../ui/tokens";
import { K, t } from "../ui/i18n";
import { useReactive } from "../ui/reactive";
import { answerSelect, cancelUi, pendingUi, respondUi, type PendingUiRequest } from "../store/sessions";

function firstFor(sessionId: string, match: (entry: PendingUiRequest) => boolean): PendingUiRequest | null {
  return Object.values(pendingUi.value).find((entry) => entry.sessionId === sessionId && match(entry)) ?? null;
}

function DialogButton(props: { testID: string; label: string; primary?: boolean; onPress: () => void }) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      class={
        props.primary
          ? "h-7 items-center justify-center rounded-(--radius-control) bg-primary px-3 hover:bg-primary/90 active:opacity-80"
          : "h-7 items-center justify-center rounded-(--radius-control) border border-line px-3 hover:bg-hover active:opacity-70"
      }
      onPress={props.onPress}
    >
      <Text
        class={
          props.primary
            ? "text-ui-xs-half font-medium text-primary-foreground"
            : "text-ui-xs-half font-medium text-foreground"
        }
      >
        {props.label}
      </Text>
    </View>
  );
}

/** 扩展的表单对话框（confirm / input / editor / select） */
export function ElicitationDialog(props: { sessionId: string }) {
  useReactive();
  const pending = () =>
    firstFor(
      props.sessionId,
      (entry) =>
        entry.request.method === "confirm" ||
        entry.request.method === "input" ||
        entry.request.method === "editor" ||
        entry.request.method === "select",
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
      class="m-auto w-[520px] gap-4 rounded-(--radius-card) border border-border bg-card p-5"
      style={{ boxShadow: shadowDialog() }}
      backdropClass="bg-scrim"
      onCancel={close}
    >
      <Text class="text-ui-lg font-semibold text-foreground">{t(K.session.elicitationTitle)}</Text>
      <Text class="text-ui-sm leading-[18px] text-muted-foreground">
        {(() => {
          const req = request();
          if (!req) return "";
          if (req.method === "confirm") return req.message;
          return "title" in req ? req.title : "";
        })()}
      </Text>
      <If when={method() === "confirm"}>
        <View class="flex-row items-center gap-2">
          <DialogButton
            testID="elicit-yes"
            label={t(K.dialog.confirm)}
            primary
            onPress={() => {
              const current = pending();
              if (current) respondUi(current.request.id, () => ({ type: "extension_ui_response", id: current.request.id, confirmed: true }));
            }}
          />
          <DialogButton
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
        <View style={{ gap: "var(--space-1)" }}>
          {options().map((option) => (
            <View
              key={option}
              role="button"
              testID={`elicit-option-${option}`}
              class={draft.value === option ? "rounded-(--radius-control) bg-accent px-2.5 py-1.5 active:opacity-70" : "rounded-(--radius-control) px-2.5 py-1.5 hover:bg-hover active:opacity-70"}
              onPress={() => (draft.value = option)}
            >
              <Text class="text-ui-sm text-foreground">{option}</Text>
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
            paddingHorizontal: "var(--space-5)",
            fontSize: "var(--text-ui-base)",
            color: token("foreground"),
            placeholderColor: token("faint"),
            caretColor: token("primary"),
            borderWidth: 1,
            borderColor: token("border"),
            borderRadius: "var(--radius-control)",
            backgroundColor: token("background"),
          }}
        />
      </If>
      <If when={method() !== "confirm"}>
        <View class="flex-row justify-end gap-2">
          <DialogButton testID="elicit-decline" label={t(K.dialog.cancel)} onPress={close} />
          <DialogButton testID="elicit-accept" label={t(K.dialog.confirm)} primary onPress={accept} />
        </View>
      </If>
    </Dialog>
  );
}

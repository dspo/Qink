/**
 * 模型选择器（设计规格 §9.6）：页脚的 `provider 显示名 · 模型 id` 触发钮开一个
 * 共享的 PickerMenu 浮层（Popover + Command：按 provider 分组、搜索框置顶，点开
 * 即聚焦搜索——W5 定稿，取代 v1 的 provider → models 两级菜单）。
 *
 * 数据层与 v1 同源：打开即 loadSessionModels（目录可复用就不重拉）；显示名来自
 * `_zu/providers/list`（store 落在分组的 name 上，没有名字时与 id 同串——分组
 * 标题只画一行）。搜索匹配 provider 的显示名与 id、模型的 name 与 id——值串进
 * 条目的 searchValue，cmdk 的模糊过滤负责其余。选中即 chooseSessionModel，
 * 成功才合上——失败留着让原因可读。`/model` 命令经 openModelMenuRequest 开
 * 一次（与 v1 同一条 store 信号）。
 *
 * 状态：loading（spinner + 文案）；error（原因 + 重试）；ready 但空目录
 * （原因 + 重试）。重试是 force 拉取，绕过目录复用。菜单字号走共享件的密集档
 * （条目 12/16，模型 id 次行 11/16 等宽）——与触发钮（text-xs）同档。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { PickerMenu } from "@/components/picker";
import { CommandItem } from "@/components/ui/command";
import { Spinner } from "@/components/ui/spinner";
import { useReactive } from "@/ui/reactive";
import { K, t } from "@/ui/i18n";
import {
  chooseSessionModel,
  loadSessionModels,
  providerNameOf,
  sessionModels,
  viewFor,
} from "@/store/sessions";
import { modelPickerGroups } from "@/session/model-options";
import { openModelMenuRequest } from "@/session/slash";

export function ModelPicker(props: { sessionId: string }) {
  useReactive();
  const open = useSignal(false);
  // `/model` 命令落到这里：开一次，然后清掉请求
  useSignalEffect(() => {
    if (openModelMenuRequest.value !== props.sessionId) return;
    openModelMenuRequest.value = null;
    open.value = true;
  });

  const view = () => viewFor(props.sessionId);
  const state = () => sessionModels.value[props.sessionId];
  const providers = () => state()?.data?.providers ?? [];
  const current = () => view()?.model ?? state()?.data?.current;
  const currentKey = () => (current() ? `${current()!.provider}/${current()!.id}` : "");
  const label = () => {
    const model = current();
    if (!model) return t(K.session.model);
    return [providerNameOf(model.provider), model.id || model.name].filter(Boolean).join(" · ");
  };
  // 条目形状与委派面板、装载块子代理配置的模型列表同出 model-options
  const groups = () =>
    modelPickerGroups(props.sessionId, {
      itemTestID: (model) => `model-${model.provider}-${model.id}`,
      providerTestID: (providerId) => `model-provider-${providerId}`,
      checked: (value) => currentKey() === value,
      onSelect: (value) => {
        const slash = value.indexOf("/");
        void choose(value.slice(0, slash), value.slice(slash + 1));
      },
    });
  const choose = async (provider: string, id: string) => {
    // 成功才合上（出错留着让原因可读）
    if (await chooseSessionModel(props.sessionId, provider, id)) open.value = false;
  };
  const retry = () => void loadSessionModels(props.sessionId, true);

  const status = state()?.status;
  const loading = status === "loading";
  const error = status === "error";
  const empty = status === "ready" && providers().length === 0;
  return (
    <PickerMenu
      open={open.value}
      onOpenChange={(next) => {
        open.value = next;
        // 开菜单即「可能要重新鉴权」的意图：打开就拉目录（可复用不重拉）
        if (next) void loadSessionModels(props.sessionId);
      }}
      trigger={
        current() ? (
          <>
            <span className="min-w-0 truncate text-muted-foreground">{providerNameOf(current()!.provider)}</span>
            <span className="text-faint">·</span>
            <span className="min-w-0 truncate font-mono text-foreground">{current()!.id || current()!.name}</span>
          </>
        ) : (
          <span className="truncate text-muted-foreground">{t(K.session.model)}</span>
        )
      }
      triggerTestID="model-picker"
      triggerLabel={label()}
      triggerClassName="max-w-56"
      menuTestID="model-menu"
      searchTestID="model-search"
      searchPlaceholder={t(K.session.modelsSearch)}
      groups={groups()}
    >
      {loading ? (
        <div role="status" className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>{t(K.session.modelsLoading)}</span>
        </div>
      ) : null}
      {error ? (
        <div className="flex flex-col gap-1 px-1 pb-1">
          <div role="alert" className="px-1 py-1 text-xs text-destructive">
            {t(K.session.modelsError, { error: state()?.error ?? "" })}
          </div>
          <CommandItem data-testid="model-retry" value="retry" onSelect={retry}>
            {t(K.engine.retry)}
          </CommandItem>
        </div>
      ) : null}
      {empty ? (
        <div className="flex flex-col gap-1 px-1 pb-1">
          <div data-testid="model-reason" className="px-1 py-1 text-xs text-muted-foreground">
            {t(K.session.modelsEmpty)}
          </div>
          <CommandItem data-testid="model-retry" value="retry" onSelect={retry}>
            {t(K.engine.retry)}
          </CommandItem>
        </div>
      ) : null}
    </PickerMenu>
  );
}

/**
 * 模型目录 → 选择浮层的分组条目：composer 页脚的模型菜单、委派面板的模型菜单、
 * 装载块子代理配置的模型列表共用同一份条目形状——provider 显示名 + id 的组头
 * （两者相同只画一行）、模型名 +「id · 上下文」次行、搜索串收 provider 的显示名
 * 与 id 和模型的 name 与 id（敲哪个都能筛出）。目录读 store（sessionModels，
 * `provider/id` 与 composer 全名同形）；条目的 testID、选中判据、选中动作由
 * 调用方给（各处的契约不同）。触发钮的文案同出一处（modelMenuLabel）。
 */
import { ProviderHeading, type PickerGroup } from "@/components/picker";
import { formatTokens } from "@/session/token-format";
import { providerNameOf, sessionModels } from "@/store/sessions";

export interface ModelPickerGroupOptions {
  /** 条目 testID：参数是模型的 provider 与 id（不是全名） */
  itemTestID: (model: { provider: string; id: string }) => string;
  /** 该模型（`provider/id`）是否是当前值——条目右侧的勾 */
  checked: (value: string) => boolean;
  /** 选中动作，参数是 `provider/id` */
  onSelect: (value: string) => void;
  /** 组头 testID（composer 的模型菜单有 `model-provider-*` 契约；嵌入表单不给） */
  providerTestID?: (providerId: string) => string;
}

/** 模型目录 → 选择浮层的分组（保持目录次序） */
export function modelPickerGroups(sessionId: string, options: ModelPickerGroupOptions): PickerGroup[] {
  const providers = sessionModels.value[sessionId]?.data?.providers ?? [];
  return providers.map((provider) => ({
    key: provider.id,
    heading: (
      <ProviderHeading
        name={provider.name}
        providerId={provider.id}
        {...(options.providerTestID ? { "data-testid": options.providerTestID(provider.id) } : {})}
      />
    ),
    items: provider.models.map((model) => ({
      value: `${model.provider}/${model.id}`,
      label: model.name,
      detail: `${model.id}${model.contextWindow ? ` · ${formatTokens(model.contextWindow)}` : ""}`,
      // 搜索匹配 provider 显示名与 id、模型 name 与 id——敲哪个都能筛出
      searchValue: [provider.name, provider.id, model.name, model.id].filter(Boolean).join(" "),
      testID: options.itemTestID(model),
      checked: options.checked(`${model.provider}/${model.id}`),
      onSelect: options.onSelect,
    })),
  }));
}

/** 目录里第一个模型的 `provider/id`（没有目录是空串）：子代理配置弹层的初值 */
export function firstModelValue(sessionId: string): string {
  const provider = sessionModels.value[sessionId]?.data?.providers?.[0];
  const model = provider?.models[0];
  return provider && model ? `${model.provider}/${model.id}` : "";
}

/**
 * 选择浮层触发钮的文案：目录里有这个模型就是「provider 显示名 · 模型 id」（与
 * composer 页脚同一个写法）；不在目录里（目录还没到）就原样给全名。
 */
export function modelMenuLabel(sessionId: string, value: string): string {
  const slash = value.indexOf("/");
  if (slash <= 0) return value;
  const providerId = value.slice(0, slash);
  const id = value.slice(slash + 1);
  const known = sessionModels.value[sessionId]?.data?.providers
    ?.find((provider) => provider.id === providerId)
    ?.models.some((model) => model.id === id);
  return known ? `${providerNameOf(providerId)} · ${id}` : value;
}

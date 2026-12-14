/**
 * 思考档位控件（设计规格 §9.7）：页脚的小下拉，挨着模型选择器，用共享的
 * PickerMenu 浮层（与模型菜单同一个组件、同一套键盘交互；档位只有几项，不带
 * 搜索框——点开即聚焦列表、当前档位预高亮，方向键从当前值起移、Enter 确认）。选项是会话活的 thought_level 选择器（get_available_thinking_levels
 * 合成，pi 把所选 clamp 到模型自己的梯）。有档位但没有选择器时画成纯标签：
 * 没什么可选（v1 规则）。
 *
 * 行为照 v1 的 EffortControl：点选项走 setThinkingLevel，成功才合上——失败菜单
 * 留着。委派面板的档位菜单复用同一组件（受控 value + 自己的选项集）。
 */
import { useSignal } from "@preact/signals-react";
import { PickerMenu, type PickerGroup } from "@/components/picker";
import { useReactive } from "@/ui/reactive";
import { K, t } from "@/ui/i18n";
import { setThinkingLevel, viewFor, type SessionThinkingLevel } from "@/store/sessions";

export function EffortControl(props: { sessionId: string }) {
  useReactive();
  const open = useSignal(false);
  const view = () => viewFor(props.sessionId);
  const thought = () => view()?.configOptions.find((option) => option.id === "thought_level");
  const options = () => thought()?.options ?? [];
  const current = () => view()?.thinkingLevel ?? thought()?.currentValue;
  const choose = async (value: string) => {
    // 成功才合上；失败菜单留着（v1 规则）
    if (await setThinkingLevel(props.sessionId, value as SessionThinkingLevel)) open.value = false;
  };
  const groups = (): PickerGroup[] => [
    {
      key: "effort",
      items: options().map((option) => ({
        value: option.value,
        label: option.name,
        testID: `effort-${option.value}`,
        checked: current() === option.value,
        onSelect: (value) => void choose(value),
      })),
    },
  ];
  const trigger = (
    <span className="min-w-0 truncate font-medium">{current() ?? "off"}</span>
  );
  // 有档位但没选择器：纯标签，不是控件
  if (options().length === 0) {
    return (
      <span
        data-testid="effort-picker"
        aria-label={t(K.session.effort)}
        className="inline-flex h-7 max-w-40 items-center gap-1 rounded-md px-2 text-xs text-foreground"
      >
        {trigger}
      </span>
    );
  }
  return (
    <PickerMenu
      open={open.value}
      onOpenChange={(next) => (open.value = next)}
      trigger={trigger}
      triggerTestID="effort-picker"
      triggerLabel={t(K.session.effort)}
      triggerClassName="max-w-40"
      menuTestID="effort-menu"
      searchable={false}
      groups={groups()}
    />
  );
}

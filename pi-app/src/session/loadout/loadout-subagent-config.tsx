/**
 * 子代理的「本对话配置」弹层内容（模型 + reasoning effort + 保存/取消/恢复
 * 默认）：v1 的 session/init-loadout.tsx SubagentPopover 是行为规格，语义
 * 原样——模型目录读 store（sessionModels，`provider/id` 与 composer 全名同
 * 形）、filter 过滤 provider 与模型、Enter 选首个命中（条目与 composer 模型菜单、
 * 委派面板同出 model-options 的 modelPickerGroups，渲染走共享的 PickerList，
 * 同一套密集档字号）；档位选项随
 * 所选模型走 SDK 实际支持档（loadout subagents 面 levels 投影，不硬编码七档；
 * 旧后端缺 levels 回落扩展梯），换模型时档位 clamp；保存发 overrides 形状、
 * null 清除入口只给已设置者。弹层外壳（嵌套 Popover）由行组件持有。
 */
import { useState } from "react";
import type { SubagentLoadoutOverride } from "@steer/pi-contracts";
import { setSubagentOverride } from "@/store/loadout";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import { Button } from "@/components/ui/button";
import { Command, CommandInput, CommandList } from "@/components/ui/command";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PickerList } from "@/components/picker";
import { firstModelValue, modelPickerGroups } from "@/session/model-options";
import { clampEffort, effortLevelsFor } from "./subagent-options";

export function SubagentConfigContent(props: {
  sessionId: string;
  name: string;
  override?: SubagentLoadoutOverride;
  onDone: () => void;
}) {
  useReactive();
  const first = firstModelValue(props.sessionId);
  // 档位选项随所选模型走 SDK 实际支持档（loadout subagents 面 levels 投影，
  // User 定稿：不硬编码七档）；旧后端无 levels 时回落扩展梯
  const levelsOf = (value: string): string[] => effortLevelsFor(props.sessionId, value);
  // 初值：已有 override 用它；否则模型取目录第一项、档位 medium（v1 口径），clamp 到该模型支持档
  const [model, setModel] = useState(props.override?.model ?? first);
  const [effort, setEffort] = useState(() =>
    clampEffort(props.override?.thinking ?? "medium", levelsOf(props.override?.model ?? first)),
  );
  const pickModel = (value: string) => {
    setModel(value);
    setEffort((current) => clampEffort(current, levelsOf(value)));
  };
  // 模型列表（v1 目视定稿：扁平长 select 不可用 → filter + provider 分组）：
  // 条目与 composer 模型菜单同形（model-options），受控 query 手工过滤（嵌入
  // 表单的确定性路径），搜索串含 provider 显示名与 id、模型 name 与 id
  const [query, setQuery] = useState("");
  const modelGroups = modelPickerGroups(props.sessionId, {
    itemTestID: (item) => `init-loadout-model-opt-${props.name}-${item.provider}/${item.id}`,
    checked: (value) => model === value,
    onSelect: pickModel,
  });
  const save = () => {
    const override: SubagentLoadoutOverride = {
      ...(model ? { model } : {}),
      ...(effort ? { thinking: effort } : {}),
    };
    void setSubagentOverride(props.sessionId, props.name, override);
    props.onDone();
  };
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-xs font-semibold text-foreground">
        {t(K.session.loadout.popoverTitle, { name: props.name })}
      </p>
      <p className="text-xs text-muted-foreground">{t(K.session.loadout.model)}</p>
      <Command shouldFilter={false} className="rounded-lg border border-input bg-transparent p-0">
        <CommandInput
          data-testid={`init-loadout-model-filter-${props.name}`}
          aria-label={t(K.session.loadout.modelFilter)}
          placeholder={t(K.session.loadout.modelFilter)}
          value={query}
          onValueChange={setQuery}
          className="h-7 text-xs"
        />
        <CommandList
          data-testid={`init-loadout-model-${props.name}`}
          aria-label={t(K.session.loadout.model)}
          className="max-h-44 text-xs"
        >
          <PickerList groups={modelGroups} empty={t(K.session.loadout.noMatch)} query={query} />
        </CommandList>
      </Command>
      <p className="text-xs text-muted-foreground">{t(K.session.loadout.effort)}</p>
      <Select value={effort} onValueChange={(value) => setEffort(String(value))}>
        <SelectTrigger
          data-testid={`init-loadout-effort-${props.name}`}
          aria-label={t(K.session.loadout.effort)}
          size="sm"
          className="w-full text-xs"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="text-xs">
          {levelsOf(model).map((level) => (
            <SelectItem key={level} value={level}>
              {level}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <div className="mt-1 flex items-center justify-end gap-1.5">
        {/* null 清除入口：仅已设置者给「恢复默认」 */}
        {props.override ? (
          <Button
            variant="outline"
            size="xs"
            data-testid={`init-loadout-reset-${props.name}`}
            aria-label={t(K.session.loadout.resetDefault)}
            onClick={() => {
              void setSubagentOverride(props.sessionId, props.name, null);
              props.onDone();
            }}
          >
            {t(K.session.loadout.resetDefault)}
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="xs"
          data-testid={`init-loadout-cancel-${props.name}`}
          aria-label={t(K.session.loadout.cancel)}
          onClick={props.onDone}
        >
          {t(K.session.loadout.cancel)}
        </Button>
        <Button
          size="xs"
          data-testid={`init-loadout-save-${props.name}`}
          aria-label={t(K.session.loadout.save)}
          onClick={save}
        >
          {t(K.session.loadout.save)}
        </Button>
      </div>
    </div>
  );
}

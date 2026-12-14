/**
 * 剧本菜单（只开发可见）：Popover + Command，打开即聚焦搜索框，按组列剧本，行尾
 * 等宽小字是选剧本的前缀；选中即发一条带前缀的消息。样板页的控制条（iframe 外）
 * 与会话文档单独打开时的工具栏共用。
 */
import { ChevronDown, Clapperboard } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SCENARIO_GROUPS, scenarioPrefix } from "./shared";

export function ScenarioMenu(props: { onRun: (message: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover modal={false} open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button variant="outline" size="sm" disabled={props.disabled} data-testid="dev-scenario-trigger" />}>
        <Clapperboard data-icon="inline-start" />
        剧本
        <ChevronDown data-icon="inline-end" />
      </PopoverTrigger>
      <PopoverContent align="start" className="p-0" data-testid="dev-scenario-menu">
        <Command>
          <CommandInput placeholder="搜索剧本" />
          <CommandList>
            <CommandEmpty>没有匹配的剧本</CommandEmpty>
            {SCENARIO_GROUPS.map((group) => (
              <CommandGroup key={group.id} heading={group.label}>
                {group.items.map((scenario) => (
                  <CommandItem
                    key={scenario.label}
                    value={`${group.label} ${scenario.label}`}
                    onSelect={() => {
                      setOpen(false);
                      props.onRun(scenario.message);
                    }}
                  >
                    {scenario.label}
                    {scenarioPrefix(scenario.message) ? (
                      <CommandShortcut className="font-mono text-2xs normal-case">{scenarioPrefix(scenario.message)}</CommandShortcut>
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

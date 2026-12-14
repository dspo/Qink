/**
 * 可过滤下拉浮层的共享件（设计规格 §9.6 / §9.7）：模型菜单与档位菜单的同一个
 * 组件、同一套交互——Popover + Command（可过滤列表 + 键盘导航），composer 页脚、
 * 计划节委派面板、装载块子代理配置共用。
 *
 * 两层：
 * - `PickerMenu` 整套浮层：触发钮 + Popover + （搜索框）+ CommandList。受控
 *   open，选中后合不合由调用方在 onSelect 里决定（composer「成功才合」，委派
 *   面板选中即合）；条目 12/16 的密集档，与触发钮（Button sm 的 text-xs）同档
 *   ——菜单是控件浮层不是正文，规格刻度里归「次要说明 12/16」。带搜索框是缺省
 *   （模型目录这类几十项的列表）；档位这种几项的短列表不带（`searchable={false}`）
 *   ——点开即聚焦列表、当前项预高亮，方向键从当前值起移、Enter 直接确认。
 * - `PickerList` 只是个体渲染（provider 分组 + 两行/单行条目 + 空态）：给不用
 *   Popover 外壳的场合（装载块子代理配置弹层是嵌在既有弹层里的表单体）。
 *
 * 状态槽（loading / error / 空目录与重试）是 composer 模型目录特有的，从
 * PickerMenu 的 children 里给（画在 CommandList 里、条目之前）。
 */
import { useRef, type ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "cn";

/** 一个可选项：主行 label，detail 是次行（等宽小字：模型 id · 上下文一类的密集元信息） */
export type PickerItem = {
  value: string;
  label: string;
  detail?: string;
  /** 进 cmdk value 的搜索串（给全 provider 与模型的各类名字，敲哪个都能筛出） */
  searchValue?: string;
  testID: string;
  /** 当前项标记（条目右侧的勾） */
  checked?: boolean;
  onSelect: (value: string) => void;
};

/** provider 一组；heading 不给则无组头（档位梯、委派的「默认」项都无组头） */
export type PickerGroup = {
  key: string;
  heading?: ReactNode;
  items: PickerItem[];
};

/** 分组标题（画廊样板 ProviderHeading 的落地）：第一行显示名，第二行 id（等宽、
 *  淡墨）；两者相同（自定义 provider 没写 name）时只画一行，不把同一串字画两遍。
 *  外观由 CommandGroup 的 [cmdk-group-heading] 级联给（text-xs font-medium
 *  text-muted-foreground + 内边距），这里只补第二行。 */
export function ProviderHeading(props: { name: string; providerId: string } & Omit<React.ComponentProps<"div">, "id">) {
  const { name, providerId, ...rest } = props;
  return (
    <div {...rest} className={cn("flex flex-col", props.className)}>
      <span>{name}</span>
      {name !== providerId ? <span className="font-mono text-2xs font-normal text-faint">{providerId}</span> : null}
    </div>
  );
}

/** 条目体：两行（主行 12/16 + 次行 11/16 等宽淡墨）或单行。行壳的密集档在
 *  CommandItem 上（text-xs，py-1；生成件缺省 text-sm py-1.5 是界面默认档）。 */
function ItemBody(props: { label: string; detail?: string }) {
  if (props.detail === undefined) return <span className="min-w-0 flex-1 truncate">{props.label}</span>;
  return (
    <div className="flex min-w-0 flex-col">
      <span className="truncate text-foreground">{props.label}</span>
      <span className="truncate font-mono text-2xs text-faint">{props.detail}</span>
    </div>
  );
}

/** 分组条目体（CommandList 的内容）：provider 分组 + 密集档条目 + 空态。empty
 *  给了才画 CommandEmpty（cmdk 的空态只在有条目可过滤时出现——composer 的
 *  loading/空目录是状态槽，不给 empty）。
 *
 *  query 给了就由调用方手工过滤（`shouldFilter={false}` 的 Command，嵌入表单的
 *  确定性路径——受控 query 状态驱动，不依赖 cmdk 的内置过滤；浮层菜单不带
 *  query，走 cmdk 模糊过滤，敲 provider/模型的哪个名字都能筛出）。 */
export function PickerList(props: { groups: PickerGroup[]; empty?: ReactNode; query?: string }) {
  const q = props.query?.trim().toLowerCase();
  const groups =
    q === undefined || q === ""
      ? props.groups
      : props.groups
          .map((group) => ({ ...group, items: group.items.filter((item) => (item.searchValue ?? item.label).toLowerCase().includes(q)) }))
          .filter((group) => group.items.length > 0);
  return (
    <>
      {groups.map((group) => (
        <CommandGroup key={group.key} heading={group.heading}>
          {group.items.map((item) => (
            <CommandItem
              key={item.value}
              data-testid={item.testID}
              value={item.searchValue ?? item.label}
              data-checked={item.checked ? "true" : undefined}
              onSelect={() => item.onSelect(item.value)}
              className="py-1 text-xs"
            >
              <ItemBody label={item.label} detail={item.detail} />
            </CommandItem>
          ))}
        </CommandGroup>
      ))}
      {props.empty !== undefined ? (
        <CommandEmpty className="py-3 text-center text-xs text-muted-foreground">{props.empty}</CommandEmpty>
      ) : null}
    </>
  );
}

/** 整套浮层。trigger 只给内容（caret 由本件补）；ghost = composer 页脚的无框形，
 *  field = 委派面板的紧凑有框形（与相邻的 Select trigger 同观感：值左、caret 右）。 */
export function PickerMenu(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactNode;
  triggerTestID: string;
  triggerLabel?: string;
  triggerClassName?: string;
  variant?: "ghost" | "field";
  menuTestID: string;
  /** 条目分组（空组不画条目） */
  groups: PickerGroup[];
  /** 过滤后无条目时的空态（给了才画） */
  empty?: ReactNode;
  /** 列表之前的状态槽（composer 的 loading / error / 空目录与重试） */
  children?: ReactNode;
  /** 带搜索框（缺省带）。点开即聚焦搜索——Base UI 的 initialFocus 缺省落到弹层
   *  首个可聚焦元素，搜索框是第一个，焦点（连同光标）直接落在它上面 */
  searchable?: boolean;
  searchTestID?: string;
  searchPlaceholder?: string;
  align?: "start" | "center" | "end";
  /** 浮层的追加样式。宽度不在这里定：内容决定宽度，触发器宽与可用宽度做上下限
   *  （components/ui/popup-width.ts）；调用方不要再写死宽度 */
  contentClassName?: string;
}) {
  const field = props.variant === "field";
  const searchable = props.searchable !== false;
  const rootRef = useRef<HTMLDivElement>(null);
  // 无搜索框时当前项预高亮：cmdk 的「选中值」就是高亮项，Enter 派发给它
  const preselected = searchable
    ? undefined
    : props.groups.flatMap((group) => group.items).find((item) => item.checked);
  return (
    <Popover open={props.open} onOpenChange={props.onOpenChange}>
      <PopoverTrigger
        render={
          <Button
            variant={field ? "outline" : "ghost"}
            size="sm"
            data-testid={props.triggerTestID}
            aria-label={props.triggerLabel}
            className={cn(
              "min-w-0 gap-1 px-2",
              field && "justify-between border-input bg-transparent font-normal dark:bg-input/30 dark:hover:bg-input/50",
              props.triggerClassName,
            )}
          />
        }
      >
        {props.trigger}
        <ChevronDownIcon className="size-3 shrink-0 text-faint" />
      </PopoverTrigger>
      <PopoverContent
        data-testid={props.menuTestID}
        align={props.align ?? "start"}
        // 无搜索框：焦点落到 Command 根（tabIndex=-1，cmdk 在它上面收方向键与 Enter；
        // 高亮移动时 cmdk 再把焦点挪到高亮项）
        initialFocus={searchable ? undefined : rootRef}
        className={cn("gap-0 p-0", props.contentClassName)}
      >
        <Command
          ref={rootRef}
          defaultValue={preselected ? (preselected.searchValue ?? preselected.label) : undefined}
          className="rounded-none! bg-transparent p-1"
        >
          {searchable ? <CommandInput data-testid={props.searchTestID} placeholder={props.searchPlaceholder} className="text-xs" /> : null}
          <CommandList>
            {props.children}
            <PickerList groups={props.groups} empty={props.empty} />
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
